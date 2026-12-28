# Flow (d) Admin self-serve setup wizard

**Who:** a first-time admin (marketing ops / event manager), desktop browser, no vendor help.
**Goal:** from sign-up to a test lead in the CRM in ≤ 60 min with 0 vendor contacts (REQ-NF-020);
design target 25 min.
**Preview:** desktop frame (d), step 4.

## Order

Event → Questionnaire → Connect CRM → Mapping template → Invite staff → Test lead (6 steps, REQ-F-006 count).
Reason for event first: the admin sees the product take shape before the CRM step, which can need IT
approval. **Open:** REQ-F-006 lists "connect CRM" first; align one of the two.

Layout: left step list (done = green check, current = brand number, upcoming = outlined number, each
with a one-line summary), right a single card with one task, footer with Back / secondary / primary.
Progress saves on every change; "Finish later" is always visible. The header shows the remaining time
estimate.

## Steps

| # | Step | Content and screen states | Target |
|---|---|---|---|
| 1 | Event | Name, dates, venue, booth; or "Clone a past event" (REQ-F-005). Language(s) of staff and visitors | 3 min |
| 2 | Questionnaire | Start from a template (B2B qualification, 6 questions) or empty; chips preview exactly as staff will see them on the phone; mark required/important | 10 min |
| 3 | Connect CRM | HubSpot / Salesforce tiles → OAuth pop-up → "Connected to kessler-sales"; object/field list loads ≤ 30 s (REQ-F-002). Loading state: skeleton table + "Reading your HubSpot fields …" | 4 min |
| 4 | Mapping template | Default template pre-maps standard fields (REQ-F-003); each questionnaire item has a target. Status per row: Auto / Needs choice / Type mismatch. "Run dry-run" checks types, picklists, required fields (REQ-F-004); errors listed per row with the fix. Primary is disabled until dry-run passes; tap explains why | 6 min |
| 5 | Invite staff | Paste e-mails or share a join link/QR; roles default to "Booth staff"; temporary staff need no account password (magic link) | 2 min |
| 6 | Test lead | "Send a test lead" writes one record and links to it in the CRM ("Open in HubSpot ↗"); success state with confetti-free check and "You're ready for Hannover Messe" | 1 min |

## Feedback

Web, no haptics. Success: row status pills + step check animation (`motion.duration.base`). Errors:
inline on the row, plus a summary line in the footer ("Dry-run: 1 error, 1 open").

## Microcopy

| Key | EN | DE |
|---|---|---|
| title | Set up your first event | Erstes Event einrichten |
| eta | About {m} minutes left · progress saves by itself | Noch etwa {m} Minuten · Fortschritt wird automatisch gespeichert |
| later | Finish later | Später fortsetzen |
| s1 | Event | Event |
| s2 | Questionnaire | Fragebogen |
| s3 | Connect CRM | CRM verbinden |
| s4 | Mapping template | Feldzuordnung |
| s5 | Invite staff | Team einladen |
| s6 | Test lead | Test-Lead |
| map.title | Where do answers go in HubSpot? | Wohin gehen die Antworten in HubSpot? |
| map.sub | {a} of {b} fields mapped automatically. Resolve the {c} marked rows. | {a} von {b} Feldern automatisch zugeordnet. Lösen Sie die {c} markierten. |
| map.auto | Auto | Automatisch |
| map.choose | Choose a HubSpot field … | HubSpot-Feld wählen … |
| map.type | Type mismatch: multi-choice → single-choice in HubSpot | Typ passt nicht: Mehrfachauswahl → Einzelauswahl in HubSpot |
| dry | Run dry-run again | Probelauf wiederholen |
| dry.result | Dry-run: {e} error, {o} open | Probelauf: {e} Fehler, {o} offen |
| next | Next: invite staff | Weiter: Team einladen |
| crm.loading | Reading your HubSpot fields … | HubSpot-Felder werden gelesen … |
| ready | You're ready for {event}. | Sie sind bereit für {event}. |

## Error recovery

- **OAuth cancelled / no admin rights:** "HubSpot did not grant access. You need a HubSpot super admin. [Send this step to a colleague]" – the step can be delegated by link; the rest continues.
- **Field list slow (> 30 s):** keep the skeleton, show "Still reading (large account) …", never a blank page.
- **Dry-run errors:** each row says the fix (choose another field, create the property in HubSpot, change the question type) with a one-click action where possible.
- **Test lead fails:** the CRM's message translated to plain words + the raw message under "Details"; "Try again" after the fix.
- **Admin leaves:** the dashboard home shows the checklist with the next step until done.
