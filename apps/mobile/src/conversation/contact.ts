// @relation(US-248, scope=range_start)
// Contact links and the call note (pure; unit-tested in contact.test.ts). The phone never records or
// reads a call and asks for no call-log permission: it opens the dialer / WhatsApp / Teams, and when the user comes
// back to the app after a contact started from a conversation it offers a note ("call with X, start, approx.
// duration" = the time away from the app) with the user's own words.
export type ContactKind = "phone" | "teams" | "teams_chat" | "whatsapp";
// @relation(US-248, scope=range_end)

export interface ContactLink {
  kind: ContactKind;
  url: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// @relation(US-248-AC5, US-248-AC6, scope=range_start)
/**
 * The buttons for one colleague: the workspace's choice (default phone + teams), only with what the colleague's
 * profile has (own phone number for Call / WhatsApp, the Teams address for Teams), WhatsApp only if installed.
 * D36: Teams uses the member's Teams address from the server (`teamsAddress`; null = no Teams button;
 * a server without the field: the sign-in e-mail) and offers "Teams call" (`/l/call/0/0?users=`) and "Teams chat"
 * (`/l/chat/0/0?users=`). Both are https links: the Teams app opens them when installed, otherwise the browser, so
 * they are shown without the installed check. WhatsApp can only open a chat (wa.me).
 */
export function contactLinks(
  m: { phone?: string | null; label: string; teamsAddress?: string | null },
  o: { buttons: readonly ContactKind[]; installed: { teams: boolean; whatsapp: boolean } },
): ContactLink[] {
  const out: ContactLink[] = [];
  const phone = m.phone && /^\+[1-9][0-9]{6,14}$/.test(m.phone) ? m.phone : null;
  const teams =
    m.teamsAddress !== undefined
      ? m.teamsAddress && EMAIL.test(m.teamsAddress)
        ? m.teamsAddress
        : null
      : EMAIL.test(m.label)
        ? m.label
        : null;
  for (const b of o.buttons) {
    if (b === "phone" && phone) out.push({ kind: "phone", url: `tel:${phone}` });
    if (b === "teams" && teams) {
      out.push({ kind: "teams", url: `https://teams.microsoft.com/l/call/0/0?users=${encodeURIComponent(teams)}` });
      out.push({
        kind: "teams_chat",
        url: `https://teams.microsoft.com/l/chat/0/0?users=${encodeURIComponent(teams)}`,
      });
    }
    if (b === "whatsapp" && phone && o.installed.whatsapp)
      out.push({ kind: "whatsapp", url: `https://wa.me/${phone.slice(1)}` });
  }
  return out;
}
// @relation(US-248-AC5, US-248-AC6, scope=range_end)

/** A contact started from a conversation, remembered until the user is back in the app. */
export interface PendingContact {
  leadId: string;
  name: string;
  kind: ContactKind;
  startedAt: number;
}

/** Ask for a note only after a real absence (the dialer / app was in front for at least a few seconds). */
export const MIN_AWAY_MS = 3_000;
export function shouldAskNote(p: PendingContact | null, backAt: number): boolean {
  return !!p && backAt - p.startedAt >= MIN_AWAY_MS && backAt - p.startedAt <= 6 * 3_600_000;
}

/** The note entry: "Call with Jonas · 14:05 · approx. 3 min" + the user's text. */
export function callNoteBody(
  p: PendingContact,
  backAt: number,
  text: string,
  o: { head: (k: ContactKind, v: { name: string; time: string; min: number }) => string; time: (ms: number) => string },
): string {
  const min = Math.max(1, Math.round((backAt - p.startedAt) / 60_000));
  return `${o.head(p.kind, { name: p.name, time: o.time(p.startedAt), min })}\n${text.trim()}`.trim();
}

/** A2U-17: the note sheet's title key by what was started ("Note about the chat with …" after a Teams chat). */
export const noteTitleKey = (k: ContactKind): "teams.chatTitle" | "call.title" =>
  k === "teams_chat" ? "teams.chatTitle" : "call.title";

/** A2U-17: Teams links open the browser when the Teams app is not installed; the strip says so under the buttons. */
export const teamsOpensInBrowser = (links: readonly ContactLink[], installed: { teams: boolean }): boolean =>
  !installed.teams && links.some((l) => l.kind === "teams" || l.kind === "teams_chat");

/** the Teams address rule of the server (TEAMS_ADDRESS_RE in apps/api/src/teams/address.ts) */
const TEAMS_ADDRESS = /^[^\s@<>"(),;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

// @relation(US-248-AC4, scope=range_start)
/**
 * / A2U-04: the body of PUT /api/teams/address/me from the phone's settings: "default" = the sign-in
 * e-mail (null), "off" = no Teams address (false), "custom" = the typed address (lower case); null = not an address.
 */
export function teamsAddressPayload(
  mode: "default" | "custom" | "off",
  value: string,
): { teamsAddress: string | null | false } | null {
  if (mode === "default") return { teamsAddress: null };
  if (mode === "off") return { teamsAddress: false };
  const v = value.trim().toLowerCase();
  return TEAMS_ADDRESS.test(v) && v.length <= 254 ? { teamsAddress: v } : null;
}
// @relation(US-248-AC4, scope=range_end)
