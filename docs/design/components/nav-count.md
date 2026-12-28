# NavCount (console, v0.2)

"Needs you" count beside Review, CRM errors and Needs owner in the sidebar. `accent` badge with `on-accent`
number (tabular figures), `brand` / `on-brand` on the active item; nothing for 0; "99+" above 99; a11y sentence
"12 need you" (ICU plural). Data: `useNavCounts(eventId, path)` → `GET /api/console/counts?eventId=` →
`{ review?, syncErrors?, needsOwner? }` (404 = no badges). No badge on the Team tab
(XG-TR-6: no performance pressure).
