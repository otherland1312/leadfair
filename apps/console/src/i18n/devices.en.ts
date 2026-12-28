// Namespace "devices". Key prefixes: dev. Add keys here and in devices.de.ts only.
export const devicesEn = {
  "dev.title": "Devices",
  "dev.sub":
    'Every phone that signed in. Lost one? Wipe it: on its next connection it empties itself and shows "Signed out by your admin".',
  "dev.colDevice": "Device",
  "dev.colPerson": "Person",
  "dev.colLastSeen": "Last seen",
  "dev.colVersion": "App version",
  "dev.colUnsent": "Unsent",
  "dev.unknown": "unknown",
  "dev.removed": "removed from the team",
  "dev.wipe": "Wipe",
  "dev.wipeTitle": "Wipe this phone?",
  "dev.wipeBody":
    "{n, plural, =0 {The phone reported no unsent leads.} one {The phone holds # unsent lead. It is lost when you wipe.} other {The phone holds # unsent leads. They are lost when you wipe.}} On its next connection the phone deletes all lead data and signs out.",
  "dev.wipeUnknown":
    "The phone never reported its unsent leads. On its next connection it deletes all lead data and signs out.",
  "dev.wipeConfirm": "Wipe phone",
  "dev.wipeRequested": "Wipe requested",
  "dev.wiped": "Wiped",
  "dev.wipeDone": "The phone empties itself on its next connection.",
  "dev.cancel": "Cancel",
  "dev.none": "No phone has signed in yet.",
} as const;
