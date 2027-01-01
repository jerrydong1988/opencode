export * as WriteRecovery from "./write-recovery.js"

import { isDeepStrictEqual } from "node:util"
import { AIError } from "@opencode/ai/effect"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"

export const protects = (name: string) => name === "edit" || name === "write" || name === "patch"

export const uncertain = (name: string) => ({
  type: "tool.write-unconfirmed" as const,
  message: `The server stopped during "${name}". The file may already have changed. Check it before starting a new request.`,
})

/** A restart notice, retry or compaction is not authorization for another write. */
export function unresolved(messages: ReadonlyArray<SessionMessage.Info>) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user" || (message.type === "synthetic" && message.metadata?.source === "automation")) break
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.executed || !protects(part.name) || part.time.ran === undefined) continue
      if (
        part.state.status === "running" ||
        (part.state.status === "error" && part.state.error.type === "tool.interrupted")
      )
        return uncertain(part.name)
    }
  }
}

function normalized(name: string, input: Record<string, unknown>) {
  const args = { ...input }
  if (typeof args.path === "string") {
    const path = process.platform === "win32" ? args.path.replaceAll("\\", "/") : args.path
    args.path = path.replace(/^(?:\.\/)+/, "")
  }
  if (name === "edit" && args.replaceAll === false) delete args.replaceAll
  return args
}

const reject = (message: string) => new AIError({ reason: new AIError.InvalidRequest({ message }) })

/**
 * Runs on the bus transaction's connection after Tool.Called projects, before it commits.
 * The running part is the reservation and its terminal update is the receipt. A conflict
 * rolls back Tool.Called before any local tool fiber can start. Read both storage layouts
 * and only the input, never the potentially large result or diff.
 */
export const claim = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  assistantMessageID: SessionMessage.ID,
  callID: string,
  name: string,
  input: Record<string, unknown>,
) {
  const rows = yield* db
    .all<{
      message: string
      id: string
      name: string
      status: string
      error: string | null
      input: string
    }>(
      sql`
      WITH boundary AS (
        SELECT coalesce(max(seq), -1) AS seq FROM session_message
        WHERE session_id = ${sessionID}
          AND (type = 'user' OR (type = 'synthetic' AND json_extract(data, '$.metadata.source') = 'automation'))
      ), parts AS (
        SELECT m.id AS message, p.data AS part FROM session_message m
        JOIN session_part p ON p.message_id = m.id AND p.session_id = m.session_id
        WHERE m.session_id = ${sessionID} AND m.seq > (SELECT seq FROM boundary)
          AND m.type = 'assistant' AND p.type = 'tool'
        UNION ALL
        SELECT m.id, p.value FROM session_message m, json_each(m.data, '$.content') p
        WHERE m.session_id = ${sessionID} AND m.seq > (SELECT seq FROM boundary)
          AND m.type = 'assistant' AND json_extract(p.value, '$.type') = 'tool'
      )
      SELECT message, json_extract(part, '$.id') AS id, json_extract(part, '$.name') AS name,
        json_extract(part, '$.state.status') AS status, json_extract(part, '$.state.error.type') AS error,
        json_extract(part, '$.state.input') AS input FROM parts
      WHERE coalesce(json_extract(part, '$.executed'), 0) = 0
        AND json_extract(part, '$.name') IN ('edit', 'write', 'patch')
        AND (json_extract(part, '$.time.ran') IS NOT NULL OR json_extract(part, '$.state.status') = 'completed')
    `,
    )
    .pipe(Effect.orDie)

  const key = normalized(name, input)
  let reserved = false
  for (const prior of rows) {
    if (prior.message === assistantMessageID && prior.id === callID) {
      if (reserved || prior.status !== "running" || prior.name !== name)
        return yield* reject("The file operation no longer owns its reservation.")
      reserved = true
      continue
    }
    if (prior.status === "error" && (prior.error === "tool.interrupted" || prior.error === "aborted"))
      return yield* reject(uncertain(prior.name).message)
    if (prior.name !== name || !isDeepStrictEqual(key, normalized(name, JSON.parse(prior.input)))) continue
    if (prior.status === "error")
      return yield* reject(
        `A previous "${name}" failed after dispatch. Verify the file before retrying this operation.`,
      )
    return yield* reject(
      prior.status === "completed"
        ? `This "${name}" already completed for this request. Check the saved result before starting a new request.`
        : `This "${name}" is already in progress. Check the original operation before retrying.`,
    )
  }
  if (!reserved) return yield* reject("The original request is no longer current. File operation stopped.")
})
