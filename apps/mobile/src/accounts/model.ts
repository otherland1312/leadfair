// @relation(US-210, US-210-AC2, US-210-AC6, US-210-AC4, scope=file)
// Recognise an existing customer on the phone (D36), pure rules (unit-tested in model.test.ts):
//   - the label "Customer · owner: M. Schulz" comes from the server when online (GET /api/accounts/match, within the
//     3 s budget) and from the offline cache of the team's top accounts otherwise;
//   - the cache (name, domain, owner display name only) is downloaded the evening before each event day and on demand,
//     and deleted at event end, sign-out and remote wipe;
//   - free-mail domains (gmail, web.de, gmx …) never match by domain; the name match is exact on the
//     normalised company name (legal form, case and punctuation ignored; umlauts fold like the server: ü -> ue, ß -> ss);
//   - only a domain is an anchor offline; the name alone is "possible" (a question without the owner), and
//     several cached accounts with that name give no label at all.

export interface TopAccount {
  name: string;
  domain: string | null;
  ownerName: string | null;
}
export interface AccountCache {
  eventId: string;
  fetchedAt: string;
  validUntil: string;
  accounts: TopAccount[];
}
export interface Label {
  accountName: string;
  ownerName: string | null;
  /** "server" = online match; "cache" = the offline top-account cache */
  from: "server" | "cache";
  /** the company name alone: "Possible customer: X?" with one tap to confirm, no owner */
  possible: boolean;
}

export const FREE_MAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "gmx.de",
  "gmx.net",
  "gmx.at",
  "gmx.ch",
  "web.de",
  "t-online.de",
  "freenet.de",
  "posteo.de",
  "mail.de",
  "yahoo.com",
  "yahoo.de",
  "outlook.com",
  "outlook.de",
  "hotmail.com",
  "hotmail.de",
  "live.com",
  "live.de",
  "icloud.com",
  "me.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
  "arcor.de",
  "online.de",
  "bluewin.ch",
]);

const LEGAL =
  /\b(gmbh\s*&\s*co\.?\s*kg(aa)?|gmbh|mbh|ag|kgaa|kg|ohg|gbr|ug|haftungsbeschraenkt|e\.?\s?v|se|co|inc|incorporated|ltd|limited|llc|plc|corp|corporation|sa|sarl|sas|bv|nv|srl|spa|oy|ab|as|aps|holding|group|gruppe)\b\.?/g;
// the same fold as the server (connector-sdk er.ts): "Müller" and "Mueller" are one name, "Weiß" is "weiss"
const fold = (s: string) =>
  s
    .replace(/ß/g, "ss")
    .replace(/[äÄ]/g, "ae")
    .replace(/[öÖ]/g, "oe")
    .replace(/[üÜ]/g, "ue")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
/** the server's connector-sdk normCompany: "Müller Hydraulik GmbH" -> "mueller hydraulik" */
export const normCompany = (s?: string | null) =>
  fold((s ?? "").toLowerCase())
    .replace(/&/g, " & ")
    .replace(LEGAL, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export function domainOf(s?: string | null): string {
  const v = (s ?? "").trim().toLowerCase();
  if (!v) return "";
  const host =
    v.includes("@") && !v.includes("/")
      ? v.slice(v.lastIndexOf("@") + 1)
      : v.replace(/^[a-z]+:\/\//, "").split(/[/?#:]/)[0]!;
  return host.replace(/^www\d?\./, "").replace(/\.$/, "");
}
/** organisation domain from website or e-mail; never a free-mail domain */
export function orgDomain(k: { email?: string | null; website?: string | null }): string {
  const w = domainOf(k.website);
  if (w && !FREE_MAIL.has(w)) return w;
  const e = domainOf(k.email);
  return e && !FREE_MAIL.has(e) ? e : "";
}

export function cacheValid(c: AccountCache | null, eventId: string, now: number): c is AccountCache {
  return !!c && c.eventId === eventId && Date.parse(c.validUntil) > now;
}

/** Refresh the cache: none yet, or older than 12 h (so a fresh copy is on the phone the evening before each day). */
export function shouldRefresh(c: AccountCache | null, eventId: string, now: number): boolean {
  return !cacheValid(c, eventId, now) || now - Date.parse(c.fetchedAt) > 12 * 3_600_000;
}

/** Offline search: exact organisation domain first, then the exact normalised company name. */
export function searchCache(
  c: AccountCache | null,
  k: { company?: string | null; email?: string | null; website?: string | null },
): Label | null {
  if (!c) return null;
  const d = orgDomain(k);
  const byDomain = d ? c.accounts.filter((a) => a.domain && a.domain.toLowerCase() === d) : [];
  if (byDomain.length === 1)
    return { accountName: byDomain[0]!.name, ownerName: byDomain[0]!.ownerName, from: "cache", possible: false };
  if (byDomain.length > 1) return null;
  const n = normCompany(k.company);
  const byName = n ? c.accounts.filter((a) => normCompany(a.name) === n) : [];
  // one account by name is a question (no owner); several are no label at all
  return byName.length === 1 ? { accountName: byName[0]!.name, ownerName: null, from: "cache", possible: true } : null;
}

/** the phone sets "customer" itself on an anchored match when nobody chose a type (the server stamps the same) */
export const shouldSetCustomerType = (l: Pick<Label, "possible"> | null, current: string | null | undefined) =>
  !!l && !l.possible && !current;

export const firstWord = (s: string | null | undefined) => (s ?? "").trim().split(/\s+/)[0] || null;

type Tr = (k: string, p?: Record<string, string | number>) => string;
/**
 * the one customer line of a conversation. The account is named; "knows (push)" / "e-mailed" say how the owner
 * was told; the owner reads "Your customer · Nadine is talking to them"; a name-only match is a question.
 */
export function accountLine(
  v: {
    accountName: string;
    ownerName: string | null;
    possible: boolean;
    alert: string | null | undefined;
    viewerIsOwner: boolean;
    capturer: string | null;
  },
  tr: Tr,
): string {
  if (v.possible) return tr("keyacc.line.possible", { account: v.accountName });
  if (v.viewerIsOwner)
    return tr("keyacc.line.yours", { account: v.accountName, name: firstWord(v.capturer) ?? tr("keyacc.colleague") });
  const owner = v.ownerName ?? tr("keyacc.owner.unknown");
  if (v.alert === "notified") return tr("keyacc.line.notified", { account: v.accountName, owner });
  if (v.alert === "emailed") return tr("keyacc.line.emailed", { account: v.accountName, owner });
  if (v.alert === "coming") return tr("keyacc.line.coming", { account: v.accountName, owner });
  if (v.alert === "not_reachable") return tr("keyacc.line.unreachable", { account: v.accountName, owner });
  // the Teams card waits on a paused channel: say so, never "knows"
  if (v.alert === "teams_paused") return tr("keyacc.line.teamsPaused", { account: v.accountName, owner });
  return v.ownerName
    ? tr("keyacc.line.customer", { account: v.accountName, owner: shortOwner(v.ownerName)! })
    : tr("keyacc.line.customer.noowner", { account: v.accountName });
}

/** "Customers offline: 224 · updated 14:40" */
export const cacheSummary = (c: AccountCache | null) =>
  c ? { count: c.accounts.length, fetchedAt: c.fetchedAt } : null;

/** "Jonas Weber" -> "J. Weber" (the label is small: XG-CL-1) */
export function shortOwner(name: string | null | undefined): string | null {
  const s = (name ?? "").trim();
  if (!s) return null;
  const parts = s.split(/\s+/);
  return parts.length > 1 ? `${parts[0]![0]!.toUpperCase()}. ${parts.slice(1).join(" ")}` : s;
}

export const cacheKey = (eventId: string) => `accounts.top:${eventId}`;
export function parseCache(raw: string | null): AccountCache | null {
  try {
    const v = JSON.parse(raw ?? "null") as AccountCache | null;
    return v && typeof v.eventId === "string" && Array.isArray(v.accounts) ? v : null;
  } catch {
    return null;
  }
}

/** the toast's quiet customer text in the colleague-label slot ("Customer · Anna" / "Possible customer: X?"). */
export function toastAccountText(l: Label | null | undefined, tr: Tr): string | null {
  if (!l) return null;
  if (l.possible) return tr("keyacc.toast.possible", { account: l.accountName });
  const owner = firstWord(l.ownerName);
  return owner ? tr("keyacc.toast.customer", { owner }) : tr("keyacc.toast.customer.noowner");
}
