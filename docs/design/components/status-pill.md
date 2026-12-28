# Sync status (v0.2; was "status pill")

One vocabulary for the state of a lead on the phone and in the console. Source of words,
icons and colour roles: `packages/design-tokens/src/vocab.ts`. Phone: `SyncStatus` (+ `StatusPill` wrapper for
the app's lead status); console: `SyncStatus` / `SyncPill` in `apps/console/src/ui/status.tsx`.

| State | Phone word | Console word | Icon (phone / console) | Colour role |
|---|---|---|---|---|
| `local` | On phone / Auf dem Telefon | On a phone | phone-portrait / phone | `status-local` (neutral) |
| `sent` | Sent / Gesendet | Received / Empfangen | arrow-up-circle / up | `status-sent` |
| `crm` | In CRM / Im CRM | In CRM, "In HubSpot" with the CRM name | checkmark-circle / check | `status-crm` (the only success colour) |
| `needs` | Needs you / Offen, "Needs 2 answers" (ICU); the icon of the state underneath stays (on phone / sent) | To review / Zu prüfen | dot (or the underlying icon) | `status-needs` |
| `paused` | CRM paused | CRM paused | pause | `status-paused` (calm grey-blue, never danger) |
| `error` | — (the booth never sees CRM errors: a lead the CRM rejected reads as the calm "CRM paused") | Fix / Beheben | warning | `danger` |

App mapping (`model/sync.ts`): local/queued/syncing → on phone; synced → sent (paused when the CRM is paused);
crm → in CRM; `crm_status = error` → CRM paused (no red bar, does not jump to the top); refused change or missing
answers → needs you. Console: every status word (pills, the CRM-status filter, analytics breakdown, wizard
summary, CRM-error counters) comes from `syncWord()` / the vocabulary; retired v0.1 words (`RETIRED_STATUS_WORDS`)
may not appear in any catalogue (test). Phone and console words differ on purpose for sent ("Sent" / "Received")
and needs ("Needs you" / "To review").

Variants: `pill` (`-subtle` fill, `font.size.pill` 15 semibold, height 32), `solid` (role fill, `on-` text),
`inline` (no fill); in the contrast theme pills render solid (bold status). All booth pairs ≥ 7:1 in every theme. A state change cross-fades in place
(`timing.status-crossfade`, 120 ms); rows never re-mount.
