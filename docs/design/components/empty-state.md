# Empty state

What a screen shows before there is data. It teaches the next step in one sentence and offers it as a button.

## Anatomy

- Illustration slot: 96 circle in `brand-subtle` with a 44 line icon in `brand-text` (no stock art).
- Title `font.size.lg` semibold; body `font.size.sm` `muted`, max 30 characters per line × 2 lines.
- One primary button with the action. Centered; padding `space.10` / `space.6`.

## States

| State | Copy EN | Copy DE |
|---|---|---|
| no leads yet | No leads yet · Scan your first business card or badge. It takes about 5 seconds. · [Scan first lead] | Noch keine Leads · Scannen Sie die erste Visitenkarte oder den ersten Badge. Das dauert etwa 5 Sekunden. · [Ersten Lead scannen] |
| no results (filter) | Nothing matches "kessl" · [Clear filter] | Nichts passt zu „kessl“ · [Filter löschen] |
| no event assigned | You are not on an event yet · Ask your admin for the invite link. | Sie sind noch keinem Event zugeordnet · Bitten Sie Ihren Admin um den Einladungslink. |
| error queue empty (dashboard) | All leads are in the CRM. | Alle Leads sind im CRM. |

Component states default/pressed/focus/disabled/loading apply to its button (see button.md). Loading
of the screen itself uses list skeletons, not the empty state.

Tokens: `brand-subtle`, `brand-text`, `text`, `muted`, `space.3` gap.
