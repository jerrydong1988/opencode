//! A failed attempt stays in history. In the timeline, show the longest matching text
//! while its replacement catches up, then let the replacement own the row.
use super::{Assistant, Detail, Entry, Part, Placement, ProseText, text_placement};

struct Fragment<'a> {
    step: &'a Assistant,
    at: (usize, usize),
    text: &'a ProseText,
}

// Only compare text on the near side of the first tool boundary. Text before a call
// that ran is part of the request on retry and must remain visible.
fn edge<'a>(step: &'a Assistant, mi: usize, reverse: bool) -> Option<Fragment<'a>> {
    let mut parts = step.parts.iter().enumerate();
    loop {
        let (pi, part) = if reverse { parts.next_back()? } else { parts.next()? };
        match part {
            Part::Tool(_) => return None,
            Part::Reasoning { .. } => continue,
            Part::Text { text } if text.is_blank() => continue,
            Part::Text { text } => return Some(Fragment { step, at: (mi, pi), text }),
        }
    }
}

fn covers(longer: &ProseText, shorter: &ProseText) -> bool {
    if longer.len() < shorter.len() { return false; }
    let prefix = shorter.as_cow();
    longer.with_prefix_str(shorter.len(), |text| text == prefix.as_ref())
}

/// Entries belong to one user turn. Within it, a failed stream can only hand off
/// to the adjacent assistant in the same run. Idle, notices and tool boundaries
/// all break the chain, including when an intervening entry is hidden.
pub(super) fn hidden(
    entries: &[Entry<'_>],
    commentary: &[(usize, usize)],
    detail: &Detail,
) -> Vec<(usize, usize)> {
    let mut hidden = Vec::new();
    let mut pending: Option<Fragment<'_>> = None;
    for (mi, &entry) in entries.iter().enumerate() {
        let previous = pending.take();
        let Entry::Step(step) = entry else { continue };
        let interrupted = step.failure().is_some_and(|failure|
            matches!(failure.kind.as_str(), "provider.transport" | "provider.timeout" | "provider.invalid-output")
        );
        if let Some(old) = previous
            && old.step.agent == step.agent && old.step.model == step.model
            && let Some(new) = edge(step, mi, false)
            && text_placement(commentary, detail, new.at.0, new.at.1) != Placement::Hidden
        {
            if covers(new.text, old.text) {
                hidden.push(old.at);
            } else if (step.completed.is_none() || interrupted)
                && covers(old.text, new.text)
                && edge(step, mi, true).is_some_and(|last| last.at == new.at)
            {
                // A second drop may leave a shorter prefix. Keep the longer one
                // for the next comparison, even after the short attempt settles.
                hidden.push(new.at);
                pending = Some(old);
                continue;
            }
        }
        if interrupted {
            pending = edge(step, mi, true).filter(|part|
                text_placement(commentary, detail, part.at.0, part.at.1) != Placement::Hidden
            );
        }
    }
    hidden
}
