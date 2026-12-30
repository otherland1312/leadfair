// @relation(US-261, scope=file)
// Teams Adaptive Cards for a Workflows flow. Pure: the delivery resolves the values from live rows
// (pointer only) and this module turns them into the request body the flow trigger "When a Teams webhook request is
// received" expects: {type: "message", attachments: [{contentType: "application/vnd.microsoft.card.adaptive",
// content: <AdaptiveCard 1.4>}]}.
// Pointer only: a card holds the company, a rating LEVEL label, colleagues' first names, the event, the booth,
// the help topic the colleague typed and a link into leadfair; never a visitor's name, e-mail, phone, notes, score or
// consent data (the input types have no field for them).
// Text escaping: every value is plain text inside a TextBlock, which Teams renders as a Markdown subset;
// Markdown syntax, `<at>` tags, Adaptive Card template / date functions ({{…}}, ${…}) and control characters are
// neutralised, values are cut to a fixed length. Links are built only from the console base URL and ids.
// Mentions: a key-account card @mentions the account owner through the msteams mention entity (`<at>Name</at>` +
// entities[].mentioned.id = the Teams address / UPN). Whether a Workflows-posted card renders it as a real mention
// is checked on the E3 test tenant; the name is in the text either way, and a channel can switch mentions off.

export type CardLang = "de" | "en";
export const MAX_CARD_BYTES = 28 * 1024;

export interface TopLeadCard {
  kind: "top_lead";
  company: string | null;
  rating: string | null;
  capturedBy: string | null;
  event: string;
  url: string | null;
}
export interface MergedTopLeadsCard {
  kind: "top_lead_merged";
  items: { company: string | null; rating: string | null; capturedBy: string | null; url: string | null }[];
  event: string | null;
  /** the real number when the list was cut to fit 28 KB */
  total?: number;
}
export interface HelpCard {
  kind: "help";
  booth: string | null;
  topic: string | null;
  requester: string | null;
  /** the requester's Teams address (colleague data): a "Chat with …" button */
  requesterTeams?: string | null;
  /** when the request was made (HH:MM, event time zone) and how long it stays open */
  at?: string | null;
  openMin?: number | null;
  event: string;
}
export interface HandoverCard {
  kind: "handover";
  company: string | null;
  from: string | null;
  to: string | null;
  event: string;
  url: string | null;
}
export interface KeyAccountCard {
  kind: "key_account";
  company: string | null;
  /** the account owner; teamsAddress null = no Teams address: the name as plain text */
  owner: { name: string; teamsAddress: string | null } | null;
  capturedBy: string | null;
  /** the capturer's Teams address (colleague data): a "Chat with …" button */
  capturedByTeams?: string | null;
  booth: string | null;
  event: string;
  url: string | null;
  mention: boolean;
}
export interface DigestCard {
  kind: "digest";
  event: string;
  day: string;
  conversations: number;
  byRating: { label: string; n: number }[] | null;
  help: number;
  handovers: number;
  keyAccounts: number;
  // @relation(US-356, scope=range_start)
  /** only when the workspace enabled per-person counts; first names */
  perPerson: { name: string; n: number }[] | null;
  // @relation(US-356, scope=range_end)
  url: string | null;
}
export interface TestCard {
  kind: "test";
  channel: string;
  cardTypes: string[];
  url: string | null;
  /** a sample @mention of the admin who sends the test card */
  mention?: { name: string; teamsAddress: string } | null;
}
export type CardInput =
  TopLeadCard | MergedTopLeadsCard | HelpCard | HandoverCard | KeyAccountCard | DigestCard | TestCard;

const T = {
  en: {
    open: "Open in leadfair",
    rating: "Rating",
    capturedBy: "Captured by",
    event: "Event",
    booth: "Booth",
    topLead: (c: string) => `Top lead: ${c}`,
    topLeadNext: (who: string | null) =>
      who
        ? `Open in leadfair for the contact and call today. ${who} spoke with them.`
        : "Open in leadfair for the contact and call today.",
    merged: (n: number) => `${n} more top leads`,
    mergedNext: "Call them today.",
    help: (b: string | null) => (b ? `Help needed at booth ${b}` : "Help needed at the booth"),
    helpBody: (who: string, topic: string | null) =>
      topic ? `${who} asks for help: ${topic}` : `${who} asks for help.`,
    helpNext: (b: string | null, who: string | null) =>
      `${b ? `Go to booth ${b}` : "Go to the booth"} or call ${who ?? "your colleague"}.`,
    helpAt: (at: string, min: number | null) => (min ? `${at} · open for ${min} min` : at),
    chatWith: (n: string) => `Chat with ${n}`,
    handover: (c: string) => `Hand-over: ${c}`,
    handoverBody: (f: string, t: string) => `From ${f} to ${t}.`,
    handoverNext: (t: string) => `${t} takes over the conversation.`,
    keyAccount: (c: string) => `Key account at the booth: ${c}`,
    keyAccountBody: (o: string, who: string | null, b: string | null) =>
      `${o}, your account is at ${b ? `booth ${b}` : "the booth"} now${who ? `, with ${who}` : ""}.`,
    keyAccountNoOwner: (who: string | null, b: string | null) =>
      `Your key account is at ${b ? `booth ${b}` : "the booth"} now${who ? `, with ${who}` : ""}.`,
    keyAccountNext: (who: string | null) => (who ? `Call ${who} or come to the booth.` : "Come to the booth."),
    digest: (e: string, d: string) => `Booth summary: ${e}, ${d}`,
    locale: "en-GB",
    conversations: "Conversations",
    helps: "Help requests",
    handovers: "Hand-overs",
    keyAccounts: "Key-account arrivals",
    perPerson: "Per person",
    digestNext: "Follow up the top leads tomorrow morning.",
    test: (c: string) => `leadfair is connected to this channel (${c})`,
    testBody: (types: string) => `Cards for: ${types}. This is a test card; nothing else to do.`,
    testMention: (m: string) => `${m}: is your name highlighted? Then key-account cards can @mention account owners.`,
    types: {
      top_lead: "top leads",
      help: "need help",
      handover: "hand-overs",
      key_account: "key-account arrivals",
      digest: "evening summary",
    } as Record<string, string>,
    colleague: "a colleague",
    unknownCompany: "(company not given)",
  },
  de: {
    open: "In leadfair öffnen",
    rating: "Bewertung",
    capturedBy: "Erfasst von",
    event: "Messe",
    booth: "Stand",
    topLead: (c: string) => `Top-Lead: ${c}`,
    topLeadNext: (who: string | null) =>
      who
        ? `Kontakt in leadfair öffnen und heute anrufen. ${who} hat das Gespräch geführt.`
        : "Kontakt in leadfair öffnen und heute anrufen.",
    merged: (n: number) => `${n} weitere Top-Leads`,
    mergedNext: "Heute anrufen.",
    help: (b: string | null) => (b ? `Hilfe am Stand ${b} gebraucht` : "Hilfe am Stand gebraucht"),
    helpBody: (who: string, topic: string | null) =>
      topic ? `${who} braucht Hilfe: ${topic}` : `${who} braucht Hilfe.`,
    helpNext: (b: string | null, who: string | null) =>
      `${b ? `Zum Stand ${b} kommen` : "Zum Stand kommen"} oder ${who ? `${who} anrufen` : "anrufen"}.`,
    helpAt: (at: string, min: number | null) => (min ? `${at} · ${min} Min. offen` : at),
    chatWith: (n: string) => `Chat mit ${n}`,
    handover: (c: string) => `Übergabe: ${c}`,
    handoverBody: (f: string, t: string) => `Von ${f} an ${t}.`,
    handoverNext: (t: string) => `${t} übernimmt das Gespräch.`,
    keyAccount: (c: string) => `Key Account am Stand: ${c}`,
    keyAccountBody: (o: string, who: string | null, b: string | null) =>
      `${o}, Ihr Kunde ist jetzt ${b ? `am Stand ${b}` : "am Stand"}${who ? `, bei ${who}` : ""}.`,
    keyAccountNoOwner: (who: string | null, b: string | null) =>
      `Ihr Kunde ist jetzt ${b ? `am Stand ${b}` : "am Stand"}${who ? `, bei ${who}` : ""}.`,
    keyAccountNext: (who: string | null) => (who ? `${who} anrufen oder zum Stand kommen.` : "Zum Stand kommen."),
    digest: (e: string, d: string) => `Standbilanz: ${e}, ${d}`,
    locale: "de-DE",
    conversations: "Gespräche",
    helps: "Hilferufe",
    handovers: "Übergaben",
    keyAccounts: "Key-Account-Besuche",
    perPerson: "Pro Person",
    digestNext: "Top-Leads morgen früh nachfassen.",
    test: (c: string) => `leadfair ist mit diesem Kanal verbunden (${c})`,
    testBody: (types: string) => `Karten für: ${types}. Dies ist eine Testkarte; nichts zu tun.`,
    testMention: (m: string) =>
      `${m}: Ist Ihr Name hervorgehoben? Dann können Key-Account-Karten die Account-Verantwortlichen @erwähnen.`,
    types: {
      top_lead: "Top-Leads",
      help: "Hilferufe",
      handover: "Übergaben",
      key_account: "Key-Account-Besuche",
      digest: "Tagesbilanz am Abend",
    } as Record<string, string>,
    colleague: "Kollege/Kollegin",
    unknownCompany: "(Firma nicht angegeben)",
  },
} as const;

/** One line of plain text, safe inside an Adaptive Card TextBlock (Teams Markdown subset). */
export function plain(v: string | null | undefined, max = 120): string {
  let s = String(v ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > max) s = `${s.slice(0, max - 1).trimEnd()}…`;
  return s
    .replace(/[<>]/g, (c) => (c === "<" ? "‹" : "›")) // no <at> mention tags or HTML
    .replace(/\{\{/g, "{ {") // Adaptive Card date / time functions
    .replace(/\$\{/g, "$ {") // template binding
    .replace(/([\\`*_[\]~])/g, "\\$1") // emphasis, links, code (parentheses are harmless without [ ])
    .replace(/^([-+>#])/, "\\$1") // list / quote / heading start
    .replace(/^(\d+)\./, "$1\\."); // ordered-list start
}

/**
 * Text a visitor typed (company) must not turn into a link: Teams auto-links URLs and bare host names in
 * TextBlocks and FactSets. "://" becomes ":⁄⁄" (fraction slash) and the dots of host-like tokens become "․" (one-dot
 * leader), which reads the same but is no host name any more.
 */
export function noLink(s: string): string {
  return s.replace(/:\/\//g, ":⁄⁄").replace(/\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}\b/gu, (h) => h.replace(/\./g, "․"));
}

// @relation(US-248-AC6, scope=range_start)
/** A Teams chat deep link to a colleague (format); only from a validated Teams address. */
export const teamsChatLink = (address: string) =>
  `https://teams.microsoft.com/l/chat/0/0?users=${encodeURIComponent(address)}`;
// @relation(US-248-AC6, scope=range_end)

/** "2026-12-01" -> "Tue 1 Dec" / "Di., 1. Dez." */
export function dayLabel(day: string, lang: CardLang): string {
  const d = new Date(`${day}T12:00:00Z`);
  if (!Number.isFinite(d.getTime())) return day;
  return new Intl.DateTimeFormat(T[lang].locale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })
    .format(d)
    .replace(/,(?= \d)/, lang === "en" ? "" : ",");
}

/** A name for a mention tag: no Markdown escaping inside <at>…</at>, but no angle brackets or controls. */
const mentionName = (v: string) => plain(v, 80).replace(/\\(.)/g, "$1").replace(/[‹›]/g, "");

const text = (s: string, o: Record<string, unknown> = {}) => ({ type: "TextBlock", text: s, wrap: true, ...o });
const facts = (rows: [string, string | null][]) => ({
  type: "FactSet",
  facts: rows.filter(([, v]) => v !== null && v !== "").map(([title, value]) => ({ title, value })),
});
const open = (lang: CardLang, url: string | null) =>
  url ? [{ type: "Action.OpenUrl", title: T[lang].open, url }] : [];

interface Built {
  body: object[];
  actions: object[];
  entities?: object[];
}

function build(c: CardInput, lang: CardLang): Built {
  const L = T[lang];
  const company = (v: string | null) => noLink(plain(v)) || L.unknownCompany;
  const chat = (name: string | null, address: string | null | undefined) =>
    name && address ? [{ type: "Action.OpenUrl", title: L.chatWith(name), url: teamsChatLink(address) }] : [];
  const first = (v: string | null) => plain(v, 60) || null;
  switch (c.kind) {
    case "top_lead":
      return {
        body: [
          text(L.topLead(company(c.company)), { size: "Large", weight: "Bolder" }),
          facts([
            [L.rating, plain(c.rating, 40) || null],
            [L.capturedBy, first(c.capturedBy)],
            [L.event, plain(c.event)],
          ]),
          text(L.topLeadNext(first(c.capturedBy)), { weight: "Bolder", color: "Accent" }),
        ],
        actions: open(lang, c.url),
      };
    case "top_lead_merged":
      return {
        body: [
          text(L.merged(c.total ?? c.items.length), { size: "Large", weight: "Bolder" }),
          ...(c.event ? [text(plain(c.event), { isSubtle: true, spacing: "None" })] : []),
          ...c.items.map((i) =>
            text(
              `- ${[company(i.company), plain(i.rating, 40), first(i.capturedBy)].filter(Boolean).join(" · ")}${i.url ? ` — [${L.open}](${i.url})` : ""}`,
              { spacing: "Small" },
            ),
          ),
          text(L.mergedNext, { weight: "Bolder", color: "Accent" }),
        ],
        actions: [],
      };
    case "help": {
      const booth = plain(c.booth, 40) || null;
      const who = first(c.requester);
      return {
        body: [
          text(L.help(booth), { size: "Large", weight: "Bolder", color: "Attention" }),
          ...(c.at ? [text(L.helpAt(plain(c.at, 5), c.openMin ?? null), { isSubtle: true, spacing: "None" })] : []),
          text(L.helpBody(who ?? L.colleague, plain(c.topic, 200) || null)),
          facts([[L.event, plain(c.event)]]),
          text(L.helpNext(booth, who), { weight: "Bolder", color: "Accent" }),
        ],
        actions: chat(who, c.requesterTeams),
      };
    }
    case "handover": {
      const to = first(c.to) ?? L.colleague;
      return {
        body: [
          text(L.handover(company(c.company)), { size: "Large", weight: "Bolder" }),
          text(L.handoverBody(first(c.from) ?? L.colleague, to)),
          facts([[L.event, plain(c.event)]]),
          text(L.handoverNext(to), { weight: "Bolder", color: "Accent" }),
        ],
        actions: open(lang, c.url),
      };
    }
    case "key_account": {
      const booth = plain(c.booth, 40) || null;
      const who = first(c.capturedBy);
      let line: string;
      const entities: object[] = [];
      if (c.owner && c.owner.teamsAddress && c.mention) {
        const n = mentionName(c.owner.name) || c.owner.teamsAddress;
        line = L.keyAccountBody(`<at>${n}</at>`, who, booth);
        entities.push({ type: "mention", text: `<at>${n}</at>`, mentioned: { id: c.owner.teamsAddress, name: n } });
      } else if (c.owner) line = L.keyAccountBody(plain(c.owner.name, 80), who, booth);
      else line = L.keyAccountNoOwner(who, booth);
      return {
        body: [
          text(L.keyAccount(company(c.company)), { size: "Large", weight: "Bolder" }),
          text(line),
          facts([[L.event, plain(c.event)]]),
          text(L.keyAccountNext(who), { weight: "Bolder", color: "Accent" }),
        ],
        actions: [...open(lang, c.url), ...chat(who, c.capturedByTeams)],
        ...(entities.length ? { entities } : {}),
      };
    }
    case "digest":
      return {
        body: [
          text(L.digest(plain(c.event), dayLabel(c.day, lang)), { size: "Large", weight: "Bolder" }),
          facts([
            [L.conversations, String(c.conversations)],
            ...(c.byRating ?? []).map((r) => [`· ${plain(r.label, 40)}`, String(r.n)] as [string, string]),
            [L.helps, String(c.help)],
            [L.handovers, String(c.handovers)],
            [L.keyAccounts, String(c.keyAccounts)],
          ]),
          ...(c.perPerson?.length
            ? [
                text(L.perPerson, { weight: "Bolder" }),
                facts(c.perPerson.map((p) => [plain(p.name, 60), String(p.n)] as [string, string])),
              ]
            : []),
          text(L.digestNext, { weight: "Bolder", color: "Accent" }),
        ],
        actions: open(lang, c.url),
      };
    case "test": {
      const n = c.mention ? mentionName(c.mention.name) || c.mention.teamsAddress : null;
      return {
        body: [
          text(L.test(plain(c.channel, 80)), { size: "Large", weight: "Bolder", color: "Good" }),
          text(L.testBody(c.cardTypes.map((x) => L.types[x] ?? x).join(", "))),
          ...(n ? [text(L.testMention(`<at>${n}</at>`))] : []),
        ],
        actions: open(lang, c.url),
        ...(n && c.mention
          ? {
              entities: [
                { type: "mention", text: `<at>${n}</at>`, mentioned: { id: c.mention.teamsAddress, name: n } },
              ],
            }
          : {}),
      };
    }
  }
}

/** The request body for the Workflows trigger. */
export function cardMessage(c: CardInput, lang: CardLang): object {
  const b = build(c, lang);
  const content = {
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    type: "AdaptiveCard",
    version: "1.4",
    body: b.body,
    ...(b.actions.length ? { actions: b.actions } : {}),
    msteams: { width: "Full", ...(b.entities ? { entities: b.entities } : {}) },
  };
  return {
    type: "message",
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content }],
  };
}

export class CardTooLarge extends Error {}

/**
 * Serialise a card; cards over 28 KB (Teams' message limit) are not sent. A merged top-lead card or a summary with
 * many people is cut item by item until it fits (the count in the title stays the real one).
 */
export function renderCard(c: CardInput, lang: CardLang, max = MAX_CARD_BYTES): { body: string; bytes: number } {
  let cur = c;
  for (;;) {
    const body = JSON.stringify(cardMessage(cur, lang));
    const bytes = Buffer.byteLength(body);
    if (bytes <= max) return { body, bytes };
    if (cur.kind === "top_lead_merged" && cur.items.length > 1) {
      // keep the title count: the last line says how many are left out
      cur = {
        ...cur,
        items: cur.items.slice(0, Math.max(1, Math.floor(cur.items.length * 0.75))),
        total: cur.total ?? cur.items.length,
      };
      continue;
    }
    if (cur.kind === "digest" && cur.perPerson && cur.perPerson.length > 0) {
      cur = {
        ...cur,
        perPerson: cur.perPerson.length > 1 ? cur.perPerson.slice(0, Math.floor(cur.perPerson.length * 0.75)) : null,
      };
      continue;
    }
    throw new CardTooLarge(`card ${c.kind} is ${bytes} bytes (max ${max})`);
  }
}

/** Link into the console (sign-in required); only ids go into the path. */
export function consoleLink(base: string | null | undefined, path: string): string | null {
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}${path}`;
}
