# Flow (b) Lead form + questionnaire + consent

**Who:** booth staff, then the visitor for consent.
**Goal:** a complete lead (contact checked, required answers, consent) in ≤ 3 min for a first-time user
without training (REQ-NF-021); target for a trained user ≤ 60 s.
**Preview:** phones (b) "Lead form + questionnaire" and "Consent and complete".

## Steps and screen states

Three steps with a progress bar: **Contact → Questions → Consent**.

| # | Step | Screen state | Target time (novice) |
|---|---|---|---|
| 1 | Open a captured lead (from the toast, the stack or the list) | Contact card: card thumbnail, name, company, fields; low-confidence fields marked "Please check" (dashed `warning`) | 5 s |
| 2 | Check fields | Tap a marked field → card crop shown above the keyboard; fix or confirm | 20–40 s |
| 3 | Answer questions | Questions as chips, numbered, required marked `*`. Conditional questions appear in place (REQ-F-011). Note field accepts dictation | 40–80 s |
| 4 | "Next: consent" | If a required answer is missing: the first missing question scrolls into view with "Pick one to complete"; button stays tappable | – |
| 5 | Hand the phone to the visitor | Consent screen in the visitor's language (DE / EN / FR … switch top right), large text, checkboxes as full-width rows, signature pad | 20–40 s |
| 6 | "Complete lead" | Success toast "Lead saved. Syncs when online."; return to camera (if came from quick scan) or the list | 1 s |

Draft is always one tap away ("Draft"); leaving the form saves a draft automatically. Required vs.
important (REQ-F-012): required blocks completion, important only warns ("Recommended: Budget").

## Feedback

| Moment | Haptic | Visual |
|---|---|---|
| Chip toggled | `feedback.select` | fill change, check icon |
| Missing required on Next | `feedback.warning` | scroll + inline error on the group |
| Consent checked | `feedback.select` | row fills `brand-subtle` |
| Completed | `feedback.success` | success toast; lead score shown on the consent screen |

## Microcopy

| Key | EN | DE |
|---|---|---|
| title.new | New lead | Neuer Lead |
| step | Step {n} of 3 · {name} | Schritt {n} von 3 · {name} |
| check | Please check: read with low confidence | Bitte prüfen: unsicher gelesen |
| required | Pick one to complete | Bitte wählen, um abzuschließen |
| important | Recommended: {question} | Empfohlen: {question} |
| note.ph | Type or dictate … | Tippen oder diktieren … |
| next | Next: consent | Weiter: Einwilligung |
| handover | Hand the phone over | Gerät dem Besucher geben |
| consent.mail | Send me information by e-mail | Ich möchte Infos per E-Mail erhalten |
| consent.sub | You can withdraw at any time. Privacy notice → | Widerruf jederzeit. Datenschutzhinweis → |
| consent.partner | Share my details with the local partner | Kontaktdaten an Vertriebspartner weitergeben |
| signature | Visitor signature | Unterschrift Besucher |
| complete | Complete lead | Lead abschließen |
| saved | Lead saved. Syncs when online. | Lead gespeichert. Synchronisiert, sobald online. |
| noconsent | No consent: the lead is saved, follow-up e-mails stay off. | Keine Einwilligung: Lead gespeichert, Follow-up-Mails bleiben aus. |

## Error recovery

- **Visitor declines consent:** completing is still allowed; follow-up is blocked (REQ-F-052) and the lead shows "No consent". Consent is never pre-checked.
- **Visitor walks away mid-form:** auto-draft; the list marks the lead "incomplete" (warning dot) and a reminder can follow (REQ-F-053, later).
- **Extraction wrong:** every field is editable; the card image stays attached.
- **App killed / phone locked:** state is in the local store after every change; reopening returns to the same step.
- **Signature pad mis-stroke:** "Clear" in the pad corner.

## Accessibility

Consent screen: text at `font.size.md` minimum, visitor language switch reachable without scrolling,
checkboxes are 56 high rows with the whole row tappable; screen-reader labels include the full consent text.
