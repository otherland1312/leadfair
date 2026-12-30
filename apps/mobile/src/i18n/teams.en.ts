// @relation(US-261, US-248-AC4, US-248-AC5, US-248-AC6, scope=range_start)
// Namespace "teams" (Teams channel cards and Teams addresses). Key prefix: teams. Add keys here and in teams.de.ts only.
export const teamsEn = {
  // @relation(US-248-AC6, scope=range_start)
  // D36: the two Teams buttons of a colleague (strip and conversation)
  "teams.call": "Teams call",
  // @relation(US-248-AC6, scope=range_end)
  "teams.chat": "Teams chat",
  // the call-note head after a Teams chat started from a conversation
  "teams.chatHead": "Teams chat with {name} · {time} · approx. {min} min",
  // A2U-17: the note sheet after a Teams chat; Teams links without the app
  "teams.chatTitle": "Note about the chat with {name}?",
  "teams.browser": "Teams app not installed: opens in the browser.",
  // A2U-20: no way to reach a colleague: who can fix it
  "teams.noneHint":
    "{name} can add a phone number and a Teams address in Settings; an admin can set the Teams address in the console (Team).",
  // @relation(US-248-AC4, scope=range_start)
  // / A2U-04: the own Teams address in Settings
  "teams.own.title": "My Teams address",
  // @relation(US-248-AC4, scope=range_end)
  "teams.own.sub":
    'Colleagues reach you with "Teams chat" and "Teams call", and key-account cards @mention you with it.',
  "teams.own.default": "Sign-in e-mail ({email})",
  "teams.own.custom": "Another address",
  "teams.own.off": "No Teams address",
  "teams.own.input": "Teams address",
  "teams.own.save": "Save Teams address",
  "teams.own.saved": "Teams address saved.",
  "teams.own.invalid": "Enter the address used in Teams, e.g. lisa.schmidt@kessler.de.",
  "teams.own.needsAdmin":
    "This address is outside your company's sign-in domains. An admin can set it for you in the console (Team).",
  "teams.own.taken": "A colleague already uses this Teams address.",
  "teams.own.failed": "Not saved. Try again when you are online.",
} as const;
// @relation(US-261, US-248-AC4, US-248-AC5, US-248-AC6, scope=range_end)
