// @relation(US-110, US-121, US-122, scope=file)
// Identity mails and link landing pages, DE + EN. Plain text first, HTML alternative
// with one button. No tracking. One remote image: the leadfair logo, the same static URL for every recipient
// (brand.ts, BRAND_ASSET_URL). Links carry an opaque token only.
import { mailLogoImg, pageLogo, pageLogoCss } from "../branding/assets.ts";

export type Lang = "de" | "en";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export interface InviteVars {
  inviter: string;
  workspace: string;
  event: string | null;
  link: string;
  playStore: string;
  appStore: string;
  validUntil: string;
}

const T = {
  en: {
    // a fixed subject; names chosen by a workspace only in the body, defused (no links)
    inviteSubject: (_v: InviteVars) => "Your invite to the booth team on leadfair",
    inviteBody: (v: InviteVars) => [
      `${v.inviter} added you to the booth team${v.event ? ` for ${v.event}` : ""} (${v.workspace}).`,
      "",
      "1. Install the leadfair app:",
      `   Android: ${v.playStore}`,
      `   iPhone: ${v.appStore}`,
      "2. Open this link on the same phone. You are signed in. No password.",
      `   ${v.link}`,
      "",
      "Sign in once on Wi-Fi. After that the app also works without network.",
      `The link works until ${v.validUntil}. If you get a new phone, open the link there.`,
      "Do not forward this mail: the link signs in as you.",
    ],
    inviteButton: "Sign in on this phone",
    linkSubject: "Your sign-in link for leadfair",
    linkBody: (link: string, minutes: number) => [
      "Open this link to sign in. No password.",
      `   ${link}`,
      "",
      `The link works once, for ${minutes} minutes. If you did not ask for it, ignore this mail.`,
    ],
    linkButton: "Sign in",
    pageTitle: "Open leadfair",
    pageOpen: "Open the leadfair app",
    pageNoApp: "No app yet? Install it, then tap the button again:",
    pageDesktop: "On a computer? Open this link on your phone.",
    pageEu: "Hosted in the EU (Germany).",
  },
  de: {
    inviteSubject: (_v: InviteVars) => "Ihre Einladung ins Messeteam bei leadfair",
    inviteBody: (v: InviteVars) => [
      `${v.inviter} hat Sie ins Messeteam aufgenommen${v.event ? ` (${v.event})` : ""}, ${v.workspace}.`,
      "",
      "1. Installieren Sie die leadfair-App:",
      `   Android: ${v.playStore}`,
      `   iPhone: ${v.appStore}`,
      "2. Öffnen Sie diesen Link auf demselben Telefon. Sie sind angemeldet. Ohne Passwort.",
      `   ${v.link}`,
      "",
      "Einmal im WLAN anmelden. Danach geht die App auch ohne Netz.",
      `Der Link gilt bis ${v.validUntil}. Bei einem neuen Telefon öffnen Sie den Link dort.`,
      "Bitte nicht weiterleiten: Der Link meldet Sie an.",
    ],
    inviteButton: "Auf diesem Telefon anmelden",
    linkSubject: "Ihr Anmeldelink für leadfair",
    linkBody: (link: string, minutes: number) => [
      "Öffnen Sie diesen Link, um sich anzumelden. Ohne Passwort.",
      `   ${link}`,
      "",
      `Der Link gilt einmal, ${minutes} Minuten lang. Wenn Sie ihn nicht angefordert haben, ignorieren Sie diese Mail.`,
    ],
    linkButton: "Anmelden",
    pageTitle: "leadfair öffnen",
    pageOpen: "leadfair-App öffnen",
    pageNoApp: "Noch keine App? Installieren, dann erneut tippen:",
    pageDesktop: "Am Computer? Öffnen Sie diesen Link auf Ihrem Telefon.",
    pageEu: "Gehostet in der EU (Deutschland).",
  },
} as const;

const html = (lines: readonly string[], button: { label: string; href: string }) =>
  `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;max-width:560px"><div style="margin:0 0 20px">${mailLogoImg()}</div>${lines
    .filter((l) => !l.trim().startsWith("http") && l.trim() !== button.href)
    .map((l) => (l ? `<p style="margin:0 0 8px">${esc(l.trim())}</p>` : ""))
    .join(
      "",
    )}<p><a href="${esc(button.href)}" style="display:inline-block;padding:12px 20px;background:#1f5eff;color:#fff;border-radius:8px;text-decoration:none">${esc(button.label)}</a></p></body></html>`;

/** a workspace / event / inviter name never becomes a link or markup in a platform mail */
export function defuse(s: string | null): string | null {
  if (s === null) return null;
  return s
    .replace(/[<>[\]"]/g, "")
    .replace(/\b(?:https?|ftp):\/\//gi, "")
    .replace(/\bwww\./gi, "www ")
    .replace(/([A-Za-z0-9-])\.([A-Za-z]{2,})\b/g, "$1 $2")
    .replace(/@/g, " at ")
    .slice(0, 80);
}

export function inviteMail(raw: InviteVars, l: Lang) {
  const t = T[l];
  const v = {
    ...raw,
    inviter: defuse(raw.inviter) ?? "",
    workspace: defuse(raw.workspace) ?? "",
    event: defuse(raw.event),
  };
  const lines = t.inviteBody(v);
  return {
    subject: t.inviteSubject(v),
    text: lines.join("\n"),
    html: html(lines, { label: t.inviteButton, href: v.link }),
  };
}

export function linkMail(link: string, minutes: number, l: Lang) {
  const t = T[l];
  const lines = t.linkBody(link, minutes);
  return { subject: t.linkSubject, text: lines.join("\n"), html: html(lines, { label: t.linkButton, href: link }) };
}

/** Landing page of an invite / join / link URL: one button into the app (custom scheme), store links. */
export function landingPage(appUrl: string, stores: { playStore: string; appStore: string }, l: Lang): string {
  const t = T[l];
  return `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(t.pageTitle)}</title>
<style>${pageLogoCss()}h1{margin:0 0 8px}body{font-family:system-ui,sans-serif;margin:0;padding:24px;max-width:480px;line-height:1.5;background:#fff;color:#111}a.b{display:block;text-align:center;padding:16px;margin:16px 0;background:#1f5eff;color:#fff;border-radius:10px;text-decoration:none;font-weight:600;font-size:18px}small{color:#555}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}small{color:#aaa}}</style></head>
<body><h1>${pageLogo(40, true)}</h1><a class="b" id="open" href="${esc(appUrl)}">${esc(t.pageOpen)}</a>
<p>${esc(t.pageNoApp)}</p><p><a href="${esc(stores.playStore)}">Google Play</a> · <a href="${esc(stores.appStore)}">App Store</a></p>
<p><small>${esc(t.pageDesktop)}</small></p><p><small>${esc(t.pageEu)}</small></p></body></html>`;
}

export const pickLang = (s: string | null | undefined): Lang => (s && s.toLowerCase().startsWith("de") ? "de" : "en");
