# Screenshots

| File | What |
|---|---|
| `capture-demo.gif`, `capture-demo.mp4` | Phone app, screen recording: a business card is captured by itself, the lead opens and the questions are answered with chips |
| `phone-screens-{light,dark}.png` | Phone app: quick scan, lead form, visitor consent and the offline lead list, side by side |
| `phone-scan-{light,dark}.png` | Phone app: the camera screen right after a capture, full screen |
| `phone-capture-{light,dark}.png` | Crop of the camera screen: the captured card and the toast with the name and undo |
| `phone-consent-{light,dark}.png` | Crop of the consent screen that the visitor reads and ticks |
| `console-leads-{light,dark}.png` | Console: the leads grid of one event with rating, contact type, topic, owner, CRM state and consent |
| `console-lead-{light,dark}.png` | Console: one lead with contact fields, answers and the follow-up card |
| `console-analytics-{light,dark}.png` | Console: live analytics and the daily debrief of the fair |
| `console-setup-light.png` | Console: the setup wizard for a new event |

All images are real screens with fictional demo data: the people, companies, cards and addresses are invented.

The console images are rendered by `pnpm design:showcase` from a demo workspace.

The phone images and the recording come from the EN-1 fixture build of the Android app (`EXPO_PUBLIC_EN1=1`) on an
Android emulator, against a throwaway backend seeded by `apps/api/src/seed.ts`. The camera shows synthetic card
images from `apps/mobile/modules/card-capture/fixtures/` instead of camera frames, and the route parameter `fxhud=0`
hides the test counters of that build. The status bar is Android's demo mode (9:41). The recording is trimmed and
scaled to 360 px, the four-up pictures are composed from 1080 × 2400 screenshots.
