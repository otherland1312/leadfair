# Screenshots

| File | What |
|---|---|
| `console-leads-{light,dark}.png` | Console: the leads grid of one event with rating, contact type, topic, owner, CRM state and consent |
| `console-lead-{light,dark}.png` | Console: one lead with contact fields, answers and the follow-up card |
| `console-analytics-{light,dark}.png` | Console: live analytics and the daily debrief of the fair |
| `console-setup-light.png` | Console: the setup wizard for a new event |
| `phone-screens-{light,dark}.png` | Phone app: quick scan, lead form, visitor consent and the lead list in airplane mode |

The console images are real screens of the console, rendered by `pnpm design:showcase` from a demo workspace.
The phone images are screenshots of the fixture build (`apps/mobile/e2e`) on an Android emulator, against the demo
workspace of `apps/api/src/seed.ts`. The fixture build feeds the synthetic cards of
`apps/mobile/modules/card-capture/fixtures` to the camera pipeline and shows its test counters on the camera screen.
All people, companies and addresses are invented.
