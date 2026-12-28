# Experience goals

The user stories in [requirements/stories.sdoc](../requirements/stories.sdoc) say *what* a user can do. These goals say
*how it must feel* while doing it: smooth, clear, appealing, trustworthy, fast at the booth, accessible and lasting
through a fair day. Goal ids `XG-*` are stable. Stories, the usability reviews in `requirements/usability.json`,
comments and test names cite them.

Personas: **BS** booth staff, **BT** temporary booth staff (first day, often in a second language), **EM** event
manager, **CA** CRM admin, **VI** visitor at the booth.

Goals that gate the first release: XG-TR-1, XG-EN-1, XG-EN-2, XG-SM-5, XG-SM-6, XG-CL-1..7, XG-SP-1, XG-SP-3, XG-SP-5,
XG-AX-2, XG-AX-3, XG-TR-4, XG-TR-5, XG-TR-6. Quality goals that come after these: XG-SM-1 for the console grid at 10 k
leads, XG-VA-7 dark-theme parity and the full XG-VA-5 matrix (booth screens first).

## Reference conditions

| Item | Value |
|---|---|
| Reference phone | Mid-range Android 2023, 4 GB RAM (e.g. Galaxy A34 / Pixel 6a, 90–120 Hz display), release build; iPhone 12 (REQ-NF section 5) |
| Reference desktop | 2020 laptop, Chrome stable, 1366×768 and 1920×1080, 4× CPU throttle for perf checks |
| Booth lab | 1,000–2,000 lux overhead light (hall level), 75 dB background noise recording, 3 actors as a queue, one table, cards and badges from the eval set; one round with thin work gloves; one outdoor round (≥ 10,000 lux, open-air area as at bauma / Agritechnica) |
| Hall network | Profiles: **good** (10 Mbit/s, 100 ms RTT); **hall** (250 kbit/s, 800 ms RTT, 5 % loss); **offline**; **flapping** (30 s on / 90 s off). Every latency target names its profile |
| Test users | Booth novices: 10 people who never used the app, ≥ 3 with German or English as second language (BT); admins: 5 first-time event managers / CRM admins (REQ-NF-020/021) |

## Verification methods (referenced below)

| Code | Method | Tooling / output |
|---|---|---|
| **INS** | Instrumentation in the app and console: timestamped events (`capture.shutter`, `capture.stored`, `toast.shown`, `camera.ready`, `lead.status_changed`, `sync.confirmed`, `app.resume`, `battery.level`), sent with the trace ID (REQ-NF-070). Paint latency is measured by VID, not from JS | Per-build dashboard, p50/p95; pilot telemetry |
| **AUT** | Automated checks in CI | Maestro E2E on emulator (camera input from a test frame source) + device-lab job on the reference phone; Android `dumpsys gfxinfo framestats` / Flashlight; `dumpsys batterystats`; Playwright + Lighthouse (CLS, long tasks); axe; Android Accessibility Scanner / Xcode audit; string-catalogue lint; token lint; screenshot regression per screen × state × theme × locale |
| **UTP** | Moderated usability test protocol (booth lab or admin desk) | Task timing, success, errors, SEQ (single ease question 1–7), post-task statements on a 1–5 scale, screen recording |
| **HEU** | Heuristic review by the usability agent + one human | Nielsen 10 + cognitive walkthrough per persona task + the polish checklist (XG-VA-5); findings with screenshots |
| **VID** | 240 fps video of the screen and the finger | Frame-counted latency for tap feedback and flicker |

Cadence: AUT on every merge (device-lab jobs nightly and before each pilot); HEU on every UI step; UTP before the
first pilot fair and after major UI changes, HEU repeated otherwise. UTP numbers (e.g. "≥ 9/10 novices") live here,
never in merge-gating acceptance criteria.

---

## 1. Smoothness

The app reacts the instant it is touched, moves without stutter, and never blinks. At a booth, any hitch reads as
"did it work?" and the staffer looks at the phone instead of the visitor.

### XG-SM-1 60 fps scrolling and transitions
- **Definition:** lists, screen transitions, the scan-frame flash and toasts render at the display rate on the
  reference phone.
- **Why:** BS scroll the list of 80 leads in the evening; EM scroll the console grid with 1,000 leads. Jank makes the
  product feel cheap.
- **Targets:** ≥ 95 % of frames within the display interval at the device's refresh rate (11.1 ms at 90 Hz; or ≤ 16.7
  ms with the display locked to 60 Hz) and 0 frozen frames (> 700 ms) during: list scroll with 500 leads, lead form
  step change, camera ↔ list transition, team view scroll. Console: 0 main-thread tasks > 200 ms in the grid at 10 k
  leads (REQ-NF-010), INP ≤ 200 ms.
- **Verify:** AUT (Maestro scroll script + framestats; Lighthouse/Playwright long-task count); fails the build below
  target.

### XG-SM-2 Tap feedback under 100 ms
- **Definition:** every tappable element shows a pressed state (and haptic where defined in the feedback vocabulary)
  within 100 ms of touch-down, before any work completes.
- **Why:** gloves, noise and bright light make it hard to tell whether a tap registered; a missed tap at the booth
  means a double capture or a lost one.
- **Targets:** pressed paint ≤ 100 ms p95 (≤ 2 frames typical); capture haptic ≤ 50 ms after `capture.shutter`; 100 %
  of Pressables have a pressed style.
- **Verify:** VID on 20 taps per control type; AUT lint: every `Pressable` uses the shared pressed style or a
  component that has one; INS `ui.tap_down → ui.pressed_paint`.

### XG-SM-3 No layout shift, no flicker
- **Definition:** content does not jump or blink when data loads, syncs or re-queries; empty states appear only when
  the list is really empty.
- **Why:** flicker on the device destroys "my lead is safe".
- **Targets:** 0 empty-state flashes and 0 subtitle blinks during a sync of 50 leads (recorded); 0 re-mounts of the
  lead list per live-query re-run; the offline banner overlays or uses reserved space and never pushes the list down;
  toasts are never clipped by the bottom bar; console CLS ≤ 0.05 on every page; skeletons have the final layout's
  size. Counters and live analytics update in place.
- **Verify:** VID frame-by-frame of a scripted sync on device; AUT (Lighthouse CLS; render-count test for the list); a
  regression test for the session loop.

### XG-SM-4 No spinner where the result is already known
- **Definition:** local actions complete visibly at once (optimistic UI); a spinner is allowed only when the user
  truly waits for a remote party.
- **Why:** offline-first means nearly every booth action is a local write that takes milliseconds; a spinner there
  teaches users that the app is slow and network-dependent.
- **Targets:** 0 spinners for capture, answer, consent toggle, complete, delete, undo, event switch, manual-entry
  start (the spinner in `app/lead/new.tsx` goes), console inline edit and retry (row shows "Sending …" in place).
  Allowed with a skeleton + sentence: sign-in, OAuth, CRM field list, test lead, export generation, the first switch
  to an event whose questionnaire is not yet on the phone, the online person lookup (and that one never blocks: hidden
  after 1.5 s). Any wait > 1 s says what it waits for; > 10 s offers to continue elsewhere; no wait ends silently. Console cold start (first page ≈ 9 s on a cold API) shows a skeleton and is
  a hosting target, not a UI exception.
- **Verify:** HEU inventory of every loading indicator per screen against this allow-list; AUT grep for
  `ActivityIndicator`/spinner outside allowed screens.

### XG-SM-5 Shutter to "captured" toast
- **Definition:** time from the capture event (QR decoded, shutter pressed or auto-capture fired) to the toast with
  haptic, and to the camera being ready again.
- **Why:** this is the moment the visitor is waiting for; it decides whether the queue moves.
- **Targets (reference phone, offline and online):**

| Path | Network | Capture → toast + haptic (p95) | Capture → camera ready (p95) |
|---|---|---|---|
| Badge / QR decode | any | ≤ 300 ms | ≤ 1.0 s |
| Card, manual shutter | any | ≤ 600 ms | ≤ 1.5 s |
| Card with in-camera crop + perspective (D15) | any | ≤ 800 ms | ≤ 1.5 s |
| Card name visible, server first-usable fields | good | ≤ 3.0 s (REQ-NF-004) | – |
| Card name visible, on-device OCR (D15) | hall / offline | ≤ 1.5 s, marked provisional | – |
| Card name, server result | hall | whenever it arrives; the toast never says "name follows" while on-device fields exist | – |

  The OCR text is uploaded ahead of the image (a 300 KB image takes ≈ 10 s on the hall profile). The toast never
  blocks the
  next capture; a new capture replaces the toast. Image encoding must not run on the JS thread in the capture path.
- **Verify:** INS (`capture.shutter → toast.shown`, `→ camera.ready`) in an AUT run of 40 badges + 20 cards; UTP
  observation in the booth lab.

### XG-SM-6 Perceived sync: "my lead is safe"
- **Definition:** at any moment the user can tell, without thinking, where each lead is (on phone / sent / in CRM /
  needs you) and believes nothing is lost.
- **Why:** sync delays are the most common complaint about lead apps; booth staff are judged on lead counts.
- **Targets:** lead status change visible ≤ 1 s after it happens; offline banner ≤ 3 s after loss, never flickering
  below 3 s; "In CRM" p95 ≤ 60 s online (REQ-NF-003, US-336); a CRM outage shows as one calm "CRM is paused" message,
  not as many errors (US-337); no text claims offline while online ("Syncs when online" on the completion toast while
  online); end-of-day verdict on one screen (US-331); UTP statement "I was sure no lead was lost" ≥ 4.5/5 mean, no
  participant below 4; pilot: 0 support tickets of the type "where is my lead".
- **Verify:** AUT (network profiles: status transitions and banner timing); UTP; INS (`lead.status_changed` latency,
  time-to-CRM histogram).

## 2. Clarity

A stranger understands every screen at first sight. Applies hardest to BT (first day, second language) and to the
visitor (VI), who sees one screen once.

### XG-CL-1 One primary action per screen; at most one decision at the booth
- **Definition:** each screen has exactly one filled primary button in the thumb zone; booth screens ask for at most
  one decision at a time.
- **Why:** Crowded screens overwhelm first-day staff.
- **Targets:** 1 primary button per screen (100 %); booth screens ≤ 1 decision; secondary actions visibly weaker;
  destructive actions never primary.
- **Verify:** AUT screenshot audit (count of primary-variant buttons via testIDs per screen); HEU cognitive
  walkthrough of US-201, US-211, US-221, US-231.

### XG-CL-2 Status is always visible
- **Definition:** active event, online/offline, per-lead sync state, and "needs you" counts are visible where the user
  works, without navigation.
- **Why:** BS must never wonder which fair they capture for or whether a lead left the phone; EM/CA need queues
  visible as counts.
- **Targets:** event name visible on camera and list (100 %); every lead row and lead screen shows a status pill with
  icon + word + colour; console nav shows error/review counts; team list shows signed in / last sync (US-121).
- **Verify:** HEU checklist per screen; AUT snapshot asserts presence of status elements.

### XG-CL-3 Plain language, no internal terms
- **Definition:** UI text uses the user's words; identifiers, codes, formulas and debug text never appear outside a
  folded "Details".
- **Why:** examples to avoid: `crm_connector`, `INSUFFICIENT_IDENTITY`, `0.889: lastName=exact(+8.8)`, "created fake
  contact fake-c2 … calls=0", "booth-1", and the phone shows "Clock offset to server", "changes waiting to upload".
  Each one erodes trust.
- **Targets:** 0 snake_case tokens, `=` expressions, raw error codes or internal IDs in rendered UI text (outside
  "Details"); verbs on buttons ("Complete lead", not "Submit"); people shown by name, not device label.
- **Verify:** AUT string lint over both catalogues + a rendered-DOM/text scan of every screenshot (regex:
  `[a-z]+_[a-z]+`, `\w+=`, `[A-Z]{3,}_[A-Z]+`); HEU.

### XG-CL-4 Errors say what happened and what to do
- **Definition:** every error message has a cause and a next action in the user's language; raw system messages only
  under "Details".
- **Why:** BS cannot call support from the booth; CA must fix, not decode.
- **Targets:** 100 % of error keys have a cause + action (lint: error strings without an action or button fail); no
  message of the form "failed: {reason}" with a raw reason; a wrong action never shows a success style; booth staff
  are never asked to fix CRM mapping (flow c).
- **Verify:** AUT catalogue lint; HEU fault-injection walkthrough (offline sign-in, CRM 503, picklist error, disk
  full, camera denied).

### XG-CL-5 Reading level fit for temporary staff
- **Definition:** booth-facing text is short and simple enough for a first-day agency worker reading in a second
  language.
- **Why:** BT (≤ 3 min to the first lead without training).
- **Targets:** booth strings: ≤ 12 words per sentence; every word in a B1 word list (DE: Goethe B1 list; EN: CEFR B1
  list) or in a glossary of product terms (Lead, Badge, CRM); no instructions that need scrolling; first-run guidance
  ≤ 1 coach mark. Readability formulas are not used: on short UI strings they are meaningless. UTP: ≥ 9/10 novices
  complete a lead in ≤ 3 min (REQ-NF-021), including ≥ 3 second-language users; ≥ 8/10 explain the toast and the
  status pill in their own words.
- **Verify:** AUT word-count + word-list check over the booth subset of the catalogue; UTP.

### XG-CL-6 DE/EN parity
- **Definition:** every string exists in German and English with equal meaning; layouts work for the longer German
  text.
- **Why:** German Mittelstand customers expect German; international staff need English.
- **Targets:** 0 missing keys; 0 hard-coded strings; correct plurals in both languages; no English staff text on a
  German visitor screen; 0 truncation of required information at +35 % pseudo-locale and 200 % font scale; dates,
  numbers and currency formatted per locale (console wizard shows `04/12/2027` in EN, must show `12.04.2027` in DE).
- **Verify:** AUT (catalogue key diff, existing `i18n.test.ts`, pseudo-locale screenshots, lint for literal strings in
  JSX); HEU on DE screenshots.

### XG-CL-7 Consent is fast for staff and readable for a stranger
- **Definition:** consent is fast and honest in both paths: by default staff ask and record the spoken answer
  (US-230); a visitor who wants to read gets a screen with only visitor content, in their language, understood without
  help in 20 s (US-231). Marketing consent becomes valid only after the double opt-in click (D18, US-235).
- **Why:** legal validity of consent (D5, D18, UWG §7) and the company's image at its own booth; most visitors do not
  want to hold a stranger's phone.
- **Targets:** staff path: one decision, ≤ 5 s, wording = published version (US-117). Visitor screen: published text
  word for word; no score, rating, type, step counter or staff text (US-223); language switch visible without
  scrolling; nothing pre-ticked; opening the privacy notice never changes a box; signature optional, its button says
  "Clear / Zurücksetzen"; the screen ends with "give back to staff"; body text ≥ 18 px, contrast ≥ 7:1. DOI mail: in
  the visitor language, one confirm click, works without login. UTP 5-second + 20-second test: ≥ 8/10 strangers can
  state what they agreed to and how to withdraw.
- **Verify:** UTP with passers-by (not staff); HEU; AUT asserts the visitor screen renders no score/rating testID and
  that tapping the notice leaves consent unchanged.

## 3. Visual appeal

It looks like a product a German Mittelstand company trusts with customer data: calm, consistent, finished. 

### XG-VA-1 Consistent use of design tokens
- **Definition:** all colour, type, spacing, radius, elevation, motion and touch sizes come from
  `packages/design-tokens`.
- **Targets:** 0 raw hex colours or px font sizes in app/console components; magic numbers only with a comment and a
  token proposal; changing the brand hue in the playground restyles both apps with 0 code changes.
- **Verify:** AUT token lint (ESLint rule + stylelint for the console); playground hue swap screenshot diff.

### XG-VA-2 Typographic hierarchy
- **Definition:** each screen has one clear title, one body size and at most two supporting sizes; weight carries
  emphasis, not colour alone.
- **Targets:** ≤ 4 font sizes and ≤ 2 weights per screen; one H1/title; body ≥ 17 px on phone (token), ≥ 15 px
  console; line length 45–80 characters in console text blocks.
- **Verify:** HEU with a computed-style audit (console) and theme-call audit (app).

### XG-VA-3 Spacing rhythm
- **Definition:** spacing follows the token scale (4/8 grid); related items are grouped, unrelated separated.
- **Targets:** 100 % of margins/paddings/gaps are token values; equal elements have equal spacing across screens;
  console cards align to one grid.
- **Verify:** AUT token lint; screenshot regression; HEU overlay of an 8 px grid on key screens.

### XG-VA-4 Imagery and iconography
- **Definition:** one icon family and stroke, icons always with a label where meaning is not universal; images are
  clean and purposeful.
- **Targets:** single icon set (Ionicons outline) with consistent size tokens; no icon-only buttons for primary tasks;
  card thumbnails show the cropped card (US-202); empty states use one illustration style with one action.
- **Verify:** HEU inventory; UTP icon-recognition check for icon-only controls (≥ 9/10 correct, otherwise label it).

### XG-VA-5 Polish checklist (every screen, both apps)
Each screen ships only when every row is designed and screenshotted:

| State | Example in this product |
|---|---|
| Empty | No leads yet; no review items ("All leads are in the CRM.") |
| Loading | Skeleton of the final layout; CRM field list "Reading your HubSpot fields …" |
| Partial data | Badge without name yet; card before extraction; lead without company |
| Error | Offline sign-in; CRM rejected; camera denied; disk full |
| Long content | "Maschinenbau Müller-Lüdenscheidt GmbH & Co. KG", double surnames, 5,000-char note |
| Volume | 500 leads on the phone; 10 k in the console grid |
| Offline / flapping network | Banner timing, pills, no blink |
| Accessibility | 200 % font scale, screen reader order, reduced motion |
| Themes and locales | Light, dark, DE, EN |

- **Targets:** 100 % of rows covered for every MVP screen.
- **Verify:** AUT screenshot matrix (screen × state × theme × locale) reviewed in HEU; missing cells fail the review.

### XG-VA-6 Looks like a product a Mittelstand company trusts
- **Definition:** nothing looks like a prototype, a test environment or a consumer toy; legal and hosting facts are
  visible where a buyer or DPO looks.
- **Targets:** 0 test/debug artefacts in production UI (e.g. "Stripe test mode", fake IDs, raw logs); German legal
  terms correct (Datenschutzhinweise, Einwilligung, Auftragsverarbeitung); console footer: EU hosting, Impressum,
  Datenschutz, AVV link (US-104); invoices with VAT and PO number (US-101); preference test with 5 event managers /
  DPOs from Mittelstand firms: "I would show this to our Geschäftsführung / DPO" ≥ 4/5 mean; 5-second test: ≥ 60 % of
  the words named fall in the trust set {seriös, klar, professionell, aufgeräumt, zuverlässig} and 0 words from
  {billig, unfertig, verwirrend, verspielt}.
- **Verify:** UTP preference + 5-second test; HEU against a trust checklist.

### XG-VA-7 Dark and light
- **Definition:** both themes are complete and equally polished; the camera UI is always dark.
- **Targets:** every screen in both themes in the screenshot matrix; WCAG AA contrast in both (token build enforces);
  theme follows the OS. Not pilot-gating beyond the booth screens (see "Pilot priority").
- **Verify:** AUT contrast check on tokens + screenshots.

## 4. Confidence and trust

### XG-TR-1 Nothing gets lost, and the user can see it
- **Definition:** captured data survives offline periods, app kills, shift changes and errors, and the UI proves it.
- **Targets:** 0 lost leads in the chaos suite (REQ-NF-001: 120 h offline, 2,000 leads, kills, flapping network);
  every capture confirmed by toast + count; sign-out blocked or warned with pending uploads (US-242); end-of-day
  verdict (US-331); UTP "I was sure no lead was lost" ≥ 4.5/5.
- **Verify:** AUT chaos suite; UTP; HEU of every exit path (sign-out, event switch, wipe, uninstall warning).

### XG-TR-2 Mistakes are cheap: undo, and consequences stated before destruction
- **Definition:** wrong captures and edits can be reversed; irreversible actions say exactly what will happen before
  they run.
- **Targets:** the undo action stays on the latest capture's toast for 5 s; a new capture replaces the toast, and the
  earlier capture stays undoable from the stack for 60 s ("Undo" on its row); delete reachable on every lead step and
  from the list (swipe with a button twin); corrections never overwrite a CRM value changed since we wrote it
  (US-205b); every destructive confirm names its scope ("removed from this phone and the event; the HubSpot record
  stays"); 0 one-tap irreversible actions.
- **Verify:** HEU; UTP task "delete the lead you scanned by mistake" ≥ 9/10 success in ≤ 15 s.

### XG-TR-3 Access is right without anyone remembering
- **Definition:** people get access fast and lose it on time; lost devices are wipeable.
- **Targets:** invite-to-capturing ≤ 60 s (US-122); temp access expires at pass end (US-123); wipe visible in the
  console with last-seen per device (US-411).
- **Verify:** AUT E2E; HEU of the admin flow.

### XG-TR-4 The visitor is treated with respect
- **Definition:** the visitor sees only what concerns them, can refuse without awkwardness, and is told what happens
  to their data.
- **Targets:** "without scan" path one tap from the camera (US-206); default consent path does not hand over the phone
  (US-230); no internal data on visitor screens (US-223); Art. 14 notice available (US-233); DOI before any marketing
  mail (US-235); one-click withdrawal (US-404).
- **Verify:** UTP with passers-by; DPO review of screens.

### XG-TR-5 Discreet in front of the visitor
- **Definition:** what staff record about a visitor cannot be read over their shoulder.
- **Why:** staff dislike screens that show "C", "competitor" or "cold" while the visitor stands next to them.
- **Targets:** rating and contact type on the capture screen and toast are neutral symbols (letter in a small chip,
  icon), never the words "cold", "competitor" or a score in large type; the visitor-facing screen shows none of them
  (US-223).
- **Verify:** HEU on capture, toast and lead screens; AUT asserts no rating/type words above body size on booth
  screens.

### XG-TR-6 Works-council-safe by default
- **Definition:** the product does not monitor named employees unless the customer decides so.
- **Why:** per-person lead counts can need Betriebsrat co-determination (§ 87 (1) no. 6 BetrVG); EMs will be asked who
  sees them.
- **Targets:** per-person statistics off by default, switchable by an owner with an audit entry (US-356); a one-page
  description for works council and DPO linked from the setting; the team readiness list (US-121) shows operational
  state only (signed in, last sync), no counts.
- **Verify:** AUT on a new workspace (no per-person numbers in analytics or exports); DPO review.

## 5. Speed at the booth

### XG-SP-1 Capture without losing the visitor
- **Targets:** unlock → camera live ≤ 2 taps and ≤ 1 s warm (US-214); badge capture ≤ 5 s from "may I scan?" to toast;
  card ≤ 8 s; eyes off the visitor ≤ 3 s per capture; quick scan ≥ 20 badges/min (REQ-F-024).
- **Verify:** UTP booth lab with a 3-person queue (timed from video); INS.

### XG-SP-2 Complete a lead in under a minute when trained
- **Targets:** trained BS: capture + 4 questions + consent ≤ 60 s median; taps for the 4-question path ≤ 10; no typing
  required for the common path (chips, dictation).
- **Verify:** UTP with trained users (after one practice lead); INS completion-time histogram in the pilot.

### XG-SP-3 Novices succeed without training
- **Targets:** REQ-NF-021: ≥ 9/10 novices complete a lead in ≤ 3 min; ≥ 8/10 first capture in ≤ 30 s from app open;
  SEQ ≥ 6/7.
- **Verify:** UTP.

### XG-SP-4 The office work after the fair is fast
- **Targets:** setup ≤ 60 min for 5/5 first-time admins (REQ-NF-020), design target 25 min; fix one CRM error ≤ 30 s,
  a batch ≤ 60 s (flow e); clear 50 review items ≤ 10 min with keyboard; console filter/sort p95 ≤ 1 s (REQ-NF-010).
- **Verify:** UTP admin sessions; AUT perf.

### XG-SP-5 Minimum lead first, completeness later
- **Definition:** in the rush a lead is identity + rating and nothing more, and that is a valid, syncable lead;
  completeness is measured by the next morning, not in the 60-s path.
- **Why:** practitioners capture badge + rating in the queue and complete later (US-211, US-303).
- **Targets:** required questions block "complete", never saving or syncing; a minimum lead takes ≤ 2 taps after the
  capture; pilot: ≥ 80 % of A-rated conversations complete by 10:00 the next day.
- **Verify:** AUT (minimum lead syncs); INS completion-time telemetry in the pilot.

### XG-SP-6 Resume from the pocket
- **Definition:** the phone spends 20 minutes in a pocket or on the counter and is needed again within 2 s.
- **Targets:** camera ready ≤ 1.5 s after 30 min in the background on the reference phone (not only warm start); the
  app returns to the camera when an event is active (US-214); no re-login or splash on resume.
- **Verify:** AUT device-lab job (background 30 min, resume, time to `camera.ready`); VID.

## 6. Accessibility (WCAG 2.2 AA, gloves, one hand, bright halls)

### XG-AX-1 WCAG 2.2 AA in both apps
- **Targets:** 0 critical/serious findings in axe and platform scanners (REQ-NF-022, EAA); every control has a
  localised accessible name and role; focus visible (3 px ring); screen-reader order follows visual order; 200 % font
  scale without loss; reduced motion honoured. Manual audit of the top 10 flows before GA (REQ-NF-022 later scope).
- **Verify:** AUT; manual TalkBack/VoiceOver pass in HEU for US-201, US-221, US-231.

### XG-AX-2 Glove and one-hand use
- **Targets:** touch targets ≥ 48 dp everywhere, ≥ 56 dp for booth actions, gap ≥ 8 (tokens); primary booth actions in
  the bottom third; no gesture-only required actions (swipe always has a button twin); all booth tasks completable
  one-handed on a 6.1–6.7" phone; UTP with thin work gloves: ≥ 9/10 complete US-201 + US-221.
- **Verify:** AUT target-size check; HEU thumb-zone overlay; UTP glove round.

### XG-AX-3 Readable in a bright hall
- **Targets:** body text contrast ≥ 4.5:1, booth-critical text (status, toasts, consent) ≥ 7:1; text over the camera
  always on a scrim with ≥ 7:1; status never by colour alone (icon + word); readable at 1,500 lux at arm's length
  (UTP: ≥ 9/10 read the status pill correctly).
- **Verify:** AUT contrast on tokens and screenshots; UTP in the booth lab.

### XG-AX-4 Outdoor and mixed light
- **Definition:** booth-critical screens stay readable in open-air areas and under glare from glass façades.
- **Targets:** capture, toast, status and consent screens readable at ≥ 10,000 lux at arm's length with the app's
  high-contrast option (black/white, bold status); the app suggests maximum brightness on the camera screen once per
  day; UTP outdoor round: ≥ 9/10 read the status pill and the toast correctly.
- **Verify:** UTP outdoor round; AUT contrast check of the high-contrast theme (≥ 7:1 everywhere).

## 7. Endurance through a fair day

### XG-EN-1 Battery for a full fair day
- **Definition:** a phone that starts at 100 % at 08:30 still captures at 18:00.
- **Why:** a dead phone at 15:00 is the most common booth tech failure; staff carry power banks only if told.
- **Targets (reference phone, screen at booth brightness):** ≤ 6 % battery per hour with the app in the foreground
  idle (camera preview paused after 30 s without movement, instant resume ≤ 1 s); ≤ 25 % for a 4-h script with 60
  captures; at 20 % a hint "Battery low · your leads are safe · plug in or use a power bank"; the pre-fair checklist
  (US-121 invite mail) tells staff to bring a power bank.
- **Verify:** AUT device-lab job with `dumpsys batterystats` over the 4-h script; INS `battery.level` per hour in the
  pilot.

### XG-EN-2 The session survives the whole fair
- **Definition:** nobody is signed out, blocked by a token expiry or forced to update between the event's start and
  end.
- **Why:** a token expiring on day 3 in a dead hall, or a forced update in the morning queue, stops capture.
- **Targets:** offline session valid ≥ event length + 2 days; 0 forced sign-outs during the event window (admin
  removal and wipe excepted, US-413, US-411); 0 forced app updates during a tenant's declared event window
  (REQ-NF-071); a needed update is offered after the event day ends.
- **Verify:** AUT (clock-advanced session test over 5 event days offline; update-gate test with a pinned event window).

---

## Goals × stories (most affected)

| Goal | Stories |
|---|---|
| XG-SM-1 60 fps | US-301, US-303, US-331, US-351, US-216 |
| XG-SM-2 Tap feedback | US-201, US-219, US-221, US-230 |
| XG-SM-3 No shift/flicker | US-207, US-331, US-351, US-205 |
| XG-SM-4 No needless spinner | US-213, US-312, US-332, US-113, US-122 |
| XG-SM-5 Shutter → toast | US-201, US-202, US-203, US-203b, US-211 |
| XG-SM-6 Perceived sync | US-207, US-331, US-336, US-337, US-242 |
| XG-CL-1 One action | US-122, US-206, US-208, US-221, US-230, US-311 |
| XG-CL-2 Status visible | US-121, US-211, US-303, US-411, US-415 |
| XG-CL-3 Plain language | US-101, US-311, US-331, US-334, US-301, US-344 |
| XG-CL-4 Actionable errors | US-114, US-118, US-119, US-201, US-332, US-337 |
| XG-CL-5 Reading level | US-122, US-133, US-201, US-221 |
| XG-CL-6 DE/EN parity | US-231, US-235, US-401, US-404 |
| XG-CL-7 Consent | US-117, US-223, US-230, US-231, US-233, US-235 |
| XG-VA-1..3 Tokens, type, spacing | all UI stories; visual overhaul baseline |
| XG-VA-4 Imagery/icons | US-202, US-213, US-302 |
| XG-VA-5 Polish checklist | every now-round screen (booth first) |
| XG-VA-6 Mittelstand trust | US-101, US-104, US-110, US-334, US-352 |
| XG-TR-1 Nothing lost | US-207, US-242, US-331, US-337, US-118 |
| XG-TR-2 Cheap mistakes | US-204, US-205, US-205b, US-315, US-411 |
| XG-TR-3 Access right | US-122, US-123, US-411, US-413 |
| XG-TR-4 Visitor respect | US-206, US-223, US-230, US-233, US-235, US-404 |
| XG-TR-5 Discretion | US-218, US-219, US-223 |
| XG-TR-6 Works council | US-356, US-121, US-351 |
| XG-SP-1..3 Booth speed | US-201, US-203, US-211, US-214, US-133 |
| XG-SP-4 Office speed | US-111, US-114, US-302, US-332, US-344 |
| XG-SP-5 Minimum lead | US-211, US-219, US-303 |
| XG-SP-6 Resume | US-214 |
| XG-EN-1 Battery | US-214, US-121 |
| XG-EN-2 Session | US-242, US-122, US-413 |
| XG-AX-1..3 Accessibility | US-201, US-221, US-231, US-215 |
| XG-AX-4 Outdoor light | US-201, US-230, US-331 |
