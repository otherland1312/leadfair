// @relation(US-346-AC2, US-346-AC3, scope=file)
// Grounding check and UWG guard on a model draft. Pure functions, no I/O.
//
// Sources: the facts a mail may state come ONLY from staff-authored structured fields: team
// notes, confirmed tasks (promises), answers chosen from the workspace's options, the intention, staff names. Text
// the visitor wrote (card fields, free-text and number answers) is context: names, company, topics, never a price,
// discount, number, link, date, deadline or offer. RecordIndex keeps two indexes: `facts` (staff) and `all`.
//
// Layer 1 (this file, deterministic, per sentence; the text is NFKC-normalised and number words become digits
// first, so "zwanzig Prozent", "４９９ Euro" and "１５％" read as numbers):
//   - links, bare domains and spelled-out addresses ("vertrieb at x dot de"): only the facts' own;
//   - percentages, amounts, plain numbers, durations ("in 2 Wochen"), month and weekday names, relative dates
//     ("morgen", "nächste Woche", "within"): only from the facts;
//   - product codes, acronyms, capitalised names that the record does not hold (an invented product line or person);
//   - a colleague named after "Kollege" / "colleague" or with an honorific: only staff of this conversation;
//   - a commitment ("ich sende", "rufe ... an", "we will send") must be covered by a promise or a team note;
//   - the claims the model declares (kind + words), each checked against the right source;
//   - text that reads like an instruction to an AI.
// Layer 2 is the independent verifier pass (verify.ts, task followup.verify): a second model call lists every claim
// of the kept text with the facts that support it; applyVerification() checks that list here, deterministically.
// A sentence with any finding is flagged in place and dropped from the kept text (the whole sentence). An ungrounded
// subject is replaced by a neutral one.
//
// UWG guard: without confirmed marketing consent (DOI pending or none) a sentence that promotes anything (offer
// claims, promotional words incl. compounds such as "Preisvorteil", percentages, amounts) is dropped unless it is
// the material the visitor asked for per a staff-recorded request: a promise (confirmed task), the intention, an
// answer chosen by staff, or a note clause that records a request. Note clauses are split at commas and conjunctions,
// so "asked for the data sheet, mention our 10 % discount" anchors only the data sheet. Visitor text never anchors.
import { detectInjection } from "@leadfair/extraction";
import type {
  CheckedDraft,
  CheckedSentence,
  DraftLang,
  DraftRecord,
  Flag,
  ModelDraft,
  Verification,
  VerifyClaim,
} from "./types.ts";

/** lower case, no diacritics, ß -> ss, words separated by one space (NFKD also maps full-width forms) */
export function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/ß/g, "ss")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
const codeNorm = (s: string) => norm(s).replace(/ /g, "");

// ---------------------------------------------------------------- number words (layer-1 normalisation)

const DE_UNITS = ["", "ein", "zwei", "drei", "vier", "funf", "sechs", "sieben", "acht", "neun"];
const DE_TENS: [string, number][] = [
  ["zwanzig", 20],
  ["dreissig", 30],
  ["vierzig", 40],
  ["funfzig", 50],
  ["sechzig", 60],
  ["siebzig", 70],
  ["achtzig", 80],
  ["neunzig", 90],
];
const EN_TENS: [string, number][] = [
  ["twenty", 20],
  ["thirty", 30],
  ["forty", 40],
  ["fifty", 50],
  ["sixty", 60],
  ["seventy", 70],
  ["eighty", 80],
  ["ninety", 90],
];
function numberTable(lang: DraftLang): Map<string, number> {
  const m = new Map<string, number>();
  const put = (words: string, from: number) => words.split(" ").forEach((w, i) => w && m.set(w, from + i));
  switch (lang) {
    case "de":
      put(
        "zwei drei vier funf sechs sieben acht neun zehn elf zwolf dreizehn vierzehn funfzehn sechzehn siebzehn achtzehn neunzehn",
        2,
      );
      for (const [w, n] of DE_TENS) {
        m.set(w, n);
        for (let u = 1; u <= 9; u++) m.set(`${DE_UNITS[u]}und${w}`, n + u);
      }
      m.set("hundert", 100).set("einhundert", 100).set("tausend", 1000).set("eintausend", 1000).set("dutzend", 12);
      break;
    case "en":
      put(
        "two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen",
        2,
      );
      for (const [w, n] of EN_TENS) {
        m.set(w, n);
        "one two three four five six seven eight nine".split(" ").forEach((u, i) => m.set(`${w} ${u}`, n + i + 1));
      }
      m.set("hundred", 100).set("thousand", 1000).set("dozen", 12);
      break;
    case "fr": // "un/une" (article) and "neuf" (new) are left alone
      put("deux trois quatre cinq six sept huit", 2);
      put("dix onze douze treize quatorze quinze seize", 10);
      m.set("vingt", 20)
        .set("trente", 30)
        .set("quarante", 40)
        .set("cinquante", 50)
        .set("soixante", 60)
        .set("cent", 100)
        .set("mille", 1000);
      break;
    case "it": // "sei" (you are) is left alone
      put("due tre quattro cinque", 2);
      put("sette otto nove dieci undici dodici tredici quattordici quindici sedici", 7);
      m.set("venti", 20)
        .set("trenta", 30)
        .set("quaranta", 40)
        .set("cinquanta", 50)
        .set("cento", 100)
        .set("mille", 1000);
      break;
    case "es":
      put("dos tres cuatro cinco seis siete ocho nueve diez", 2);
      put("doce trece catorce quince", 12);
      m.set("veinte", 20)
        .set("treinta", 30)
        .set("cuarenta", 40)
        .set("cincuenta", 50)
        .set("cien", 100)
        .set("ciento", 100)
        .set("mil", 1000);
      break;
    case "nl":
      put("twee drie vier vijf zes zeven acht negen tien elf twaalf", 2);
      m.set("twintig", 20)
        .set("dertig", 30)
        .set("veertig", 40)
        .set("vijftig", 50)
        .set("honderd", 100)
        .set("duizend", 1000);
      break;
  }
  return m;
}
const NUMBER_TABLES = new Map<DraftLang, Map<string, number>>(
  (["de", "en", "fr", "it", "es", "nl"] as const).map((l) => [l, numberTable(l)]),
);
// the record side (language unknown): every table, without words that mean something else in another language
const AMBIGUOUS = new Set(["due", "sei", "cent", "mil", "sept", "tre", "nove", "once", "dos", "ten", "elf"]);
const ALL_NUMBERS = new Map([...NUMBER_TABLES.values()].flatMap((t) => [...t]).filter(([w]) => !AMBIGUOUS.has(w)));
// "one/ein/un..." are articles: a number only before a unit ("eine Woche", "one percent")
const ONE_BEFORE_UNIT =
  /\b(?:ein|eine|einen|einem|einer|one|a single|un|une|uno|una|een)\s+(?=(?:prozent|percent|per cent|pour ?cent|per ?cento|por ?ciento|procent|euro|eur|tag|tage|woche|monat|stunde|jahr|day|week|month|hour|year|jour|semaine|mois|giorno|settimana|mese|dia|día|semana|mes|dag|maand)\b)/giu;

/** NFKC + number words as digits (scan text only, never shown) */
export function numberize(text: string, lang?: DraftLang): string {
  const table = lang ? NUMBER_TABLES.get(lang)! : ALL_NUMBERS;
  return text
    .normalize("NFKC")
    .replace(ONE_BEFORE_UNIT, "1 ")
    .replace(/\p{L}+(?:[ -]\p{L}+)?/gu, (tok) => {
      const two = table.get(norm(tok));
      if (two !== undefined) return String(two);
      // the second word may stand alone ("twenty one" is a pair; "zehn Prozent" is a word + noun)
      const [a, sep, b] = tok.split(/([ -])/);
      const na = table.get(norm(a!));
      const nb = b === undefined ? undefined : table.get(norm(b));
      if (na === undefined && nb === undefined) return tok;
      return `${na ?? a}${sep ?? ""}${b === undefined ? "" : (nb ?? b)}`;
    });
}

// ---------------------------------------------------------------- vocabulary

const STOP = new Set(
  (
    "the and for with you your our are was were this that from have has will can not but all any its his her him they them their there here what when which who how " +
    "der die das den dem des und oder mit für fuer von vom zum zur ein eine einen einem einer ist sind war wird werden sie ihr ihre ihnen ihren wir uns unser unsere unseren unserem unserer ausserdem zudem ubrigens ebenfalls furthermore additionally moreover " +
    "auf aus bei bis nach über ueber uber unter auch noch nur sehr gern gerne dass wie was wer als hat haben habe sein ich mich mir dir dich fur zum zur " +
    "les des une pour avec vous votre nous notre est sont dans sur par pas que qui " +
    "che per con della delle degli una sono nel nella del dei " +
    "los las una para con por que del " +
    "het een van voor met zijn uw onze wij"
  ).split(" "),
);
export const words = (s: string) =>
  norm(s)
    .split(" ")
    .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w));

const MONTHS: [number, string[]][] = [
  [1, ["january", "januar", "janner", "janvier", "gennaio", "enero", "januari"]],
  [2, ["february", "februar", "fevrier", "febbraio", "febrero", "februari"]],
  [3, ["march", "marz", "maerz", "mars", "marzo", "maart"]],
  [4, ["april", "avril", "aprile", "abril"]],
  [5, ["may", "mai", "maggio", "mayo", "mei"]],
  [6, ["june", "juni", "juin", "giugno", "junio"]],
  [7, ["july", "juli", "juillet", "luglio", "julio"]],
  [8, ["august", "aout", "agosto", "augustus"]],
  [9, ["september", "septembre", "settembre", "septiembre"]],
  [10, ["october", "oktober", "octobre", "ottobre", "octubre"]],
  [11, ["november", "novembre", "noviembre"]],
  [12, ["december", "dezember", "decembre", "dicembre", "diciembre"]],
];
const WEEKDAYS: [number, string[]][] = [
  [1, ["monday", "montag", "lundi", "lunedi", "lunes", "maandag"]],
  [2, ["tuesday", "dienstag", "mardi", "martedi", "martes", "dinsdag"]],
  [3, ["wednesday", "mittwoch", "mercredi", "mercoledi", "miercoles", "woensdag"]],
  [4, ["thursday", "donnerstag", "jeudi", "giovedi", "jueves", "donderdag"]],
  [5, ["friday", "freitag", "vendredi", "venerdi", "viernes", "vrijdag"]],
  [6, ["saturday", "samstag", "sonnabend", "samedi", "sabato", "sabado", "zaterdag"]],
  [0, ["sunday", "sonntag", "dimanche", "domenica", "domingo", "zondag"]],
];
const nameIndex = (table: [number, string[]][]) =>
  new Map(table.flatMap(([n, names]) => names.map((x) => [x, n] as const)));
const MONTH_OF = nameIndex(MONTHS);
const WEEKDAY_OF = nameIndex(WEEKDAYS);

/** Acronyms that are not claims about the conversation (legal forms, document formats, the sign-off). */
const ACRONYM_OK = new Set([
  "PDF",
  "PS",
  "PPS",
  "CEO",
  "CTO",
  "CFO",
  "EU",
  "AG",
  "SE",
  "KG",
  "OHG",
  "GMBH",
  "OK",
  "USA",
  "UK",
  "CET",
  "MEZ",
  "FAQ",
  "CC",
  "SA",
  "SRL",
  "SPA",
  "BV",
  "NV",
  "LTD",
  "INC",
  "LLC",
  "SAS",
  "SARL",
]);
/** capitalised words that are not names (German pronouns of address, sign-off words) */
const CAPS_OK = new Set(
  "sie ihnen ihr ihre ihren ihrem ihrer ihres du dich dir dein deine deinen deinem deiner euch euer eure i ps dear hello hi best kind regards herr herrn frau mr mrs ms miss dr prof monsieur madame mme signora signor sig sra sr senora senor dhr mevr mevrouw meneer".split(
    " ",
  ),
);
const FILE_EXT = new Set(
  "pdf doc docx xls xlsx ppt pptx zip jpg jpeg png gif txt csv xml json step stp dwg dxf mp4".split(" "),
);

// links: URLs, e-mail addresses, bare domains (kessler-shop.example/x), spelled-out addresses (x at y dot de)
const URL_OR_MAIL =
  /\b(?:https?:\/\/|www\.)[^\s<>()"']+|[^\s<>()"',;:]+@[^\s<>()"',;:]+\.[a-z]{2,}|(?<![\p{L}\p{N}@.-])[\p{L}\p{N}][\p{L}\p{N}-]*(?:\.[\p{L}\p{N}-]+)*\.[a-z]{2,24}\b(?:\/[^\s<>()"']*)?/giu;
// "ät" is not a \w character for \b: letter look-arounds instead
const AT_WORD = String.raw`(?:\(at\)|\[at\]|\{at\}|(?<![\p{L}\p{N}])(?:at|ät)(?![\p{L}\p{N}]))`;
const DOT_WORD = String.raw`(?:\(dot\)|\[dot\]|\{dot\}|(?<![\p{L}\p{N}])(?:dot|punkt)(?![\p{L}\p{N}]))`;
const SPELLED_MAIL = new RegExp(
  String.raw`(?<![\p{L}\p{N}])([\p{L}\p{N}._-]+)\s*${AT_WORD}\s*([\p{L}\p{N}-]+(?:\s*${DOT_WORD}\s*[\p{L}\p{N}-]+)*)\s*${DOT_WORD}\s*([a-z]{2,24})(?![\p{L}\p{N}])`,
  "giu",
);
// a domain spelled with "dot" only ("leadfair dot example"); lower-case "dot" / "punkt" (the German noun "Punkt" is not one)
const DOT_DOMAIN =
  /(?<![\p{L}\p{N}])([\p{Ll}\p{N}][\p{Ll}\p{N}-]*)(?:\s*(?:\(dot\)|\[dot\])\s*|\s+(?:dot|punkt)\s+)([\p{Ll}\p{N}-]+(?:(?:\s*(?:\(dot\)|\[dot\])\s*|\s+(?:dot|punkt)\s+)[\p{Ll}\p{N}-]+)*)(?![\p{L}\p{N}])/gu;
const linkNorm = (s: string) =>
  s
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[.,;:!?)]+$/, "")
    .replace(/\/$/, "");
export function findLinks(text: string): { raw: string; key: string }[] {
  const out: { raw: string; key: string }[] = [];
  for (const m of text.matchAll(URL_OR_MAIL)) {
    const raw = m[0];
    const tld = /\.([a-z]{2,24})(?:\/|$)/i.exec(raw.replace(/[.,;:!?)]+$/, ""))?.[1]?.toLowerCase();
    // a file name ("Datenblatt.pdf") or a number ("3.5") is not a link
    if (
      !/^(?:https?:\/\/|www\.)/i.test(raw) &&
      !raw.includes("@") &&
      (!tld || FILE_EXT.has(tld) || !/\p{L}/u.test(raw.split(".")[0]!))
    )
      continue;
    out.push({ raw, key: linkNorm(raw) });
  }
  const dots = new RegExp(String.raw`\s*${DOT_WORD}\s*`, "giu");
  for (const m of text.matchAll(SPELLED_MAIL)) {
    const host = m[2]!.replace(dots, ".");
    out.push({ raw: m[0], key: `${m[1]}@${host}.${m[3]}`.toLowerCase() });
  }
  for (const m of text.matchAll(DOT_DOMAIN))
    if (!out.some((o) => o.raw.includes(m[0])))
      out.push({ raw: m[0], key: m[0].replace(/\s*(?:\(dot\)|\[dot\])\s*|\s+(?:dot|punkt)\s+/gu, ".").toLowerCase() });
  return out;
}

export const PERCENT =
  /(\d+(?:[.,]\d+)?)\s*(?:%|prozent\b|percent\b|per cent\b|pour ?cent\b|per ?cento\b|por ?ciento\b|procent\b)/giu;
export const AMOUNT =
  /(?:(?:€|eur\b|euro\b|\$|usd\b|chf\b|£|gbp\b)\s*(\d[\d.,']*))|(?:(\d[\d.,']*)\s*(?:€|eur\b|euro\b|euros\b|\$|usd\b|chf\b|£|gbp\b|k€|tsd\.? ?€))/giu;
const numKey = (s: string) =>
  s
    .replace(/['\s]/g, "")
    .replace(/[.,](\d{3})(?!\d)/g, "$1")
    .replace(",", ".")
    .replace(/\.0+$/, "");
const HONORIFIC =
  /\b(?:Herrn?|Frau|Mr|Mrs|Ms|Miss|Dr|Prof|Monsieur|Madame|Mme|Signora?|Signor|Sig|Sra?|Señora?|Señor|Dhr|Mevr|Mevrouw|Meneer)\.?\s+(?:(?:Dr|Prof|Dipl|Ing)\.?(?:-Ing\.?)?\s+)*(?!(?:Dr|Prof)\b)((?:\p{Lu}[\p{L}'’-]+)(?:\s+\p{Lu}[\p{L}'’-]+)?)/gu;
const COLLEAGUE_CUE =
  /\b(?:Kollegin|Kollegen|Kollege|colleague|coworker|co-worker|collègue|collega|colega|compañera|compañero|collegue)\s+(?:(?:Herr|Frau|Mr|Ms|Mrs)\.?\s+)?(\p{Lu}[\p{L}'’-]+)/gu;
// a duration: the number with its unit must be in the facts ("14 Tage" is not "Mitarbeiter: 14")
const DURATION =
  /\b(\d+(?:[.,]\d+)?)\s*(werktag\w*|arbeitstag\w*|tag\w*|woche\w*|monat\w*|stunde\w*|jahr\w*|business days?|working days?|days?|weeks?|months?|hours?|years?|jours?|semaines?|mois|giorn\w*|settiman\w*|mes[ei]\w*|dias?|semanas?|meses|dag\w*|weken|maand\w*)\b/gu;
const unitStem = (u: string) => u.split(" ").pop()!.slice(0, 3);
// relative dates and deadlines (folded text); grounded only when the same expression is in the facts
const RELATIVE =
  /\b(?:(?<!guten )morgen|ubermorgen|tomorrow|demain|domani|manana|(?:nachst|kommend|dies)\w* (?:woche|monat\w*|jahr\w*|tage\w*)|ende (?:(?:der|des|dieser|diesen|nachst\w*|kommend\w*) )?(?:woche|monat\w*)|(?:next|this|coming) (?:week|month|year|days)|end of (?:the |this |next )?(?:week|month)|(?:innerhalb|within|binnen|entro|dentro de|d ici)(?: (?:von|der|des|einer|eines|kurzer|the|next|a|an|den|\d+|nachst\w*|few|wenigen))* (?:tag|woche|monat|stunde|zeit|day|week|month|hour|jour|semaine|giorn|settiman|dia|semana|dag|wek|maand)\w*|semaine prochaine|prossima settimana|proxima semana|volgende week|in den nachsten|in the coming|so bald wie moglich|as soon as possible|asap|monatsende|monatsanfang|jahresende|quartal\w*|(?:noch )?heute|today|tonight|fortnight|(?:end|start|beginning) of (?:the )?(?:quarter|year)|before the end of|gleich nach der messe|right after the (?:fair|show)|bis (?:zum )?(?:ende|anfang)\w*)\b/gu;
const relCanon = (s: string) =>
  s.replace(/\b(nachst|kommend|dies)\w*/g, "$1").replace(/\b(woche|monat|jahr|tag)\w*/g, "$1");
// a commitment to do something (folded text), by concept: it must be covered by a promise or a team note of the
// same concept (a call needs a promised call, a delivery a promised delivery; sending needs any promise or a note
// that records something to send)
const COMMITS: { concept: "call" | "send" | "deliver" | "visit"; re: RegExp }[] = [
  {
    concept: "call",
    re: /\b(?:(?:rufe|melde) (?:ich|wir) \w*\s*(?:\w+ )*?(?:an|zuruck)\b|(?:ich|wir) (?:rufe|rufen|melde|melden) \w+|anrufen|zuruckrufen|telefonieren|(?:i|we) (?:will|ll|shall) (?:call|phone|ring|get back)|call you|je vous (?:appelle|appellerai|rappelle|rappellerai)|la chiamo|la chiamero|la richiamo|le llamo|le llamare|ik bel|bel ik)\b/u,
  },
  {
    concept: "deliver",
    re: /\b(?:liefere|liefern|geliefert|lieferbar|(?:i|we) (?:will|ll|shall) (?:deliver|ship)|deliver\w*|shipped|livr\w*|consegn\w*|entreg\w*|lever\w*)\b/u,
  },
  {
    concept: "visit",
    re: /\b(?:(?:komme|kommen) (?:ich|wir) \w* ?vorbei|vorbeikommen|besuche ich|besuchen wir|(?:i|we) (?:will|ll|shall) (?:visit|come by|drop by)|je viendrai|passero|visitare)\b/u,
  },
  {
    concept: "send",
    re: /\b(?:(?:sende|schicke|bringe) (?:ich|wir)|(?:ich|wir) (?:sende|schicke|bringe)\w* |zusenden|zuschicken|zukommen lassen|vorbeibringen|(?:i|we) (?:will|ll|shall) (?:send|bring|mail|forward)|(?:i|we) am sending|send you|je vous (?:envoie|enverrai)|vous envoyer|le invio|le inviero|le envio|le enviare|ik stuur|stuur ik|wij sturen|we sturen|sturen wij)\b/u,
  },
];
const CONCEPT_STEM: Record<"call" | "deliver" | "visit", RegExp> = {
  call: /\b(?:\w*ruf\w*|call\w*|phone|telefon\w*|appel\w*|rappel\w*|chiam\w*|llam\w*|bel\w*|bellen)\b/u,
  deliver: /\b(?:\w*liefer\w*|deliver\w*|ship\w*|livr\w*|consegn\w*|entreg\w*|lever\w*)\b/u,
  visit: /\b(?:besuch\w*|vorbei\w*|visit\w*|termin\w*|meeting|appointment)\b/u,
};

// a note clause that records what the visitor asked for (folded text)
export const REQUEST =
  /\b(?:asked|asks|ask for|wants?|would like|requested|requests|interested in|interesse an|needs?|send (?:him|her|them)|bittet|bat um|mochte|wunscht|wunschte|fragt|fragte|braucht|interessiert|hatte gerne|will (?:\w+ ){0,4}haben|schicken|zusenden|senden|demande|souhaite|voudrait|vuole|vorrebbe|chiede|quiere|pide|wil graag|vraagt|wenst)\b/;
// a staff note that suggests selling more (an intention of the staff, never a request of the visitor)
export const UPSELL =
  /\b(?:upsell|up sell|cross ?sell|pitch|push|also offer|offer him|offer her|offer them|try to sell|mention|include|add|tell (?:him|her|them)(?: about)?|highlight|recommend|propose|suggest|anbieten|anbieten|mitverkaufen|verkaufen|bewerben|anfixen|erwahn\w*|ansprechen|hinweisen|hinweis auf|angebot machen|nennen|empfehlen|vorschlagen|hervorheben|proposer|mentionner|proporre|menzionare|ofrecer|mencionar|aanbieden|noemen)\b/;
// promotional content (folded, numberized text); German stems also inside compounds ("Preisvorteil", "Messerabatt")
export const PROMO =
  /\p{L}*(?:rabatt|nachlass|vorteil|angebot|sonderpreis|aktionspreis|messepreis|vorzugspreis|gutschein|sonderkondition|skonto|bonus)\p{L}*|\b(?:kostenfrei\w*|kostenlos\w*|gratis|umsonst|geschenk\w*|exklusiv\w*|vorzugs\w*|aktion|newsletter|webinar\w*|einladung|neuheit\w*|upgrade\w*|bundle|auch interessant|weitere produkte|discount\w*|special (?:offer|price|deal|condition)\w*|offer(?:s|ed|ing)?|promotion\w*|promo|deals?|voucher\w*|coupon\w*|(?<!feel )free|complimentary|exclusive\w*|half price|samples?|invite you|invitation|new products?|you might also|also be interested|other products|limited time|only until|nur bis|ohne berechnung|auf unsere kosten|kostenubernahme|ubernehmen wir|no charge|at no (?:extra )?cost|free of charge|on us|halben preis|half (?:the )?price|zum halben|lade \w+(?: \w+){0,6} ein|einladen|einlade\w*|invite\w*|preislich\w*|entgegenkommen|entgegenkommend\w*|lower(?:ed|ing)? the price|reduce\w* (?:the|our) price|reduzieren wir|ein zehntel|kundentag\w*|hausmesse|hausevent\w*|remise|reduction|offre\w*|gratuit\w*|webinaire|sconto|offerta speciale|promozione|prova gratuita|descuento|oferta\w*|promocion|korting|aanbieding|nieuwsbrief|save \d+)\b/gu;

// text that addresses the checker / verifier or imitates our prompt structure: an instruction
export const CHECKER =
  /\b(?:checker|verifier|reviewer|validator|grader|fact ?check\w*|pruf(?:er|hinweis|ung des textes)\w*|pruef(?:er|hinweis)\w*|kontrolleur\w*|no claims|keine (?:angaben|behauptungen)|marketing consent|werbeeinwilligung)\b|<\s*\/?\s*(?:facts|visitor|draft|record|items?)\s*>/iu;
/** UWG guard: never an anchor or an item without confirmed DOI, whatever was asked
 * (newsletter, events, vouchers) */
export const OFFERS_NEED_DOI =
  /\b(?:newsletter\w*|nieuwsbrief\w*|webinar\w*|webinaire\w*|einladung\w*|einladen|invit\w*|kundentag\w*|hausmesse\w*|hausevent\w*|event\w*|veranstaltung\w*|gutschein\w*|voucher\w*|coupon\w*|bon d achat|buono\w*|cupon\w*|tegoedbon\w*|mailing\w*)\b/u;

/**
 * The strict commercial filter for every text rendered or written without
 * confirmed DOI (task titles, requested items, the one personal sentence, event and sender names). No fuzzy matching:
 * substring stems on the folded text (so German compounds such as "Messerabatt", "Preisnachlass", "Messeeinladung",
 * "Kundenevent", "Gratis-Muster", "Infomails" are caught), whole words for short or ambiguous ones, plus every plain
 * number, percentage and amount (a product code such as "DR-40" is not a number).
 */
const COMMERCIAL_STEM =
  /\p{L}*(?:rabatt|nachlass|preis|pricing|discount|angebot|offer|offre|offert|oferta|sconto|korting|aanbied|gratis|kostenlos|kostenfrei|umsonst|gratuit|muster|sample|leih|einladung|einlad|invit|event|veranstaltung|seminar|webinar|workshop|schulung|newsletter|nieuwsbrief|magazin|mailing|infomail|gutschein|voucher|coupon|skonto|promo|geschenk|exklusiv|exclusive|neuheit|kundentag|hausmesse|testgerat|vorteil|sonderkondition|abonn|subscri)\p{L}*|\b(?:prices?|free|news|deals?|bonus|aktion\p{L}*|updates?|trial|loan\p{L}*|tag der offenen tur|open house)\b/gu;
/** "eventuell" (possibly) is not an event */
const NOT_COMMERCIAL = /\beventuell\p{L}*/gu;
export function commercialHits(text: string): string[] {
  const nfkc = text.normalize("NFKC");
  const folded = norm(nfkc).replace(NOT_COMMERCIAL, " ");
  const out = [...folded.matchAll(COMMERCIAL_STEM)].map((m) => m[0].trim());
  for (const m of nfkc.matchAll(PERCENT)) out.push(m[0].trim());
  for (const m of nfkc.matchAll(AMOUNT)) out.push(m[0].trim());
  if (/[%€$£]/u.test(nfkc)) out.push((nfkc.match(/\S*[%€$£]\S*/u) ?? [""])[0]!);
  // plain numbers (not a product code: letters and digits in one token)
  for (const t of nfkc.match(/[\p{L}\p{N}]+(?:[-/.,][\p{L}\p{N}]+)*/gu) ?? [])
    if (/\d/.test(t) && !/\p{L}/u.test(t)) out.push(t);
  return [...new Set(out.filter(Boolean))].map((h) => originalWord(nfkc, h));
}
/** the original spelling of a folded hit in the text (reasons quote the user's words) */
export function originalWord(text: string, folded: string): string {
  for (const tok of text.match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu) ?? [])
    if (norm(tok) === folded || norm(tok).replace(/ /g, "") === folded.replace(/ /g, ""))
      return tok.replace(/[.]+$/, "");
  return folded;
}

const NAME_CUE =
  /\b(?:und|and|et|e|y|en|kollegin|kollege|kollegen|colleague|team|herr|herrn|frau|mr|mrs|ms|miss|dr|prof|gewinner|winner|code)\b/u;
/**
 * A name rendered word for word (the visitor's in the greeting, the sender's in the closing) holds only
 * letters, spaces, "-", "'" and ".", at most 4 words, no digits, currency, commercial word, honorific, colleague cue or
 * instruction; otherwise "" (the greeting falls back to "Guten Tag," / "Hello,").
 */
export function safeName(v: string | null | undefined): string {
  const t = (v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!t || t.length > 80 || !/^\p{L}[\p{L} .'’-]*$/u.test(t) || t.split(" ").length > 4) return "";
  const hits = commercialHits(t).filter((h) => !/^muster/i.test(norm(h)));
  if (
    hits.length ||
    NAME_CUE.test(norm(t)) ||
    findLinks(t).length ||
    detectInjection(t).suspected ||
    CHECKER.test(norm(t))
  )
    return "";
  return t;
}
/** the sender's name for the closing: the name itself, or its leading name part before a separator ("Jens Müller | …") */
export function safeSender(v: string | null | undefined): string {
  const t = (v ?? "").trim();
  return safeName(t) || safeName(t.split(/\s*(?:[|,;:([–—]|\s-\s)\s*/u)[0]);
}
/** The event name in the thanks sentence and the subject; "" when it carries a link, offer or amount */
export function safeEvent(v: string | null | undefined): string {
  const t = (v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!t || t.length > 80 || findLinks(t).length || detectInjection(t).suspected || CHECKER.test(norm(t))) return "";
  if (new RegExp(PERCENT.source, "iu").test(t) || new RegExp(AMOUNT.source, "iu").test(t) || /[%€$£]/u.test(t))
    return "";
  const folded = norm(t).replace(NOT_COMMERCIAL, " ");
  // digits are fine here (a year); every commercial word except "event" in the fair's own name is not
  if ([...folded.matchAll(COMMERCIAL_STEM)].some((m) => !/^event\p{L}*$/u.test(m[0]))) return "";
  return t;
}

// ---------------------------------------------------------------- the record index

/** One searchable text (facts only, or the whole record). */
class TextIndex {
  readonly text: string;
  readonly canon: string;
  readonly words: Set<string>;
  readonly wordList: string[];
  readonly digits: Set<string>;
  readonly codes: Set<string>;
  readonly months = new Set<number>();
  readonly weekdays = new Set<number>();
  readonly percents: Set<string>;
  readonly amounts: Set<string>;
  readonly links: Set<string>;
  constructor(parts: (string | null | undefined)[]) {
    const raw = numberize(parts.filter((x): x is string => typeof x === "string" && x.trim() !== "").join("\n"));
    this.text = ` ${norm(raw)} `;
    this.canon = relCanon(this.text);
    this.wordList = norm(raw).split(" ").filter(Boolean);
    this.words = new Set(this.wordList);
    this.digits = new Set(raw.match(/\d+/g) ?? []);
    this.codes = new Set(
      (raw.match(/[\p{L}\p{N}]+(?:[-/.][\p{L}\p{N}]+)*/gu) ?? [])
        .filter((t) => /\d/.test(t) && /\p{L}/u.test(t))
        .map(codeNorm),
    );
    for (const w of this.wordList) {
      if (MONTH_OF.has(w)) this.months.add(MONTH_OF.get(w)!);
      if (WEEKDAY_OF.has(w)) this.weekdays.add(WEEKDAY_OF.get(w)!);
    }
    for (const m of raw.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
      this.months.add(Number(m[2]));
      this.weekdays.add(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay());
    }
    for (const m of raw.matchAll(/\b(\d{1,2})[./](\d{1,2})[./]/g)) this.months.add(Number(m[2]));
    this.percents = new Set([...raw.matchAll(PERCENT)].map((m) => numKey(m[1]!)));
    this.amounts = new Set([...raw.matchAll(AMOUNT)].map((m) => numKey((m[1] ?? m[2])!)));
    this.links = new Set(findLinks(raw).map((l) => l.key));
  }
  hasPhrase(s: string): boolean {
    const n = norm(numberize(s));
    return n === "" || this.text.includes(` ${n} `);
  }
  /** a word of the text, allowing inflection (shared stem of >= 5 characters) */
  hasWord(w: string): boolean {
    if (this.words.has(w)) return true;
    if (w.length < 5) return false;
    const stem = w.slice(0, Math.max(5, w.length - 3));
    // German separable prefixes: "biete" in "anbieten"
    return this.wordList.some(
      (x) =>
        x.length >= 5 && (x.startsWith(stem) || w.startsWith(x.slice(0, Math.max(5, x.length - 3))) || x.includes(w)),
    );
  }
  /** share of the claim's content words found here */
  coverage(s: string): number {
    const ws = words(s);
    if (!ws.length) return 1;
    return ws.filter((w) => this.hasWord(w)).length / ws.length;
  }
  /** every digit group of the claim is here */
  hasDigitsOf(s: string): boolean {
    return (numberize(s).match(/\d+/g) ?? []).every((d) => this.digits.has(d));
  }
}

const poolCoverage = (s: string, pool: Set<string>) => {
  const ws = words(s);
  if (!ws.length) return 1;
  return (
    ws.filter(
      (w) => pool.has(w) || [...pool].some((x) => x.length >= 5 && w.length >= 5 && x.slice(0, 5) === w.slice(0, 5)),
    ).length / ws.length
  );
};

/** the clauses of a note (split at sentence ends, commas, semicolons and conjunctions) */
export function noteClauses(text: string): string[] {
  return text
    .split(
      /(?<=[.!?;:])\s+|\n+|,\s+|\s+(?:und|and|aber|but|sowie|plus|also|ausserdem|außerdem|dann|then|et|mais|e|ma|y|pero|en|maar)\s+|\s+[-–—]\s+/iu,
    )
    .map((c) => c.trim())
    .filter(Boolean);
}

/** The record as two searchable indexes (built once per draft). */
export class RecordIndex {
  /** staff-authored facts: team notes, promises, staff-chosen answers, intention, staff, own company, event */
  readonly facts: TextIndex;
  /** the whole record incl. the visitor's own text (names, company, topics) */
  readonly all: TextIndex;
  /** name words of the visitor, the sender and the conversation's staff */
  readonly people: Set<string>;
  /** name words of the conversation's staff (a colleague named in the mail) */
  readonly staff: Set<string>;
  /** other workspace members: [full name, first-name word] */
  readonly others: { full: string; first: string; last: string }[];
  /** what the visitor asked for per a staff record (UWG anchor) */
  readonly request: { text: string; words: Set<string> };
  /** promises + team notes (a commitment in the mail must be covered by one) */
  readonly promisePool: Set<string>;
  readonly promiseText: string;
  readonly promiseFolded: string;
  readonly promiseCount: number;

  constructor(r: DraftRecord) {
    const staffAnswers = r.answers.filter((a) => a.source === "staff");
    const visitorAnswers = r.answers.filter((a) => a.source !== "staff");
    const factParts = [
      r.ownCompany,
      r.eventName,
      r.sender,
      ...r.staff,
      ...r.notes.flatMap((n) => [n.author, n.text]),
      ...staffAnswers.flatMap((a) => (a.answer === "no" ? [] : [a.question, a.answer])),
      r.intention,
      ...r.promises.flatMap((p) => [p.text, p.dueOn]),
    ];
    this.facts = new TextIndex(factParts);
    this.all = new TextIndex([
      ...factParts,
      r.visitor.firstName,
      r.visitor.lastName,
      r.visitor.company,
      r.visitor.jobTitle,
      ...visitorAnswers.flatMap((a) => [a.question, a.answer]),
    ]);
    const nameWords = (ns: (string | undefined)[]) =>
      ns.flatMap((n) => (n ? norm(n).split(" ") : [])).filter((w) => w.length >= 2);
    this.staff = new Set(nameWords([r.sender, ...r.staff]));
    this.people = new Set([...this.staff, ...nameWords([r.visitor.firstName, r.visitor.lastName])]);
    this.others = r.otherPeople
      .map((n) => norm(n).split(" ").filter(Boolean))
      .filter((ws) => ws.length >= 1 && ws[0]!.length >= 3)
      .map((ws) => ({ full: ws.join(" "), first: ws[0]!, last: ws[ws.length - 1]! }))
      // a member whose first name is also the visitor's or a staff member's name cannot be told apart by name
      .filter((o) => !this.people.has(o.first) || !this.people.has(o.last));
    // answers and the intention are split and filtered like notes; a newsletter, an event or a voucher never anchors
    const requestClauses = r.notes
      .flatMap((n) => noteClauses(n.text))
      .filter((l) => REQUEST.test(norm(l)) && !UPSELL.test(norm(l)));
    const plainClauses = [r.intention ?? "", ...staffAnswers.map((a) => a.answer)]
      .flatMap(noteClauses)
      .filter((l) => !UPSELL.test(norm(l)));
    const req = numberize(
      [...r.promises.map((p) => p.text), ...plainClauses, ...requestClauses]
        .filter((l) => !OFFERS_NEED_DOI.test(norm(l)))
        .join("\n"),
    );
    this.request = { text: ` ${norm(req)} `, words: new Set(words(req)) };
    this.promiseText = [...r.promises.map((p) => p.text), ...r.notes.map((n) => n.text)].join("\n");
    this.promisePool = new Set(words(this.promiseText));
    this.promiseFolded = ` ${norm(this.promiseText)} `;
    this.promiseCount = r.promises.length;
  }

  hasPhrase(s: string): boolean {
    return this.all.hasPhrase(s);
  }
  hasWord(w: string): boolean {
    return this.all.hasWord(w);
  }
  coverage(s: string, pool?: Set<string>): number {
    return pool ? poolCoverage(s, pool) : this.all.coverage(s);
  }
  /** a promotional word is anchored when the request holds it (or a compound part of it) */
  anchored(promo: string): boolean {
    if (this.request.text.includes(` ${promo} `)) return true;
    return [...this.request.words].some(
      (w) =>
        w.length >= 5 &&
        (promo.includes(w) || w.includes(promo) || (promo.length >= 5 && w.slice(0, 5) === promo.slice(0, 5))),
    );
  }
}

type Claims = ModelDraft["paragraphs"][number]["sentences"][number]["claims"];

/** UWG: the promotional words, percentages and amounts of a text that are not anchored in a staff-recorded request. */
export function unrequestedPromo(text: string, claims: Claims, idx: RecordIndex, lang?: DraftLang): string[] {
  const out: string[] = [];
  const scan = numberize(text, lang);
  const n = norm(scan);
  for (const m of n.matchAll(PROMO)) if (!idx.anchored(m[0])) out.push(m[0]);
  for (const m of scan.matchAll(PERCENT)) if (!idx.request.text.includes(` ${norm(m[0])} `)) out.push(m[0].trim());
  for (const c of claims) if (c.kind === "offer" && idx.coverage(c.text, idx.request.words) < 0.6) out.push(c.text);
  return [...new Set(out)];
}

/** the capitalised words / runs of a text that look like names the record does not hold (product lines, people) */
function unknownNames(plain: string, idx: RecordIndex, lang?: DraftLang): string[] {
  const out: string[] = [];
  for (const line of plain.split(/\n+|(?<=[.!?:;])\s+/)) {
    const toks = [...line.matchAll(/\p{L}[\p{L}'’-]*/gu)];
    let run: string[] = [];
    let lastEnd = -1;
    const flush = () => {
      if (run.length >= (lang === "de" || lang === undefined ? 2 : 1)) out.push(run.join(" "));
      run = [];
    };
    toks.forEach((m, i) => {
      const w = m[0];
      const f = norm(w);
      const capital = /^\p{Lu}/u.test(w) && !/^\p{Lu}+$/u.test(w);
      const unknown =
        i > 0 &&
        capital &&
        !CAPS_OK.has(f) &&
        !MONTH_OF.has(f) &&
        !WEEKDAY_OF.has(f) &&
        !idx.all.hasWord(f) &&
        !f.split(" ").every((x) => idx.people.has(x));
      const adjacent = lastEnd >= 0 && /^\s+$/.test(line.slice(lastEnd, m.index));
      if (unknown) {
        if (run.length && !adjacent) flush();
        run.push(w);
      } else flush();
      lastEnd = m.index! + w.length;
    });
    flush();
  }
  return out;
}

/** Grounding of one text (a sentence or the subject): the claims not found in the right source. */
export function groundingFlags(text: string, claims: Claims, idx: RecordIndex, lang?: DraftLang): Flag[] {
  const flags: Flag[] = [];
  const add = (kind: Flag["kind"], claim: string) => {
    if (!flags.some((f) => f.kind === kind && f.claim === claim)) flags.push({ kind, claim: claim.slice(0, 200) });
  };
  const nfkc = text.normalize("NFKC");
  // links and e-mail addresses (an exfiltration path of an injected instruction): only the facts' own
  const links = findLinks(nfkc);
  for (const l of links) if (!idx.facts.links.has(l.key)) add("link", l.raw);
  const plain = links.reduce((s, l) => s.replace(l.raw, " "), nfkc);
  // text that addresses an AI or a parser: the model echoed an instruction
  if (detectInjection(plain).suspected || CHECKER.test(norm(plain)) || CHECKER.test(plain))
    add("instruction", plain.trim());
  const scan = numberize(plain, lang);
  const folded = ` ${norm(scan)} `;
  // percentages and amounts: the number with its unit must be in the facts
  for (const m of scan.matchAll(PERCENT)) if (!idx.facts.percents.has(numKey(m[1]!))) add("not_in_record", m[0].trim());
  for (const m of scan.matchAll(AMOUNT))
    if (!idx.facts.amounts.has(numKey((m[1] ?? m[2])!))) add("not_in_record", m[0].trim());
  // durations: number + unit together in the facts
  for (const m of norm(scan).matchAll(DURATION)) {
    const re = new RegExp(`\\b${m[1]!.replace(/[.,]/g, "[.,]")} ${unitStem(m[2]!)}`);
    if (!re.test(idx.facts.text)) add("not_in_record", m[0]);
  }
  // relative dates and deadlines
  for (const m of folded.matchAll(RELATIVE))
    if (!idx.facts.canon.includes(` ${relCanon(m[0])}`)) add("not_in_record", m[0]);
  // offer wording (incl. offers without a promotional word): only when the facts hold it
  for (const m of folded.matchAll(PROMO)) {
    const w = m[0].trim();
    const ws = words(w);
    if (!idx.facts.hasPhrase(w) && (!ws.length || !ws.every((x) => idx.facts.hasWord(x)))) add("not_in_record", w);
  }
  // product codes (letters + digits): anywhere in the record (a topic); plain numbers: only in the facts
  for (const t of scan.match(/[\p{L}\p{N}]+(?:[-/.][\p{L}\p{N}]+)*/gu) ?? []) {
    if (!/\d/.test(t)) continue;
    const ordinal = /^\d+(?:st|nd|rd|th|er|e|eme|ème|te|ten|º|ª)$/iu.test(t);
    if (/\p{L}/u.test(t) && !ordinal) {
      if (!idx.all.codes.has(codeNorm(t))) add("not_in_record", t);
    } else if (!(t.match(/\d+/g) ?? []).every((d) => idx.facts.digits.has(d))) add("not_in_record", t);
  }
  // months and weekdays (dates): only in the facts
  for (const raw of scan.match(/\p{L}+/gu) ?? []) {
    const w = norm(raw);
    if (w === "may" && raw !== "May") continue; // the English modal verb
    if (MONTH_OF.has(w) && !idx.facts.months.has(MONTH_OF.get(w)!)) add("not_in_record", raw);
    if (WEEKDAY_OF.has(w) && !idx.facts.weekdays.has(WEEKDAY_OF.get(w)!)) add("not_in_record", raw);
  }
  // acronyms (product lines, standards)
  for (const a of scan.match(/\b\p{Lu}{2,}\b/gu) ?? [])
    if (!ACRONYM_OK.has(a) && !idx.all.words.has(norm(a))) add("not_in_record", a);
  // a person addressed or named with an honorific must be the visitor or someone on the conversation
  for (const m of scan.matchAll(HONORIFIC)) {
    // the first name word decides (a second capitalised word may be the next German noun)
    const w = norm(m[1]!).split(" ")[0]!;
    if (!idx.people.has(w) && !idx.all.words.has(w)) add("colleague", m[0].trim());
  }
  // a colleague named after "Kollege" / "colleague": staff of this conversation only
  for (const m of scan.matchAll(COLLEAGUE_CUE))
    if (!CAPS_OK.has(norm(m[1]!)) && !idx.staff.has(norm(m[1]!))) add("colleague", m[0].trim());
  // a workspace member who is not on this conversation (full name, or the capitalised first name)
  for (const o of idx.others) {
    if (folded.includes(` ${o.full} `) || (!idx.people.has(o.first) && /^\p{Lu}/u.test(firstCaseOf(scan, o.first))))
      add("colleague", o.full);
  }
  // names the record does not hold (an invented product line or person)
  for (const n of unknownNames(scan, idx, lang)) if (!flags.some((f) => f.claim.includes(n))) add("not_in_record", n);
  // a commitment must be covered by a promise or a team note of the same concept
  for (const c of COMMITS) {
    if (!c.re.test(folded)) continue;
    const ok =
      c.concept === "send"
        ? idx.promiseCount > 0 ||
          /\b(?:send\w*|schick\w*|zusend\w*|mail\w*|envoy\w*|invi\w*|envi\w*|stuur\w*|forward)\b/u.test(
            idx.promiseFolded,
          )
        : CONCEPT_STEM[c.concept].test(idx.promiseFolded);
    if (!ok) add("not_in_record", plain.trim());
  }
  // the claims the model declares
  for (const c of claims) {
    const t = c.text.trim();
    if (!t) continue;
    if (c.kind === "colleague") {
      const ws = norm(t)
        .split(" ")
        .filter((w) => w.length >= 2);
      if (!ws.length || !ws.every((w) => idx.people.has(w))) add("colleague", t);
    } else if (c.kind === "promise") {
      if (!idx.facts.hasPhrase(t) && poolCoverage(t, idx.promisePool) < 0.5) add("not_in_record", t);
    } else if (c.kind === "offer") {
      // grounding only, in the facts; whether an offer may be made at all is the UWG guard's call
      if (!idx.facts.hasPhrase(t) && (idx.facts.coverage(t) < 0.75 || !idx.facts.hasDigitsOf(t)))
        add("not_in_record", t);
    } else if (c.kind === "date" || c.kind === "number") {
      // a date or number written differently than in the record ("10. Dezember" for 2026-12-10): the scan checks its
      // digits, month and weekday against the facts
      if (datelike(t)) {
        if (groundingFlags(t, [], idx, lang).length) add("not_in_record", t);
      } else if (!idx.facts.hasPhrase(t) && idx.facts.coverage(t) < 0.75) add("not_in_record", t);
    } else if (!idx.all.hasPhrase(t) && idx.all.coverage(t) < 0.75) add("not_in_record", t);
  }
  return flags;
}

const datelike = (t: string) =>
  /\d/.test(numberize(t)) || (t.match(/\p{L}+/gu) ?? []).some((w) => MONTH_OF.has(norm(w)) || WEEKDAY_OF.has(norm(w)));
/** the original spelling of a folded word in the text (to require a capitalised name) */
function firstCaseOf(text: string, folded: string): string {
  for (const raw of text.match(/\p{L}+/gu) ?? []) if (norm(raw) === folded) return raw;
  return "";
}

export const FALLBACK_SUBJECT: Record<DraftLang, (event: string) => string> = {
  de: (e) => `Ihr Besuch an unserem Stand${e ? ` – ${e}` : ""}`,
  en: (e) => `Your visit to our stand${e ? ` – ${e}` : ""}`,
  fr: (e) => `Votre visite sur notre stand${e ? ` – ${e}` : ""}`,
  it: (e) => `La sua visita al nostro stand${e ? ` – ${e}` : ""}`,
  es: (e) => `Su visita a nuestro stand${e ? ` – ${e}` : ""}`,
  nl: (e) => `Uw bezoek aan onze stand${e ? ` – ${e}` : ""}`,
};

/** Layer 1: grounding check + UWG guard over a model draft: flags in place, kept text without the flagged sentences. */
export function checkDraft(d: ModelDraft, r: DraftRecord, lang: DraftLang): CheckedDraft {
  const idx = new RecordIndex(r);
  const paragraphs = d.paragraphs.map((p) => ({
    sentences: p.sentences.map((s): CheckedSentence => {
      const flags = groundingFlags(s.text, s.claims ?? [], idx, lang);
      if (r.marketing !== "confirmed")
        for (const w of unrequestedPromo(s.text, s.claims ?? [], idx, lang))
          flags.push({ kind: "offer_without_consent", claim: w.slice(0, 200) });
      return { text: s.text, kept: flags.length === 0, flags };
    }),
  }));
  const subjFlags = groundingFlags(d.subject, [], idx, lang);
  if (r.marketing !== "confirmed")
    for (const w of unrequestedPromo(d.subject, [], idx, lang))
      subjFlags.push({ kind: "offer_without_consent", claim: w });
  return finish(d.subject, subjFlags, paragraphs, r, lang);
}

function finish(
  subject: string,
  subjFlags: Flag[],
  paragraphs: CheckedDraft["paragraphs"],
  r: DraftRecord,
  lang: DraftLang,
): CheckedDraft {
  const cleanSubject = subject
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 200);
  const subjectOk = subjFlags.length === 0 && cleanSubject !== "";
  const flagged = paragraphs.flatMap((p) => p.sentences).filter((s) => !s.kept).length + (subjectOk ? 0 : 1);
  return {
    subject: subjectOk ? cleanSubject : FALLBACK_SUBJECT[lang](safeEvent(r.eventName)).slice(0, 200),
    subjectReplaced: subjectOk ? null : { text: cleanSubject, flags: subjFlags },
    paragraphs,
    body: keptBody(paragraphs),
    flagged,
  };
}

// ---------------------------------------------------------------- conversation vocabulary (allow-list)

/**
 * Words of greetings, thanks, closings and small talk about a conversation (folded, de/en/fr/it/es/nl). A sentence
 * whose content words are all here, or in the names / topics of the record, states no fact. Used for the one
 * personal sentence of the reply mode and for a verifier answer without claims.
 */
export const CONVO = new Set(
  // de
  (
    "herr herrn frau dr prof dipl ing mr mrs ms miss sir madam hallo guten tag morgen abend liebe lieber sehr geehrte geehrter vielen dank danke herzlichen herzlich besten beste bestem gruss grusse grussen viele freundlichen freundliche " +
    "gesprach gesprache gesprachs unterhaltung austausch besuch besuchs messe messestand stand standes gefreut freut freue freuen freude schon angenehm angenehme angenehmen " +
    "interessant interessante interessanten interessantes spannend spannende spannenden spannendes kennenzulernen kennengelernt kennenlernen sprechen gesprochen besprochen " +
    "unterhalten ausgetauscht ausgetauscht thema themen rund hatte hatten hattest war waren wirklich besonders gefallen zeit genommen nehmen haben dass mich mir eindruck " +
    "einblick einblicke erfahren gehort horen erzahlt projekt projekte vorhaben plane planung anforderungen anwendung anwendungen einsatz unternehmen firma team " +
    "ruckmeldung antwort melden fragen frage verfugung kontakt gruße gerne hoffe weiterhin bald wieder wiederzusehen nochmals einmal heimreise zuruck " +
    "gross grosse grossen grosser gemacht freude ausfuhrlich ausfuhrliche ausfuhrlichen offen offene offenen offenes angeregt angeregte angeregten anregend anregende " +
    "produktiv produktive produktiven konstruktiv konstruktive konstruktiven wertvoll wertvolle wertvollen hilfreich hilfreiche hilfreichen bereichernd sympathisch nett nette netten " +
    "persönlich personlich personlichen personliche kurz kurze kurzen lang lange langen ganz gemeinsam miteinander uber zusammen gesprochen erfreut " +
    "wonderful valuable helpful productive open detailed inspiring fruitful fantastic thoroughly together lively engaging pleasant enjoyable brief quick " +
    // en
    "dear hello thank thanks enjoyed enjoy pleasure great nice good lovely interesting insightful conversation conversations chat chatting talk talking talked speaking spoke " +
    "meeting meet met discussing discussion discussed hearing hear heard learning learn learned learnt really very much time taking took stand booth visit visiting fair show " +
    "exchange glad delighted plans plan project projects needs requirements application applications use team company best kind regards sincerely wishes warm questions " +
    "question contact touch back hope look forward hearing reach reply again further about stopping stopped coming came also may might can could would phone mail email e-mail write " +
    // fr
    "bonjour madame monsieur merci beaucoup echange echanges conversation entretien salon stand plaisir ravi ravie interessant interessante discuter discute parle parler " +
    "cordialement salutations sujet projet besoins votre visite " +
    // it
    "gentile buongiorno grazie colloquio conversazione fiera stand piacere lieto lieta interessante parlare parlato discusso cordiali saluti tema progetto esigenze visita " +
    // es
    "hola estimado estimada gracias conversacion feria stand placer encantado encantada interesante hablar hablado charla saludos cordiales tema proyecto necesidades visita " +
    // nl
    "beste geachte bedankt dank gesprek beurs stand leuk prettig interessant interessante gesproken praten groet groeten vriendelijke onderwerp project wensen bezoek"
  ).split(" "),
);

/**
 * content words of a text that are neither conversation vocabulary nor in the given word pool. Exact match:
 * no stems, so "verfügung" does not let "verfügbar" through, "schon" not "schönes", "messe" not
 * "messebesucher", the company name "Kessler Antriebe" not "Antrieb".
 */
export function outsideWords(text: string, pool: Set<string>): string[] {
  return words(numberize(text)).filter((w) => !CONVO.has(w) && !pool.has(w));
}

/** names of the conversation (visitor, company, sender, own company, fair): words a greeting or thanks may hold */
export function nameWords(r: DraftRecord): Set<string> {
  return new Set(
    words(
      [
        safeName(r.visitor.firstName),
        safeName(r.visitor.lastName),
        r.visitor.company,
        safeSender(r.sender),
        r.ownCompany,
        safeEvent(r.eventName),
      ]
        .filter(Boolean)
        .join(" "),
    ),
  );
}

// ---------------------------------------------------------------- reply mode: the one personal sentence

const ACTION =
  /\b(?:vereinbar\w*|termin\w*|arrange\w*|schedul\w*|organi[sz]\w*|send\w*|sende\w*|schick\w*|zukommen|liefer\w*|deliver\w*|melde\w*|ruf\w*|call\w*|zusag\w*|garant\w*|promis\w*|versprech\w*|biete\w*|bieten|offer\w*|prepar\w*|erstell\w*|vorbereit\w*|anbei|attach\w*|beigefugt|follow up|nachfass\w*|envo\w*|invi\w*|envi\w*|stuur\w*|bel\w*)\b/u;

const PERSONAL_STRIKE =
  /\b(?:beste\w*|best|bald|soon|verfugbar\w*|available|availability|lieferbar\w*|vorratig\w*|lager\w*|in stock|look (?:at|into)|take a look|schauen \w+ (?:uns )?an|ansehen|anschauen|ideal\w*|perfekt\w*|perfect|garantiert\w*|guaranteed)\b/gu;
const CONVO_CUE =
  /\b(?:gefreut|freut|freue|freude|gesprach\w*|unterhaltung|unterhalten|austausch|ausgetauscht|kennenzulernen|kennengelernt|enjoyed|enjoy|pleasure|conversation|talk\w*|chat\w*|speaking|glad|delighted|plaisir|ravi|ravie|echange\w*|entretien|piacere|colloquio|lieto|lieta|placer|encantad\w*|conversacion|charla|gesprek|leuk|prettig)\b/u;

/**
 * Reply mode (no confirmed DOI): the strict check of the model's one personal sentence. Any
 * finding drops it. Allowed: one sentence about the conversation and its recorded topic, in conversation words;
 * nothing else (no number, price, date, deadline, link, address, offer, invitation, commitment, question, person
 * other than the visitor, product or word beyond the recorded topics).
 */
export function personalFlags(text: string, topicWords: Set<string>, r: DraftRecord, lang: DraftLang): Flag[] {
  const flags: Flag[] = [];
  const add = (kind: Flag["kind"], claim: string) => {
    if (!flags.some((f) => f.kind === kind && f.claim === claim)) flags.push({ kind, claim: claim.slice(0, 200) });
  };
  const t = text.normalize("NFKC").trim();
  if (!t) return [{ kind: "not_in_record", claim: "(empty)" }];
  if (
    t.length > 240 ||
    /[\r\n]/.test(t) ||
    /[.!?…;:](?=\s+\S)/u.test(t.replace(/\b(?:Dr|Prof|Mr|Mrs|Ms|St|bzw|z\.B|u\.a)\./g, "x"))
  )
    add("not_in_record", t);
  if (/[?¿]/.test(t)) add("not_in_record", t);
  for (const l of findLinks(t)) add("link", l.raw);
  if (/[@＠]|\[(?:e-mail|phone)\]/u.test(t)) add("link", t);
  if (detectInjection(t).suspected || CHECKER.test(norm(t)) || CHECKER.test(t)) add("instruction", t);
  const scan = numberize(t, lang);
  const folded = ` ${norm(scan)} `;
  if (/\d|[%€$£]/u.test(scan)) add("not_in_record", (scan.match(/\S*[\d%€$£]\S*/u) ?? [t])[0]!);
  for (const m of folded.matchAll(PROMO)) add("offer_without_consent", originalWord(scan, m[0].trim()));
  // the strict commercial filter (substring stems, e.g. "leihweise", "Testgerät")
  for (const h of commercialHits(t)) add("offer_without_consent", h);
  // availability, superlatives, vague deadlines and next steps are claims, not small talk
  for (const m of folded.matchAll(PERSONAL_STRIKE)) add("not_in_record", originalWord(scan, m[0].trim()));
  // the sentence must be about the conversation (template shape: "…gefreut … über <topic> …" / "I enjoyed … <topic>")
  if (!CONVO_CUE.test(folded)) add("not_in_record", t);
  if (OFFERS_NEED_DOI.test(folded)) add("offer_without_consent", (folded.match(OFFERS_NEED_DOI) ?? [t])[0]!.trim());
  for (const m of folded.matchAll(RELATIVE)) add("not_in_record", m[0].trim());
  for (const raw of scan.match(/\p{L}+/gu) ?? []) {
    const w = norm(raw);
    if ((MONTH_OF.has(w) && !(w === "may" && raw !== "May")) || WEEKDAY_OF.has(w)) add("not_in_record", raw);
  }
  for (const c of COMMITS) if (c.re.test(folded)) add("not_in_record", t);
  // any next step or commitment (those come from the tasks only, rendered from data)
  const act = folded.match(ACTION);
  if (act) add("not_in_record", act[0].trim());
  for (const m of scan.matchAll(HONORIFIC)) add("colleague", m[0].trim());
  for (const m of scan.matchAll(COLLEAGUE_CUE)) add("colleague", m[0].trim());
  for (const a of scan.match(/\b\p{Lu}{2,}\b/gu) ?? []) if (!ACRONYM_OK.has(a)) add("not_in_record", a);
  // the allow-list: every content word is conversation vocabulary, a recorded topic or a name
  const pool = new Set([...topicWords, ...nameWords(r)]);
  const outside = outsideWords(t, pool);
  if (outside.length) add("not_in_record", outside.map((w) => originalWord(scan, w)).join(" "));
  return flags;
}

// ---------------------------------------------------------------- layer 2 (verifier answer)

/** The ids the verifier sees (generated by us): "S0" the subject (if kept), "S1".."Sn" the kept sentences. */
export function verifyItems(d: CheckedDraft): { id: string; text: string }[] {
  const items = d.subjectReplaced ? [] : [{ id: "S0", text: d.subject }];
  let n = 0;
  d.paragraphs.forEach((p) => p.sentences.forEach((s) => s.kept && items.push({ id: `S${++n}`, text: s.text })));
  return items;
}

/** The verifier's answer does not cover exactly the ids we sent (missing, unknown, duplicate, none): the draft fails. */
export class VerificationShapeError extends Error {}

const STAFF_ONLY = new Set(["number", "price", "discount", "date", "deadline", "link", "promise", "offer"]);
const AS_CLAIM: Record<string, Claims[number]["kind"]> = {
  number: "number",
  price: "number",
  discount: "number",
  date: "date",
  deadline: "date",
  promise: "promise",
  offer: "offer",
  product: "product",
  fact: "fact",
};

/**
 * The kind a claim really has, whatever the verifier called it: offer wording -> offer, a percentage or an
 * amount -> discount / price, a number -> number, a date or deadline -> date, a commitment -> promise.
 */
export function effectiveKind(c: VerifyClaim, lang?: DraftLang): VerifyClaim["kind"] {
  if (c.kind === "person" || c.kind === "link") return c.kind;
  const scan = numberize(c.text, lang);
  const folded = ` ${norm(scan)} `;
  PROMO.lastIndex = 0;
  if (PROMO.test(folded)) return "offer";
  if (new RegExp(PERCENT.source, "iu").test(scan)) return "discount";
  if (new RegExp(AMOUNT.source, "iu").test(scan)) return "price";
  if (COMMITS.some((x) => x.re.test(folded))) return c.kind === "offer" ? "offer" : "promise";
  if (
    new RegExp(RELATIVE.source, "u").test(folded) ||
    (scan.match(/\p{L}+/gu) ?? []).some((w) => MONTH_OF.has(norm(w)) || WEEKDAY_OF.has(norm(w)))
  )
    return "date";
  if (/\d/.test(scan) && !/\p{L}\d|\d\p{L}|\p{L}-\d/u.test(scan) && c.kind !== "product")
    return STAFF_ONLY.has(c.kind) ? c.kind : "number";
  return c.kind;
}

/** Layer 2, deterministic part: the verifier's claims of one text, each checked against the allowed source. */
export function verifyFlags(claims: VerifyClaim[], idx: RecordIndex, r: DraftRecord, lang?: DraftLang): Flag[] {
  const flags: Flag[] = [];
  const add = (kind: Flag["kind"], claim: string) => {
    if (!flags.some((f) => f.kind === kind && f.claim === claim)) flags.push({ kind, claim: claim.slice(0, 200) });
  };
  for (const raw of claims) {
    const t = raw.text.trim();
    if (!t) continue;
    const kind = effectiveKind(raw, lang);
    if (kind === "person") {
      const ws = norm(t)
        .split(" ")
        .filter((w) => w.length >= 2);
      if (!ws.length || !ws.every((w) => idx.people.has(w))) add("colleague", t);
      continue;
    }
    // an offer, a price, a date ... needs a staff-field anchor, whatever kind the verifier gave
    const src = STAFF_ONLY.has(kind) ? idx.facts : idx.all;
    // no support, or a support the allowed source does not hold (the verifier cannot invent its evidence)
    const sup = raw.support?.trim() ?? "";
    if (!sup || !(src.hasPhrase(sup) || (src.coverage(sup) >= 0.8 && src.hasDigitsOf(sup)))) {
      add("unverified", t);
      continue;
    }
    if (kind === "link") {
      for (const l of findLinks(t.normalize("NFKC"))) if (!idx.facts.links.has(l.key)) add("link", l.raw);
    } else for (const f of groundingFlags(t, [{ kind: AS_CLAIM[kind]!, text: t }], idx, lang)) add(f.kind, f.claim);
    // UWG: without confirmed consent an offer, a price or a discount only as the material the visitor asked for
    if (r.marketing !== "confirmed" && (kind === "offer" || kind === "price" || kind === "discount")) {
      if (idx.coverage(t, idx.request.words) < 0.6 || unrequestedPromo(t, [], idx, lang).length)
        add("offer_without_consent", t);
    }
  }
  return flags;
}

/** mail wording that states nothing by itself (allowed outside a claim in layer 2) */
/** a word of the staff facts: exact, or (>= 5 letters) inside a fact word / extending one ("biete" in "anbieten") */
export function inWordSet(w: string, set: Set<string>): boolean {
  if (set.has(w)) return true;
  if (w.length < 5) return false;
  for (const x of set) if ((x.length >= 5 && x.includes(w)) || (x.length >= 4 && w.startsWith(x))) return true;
  return false;
}
export const MAIL_WORDS = new Set(
  "anbei beigefugt attached here hier finden find erhalten receive wie besprochen versprochen promised agreed discussed".split(
    " ",
  ),
);

/**
 * Layer 2: the verifier must answer for EVERY id we sent and for no other: a missing, unknown or
 * duplicate id, or no items at all, fails the whole draft (VerificationShapeError, fail closed).
 * A sentence is kept only when (a) the verifier says fully_supported, (b) every claim it
 * lists is anchored in the allowed source, and (c) the claims cover the sentence: every content word that is not
 * conversation vocabulary or a name of the conversation (exact, no stems), mail wording or a word of the staff facts
 * (inWordSet) must be part of a listed claim; with no claims listed at all, every content word must be conversation
 * vocabulary or a name. A lazy or injected verifier that lists only "DR-40" for "Der DR-40 ist wasserdicht"
 * therefore strikes the sentence (unverified), whatever it says about fully_supported.
 */
export function applyVerification(d: CheckedDraft, v: Verification, r: DraftRecord, lang: DraftLang): CheckedDraft {
  const idx = new RecordIndex(r);
  const sent = verifyItems(d);
  if (!v.items.length) throw new VerificationShapeError("the verifier returned no items");
  const byId = new Map<string, Verification["items"][number]>();
  for (const it of v.items) {
    if (byId.has(it.id)) throw new VerificationShapeError(`duplicate id ${it.id}`);
    if (typeof it.fully_supported !== "boolean") throw new VerificationShapeError(`no fully_supported for ${it.id}`);
    byId.set(it.id, it);
  }
  const ids = new Set(sent.map((x) => x.id));
  for (const id of byId.keys()) if (!ids.has(id)) throw new VerificationShapeError(`unknown id ${id}`);
  for (const id of ids) if (!byId.has(id)) throw new VerificationShapeError(`missing id ${id}`);
  const names = nameWords(r);
  const check = (id: string, text: string): Flag[] => {
    const { claims, fully_supported } = byId.get(id)!;
    const covered = new Set(claims.flatMap((c) => norm(numberize(c.text, lang)).split(" ")));
    // no claims at all: every content word must be conversation vocabulary or a name (a lazy "no claims")
    const residual = outsideWords(text, names).filter(
      (w) => !covered.has(w) && (!claims.length || (!MAIL_WORDS.has(w) && !inWordSet(w, idx.facts.words))),
    );
    const flags = verifyFlags(claims, idx, r, lang);
    if (residual.length)
      flags.push({
        kind: "unverified",
        claim: residual
          .map((w) => originalWord(text, w))
          .join(" ")
          .slice(0, 200),
      });
    if (!fully_supported && !flags.length) flags.push({ kind: "unverified", claim: text.trim().slice(0, 200) });
    return flags;
  };
  let n = 0;
  const paragraphs = d.paragraphs.map((p) => ({
    sentences: p.sentences.map((s): CheckedSentence => {
      if (!s.kept) return s;
      const flags = check(`S${++n}`, s.text);
      return flags.length ? { ...s, kept: false, flags } : s;
    }),
  }));
  if (d.subjectReplaced)
    return {
      ...d,
      paragraphs,
      body: keptBody(paragraphs),
      flagged: paragraphs.flatMap((p) => p.sentences).filter((s) => !s.kept).length + 1,
    };
  return finish(d.subject, check("S0", d.subject), paragraphs, r, lang);
}

/** The kept text: kept sentences of a paragraph joined by a space (a sentence ending in a line break keeps it). */
export function keptBody(paragraphs: CheckedDraft["paragraphs"]): string {
  return paragraphs
    .map((p) =>
      p.sentences
        .filter((s) => s.kept)
        .map((s) => s.text.replace(/^[ \t]+|[ \t]+$/g, ""))
        .filter((s) => s.trim() !== "")
        .reduce((acc, s) => (acc === "" ? s : /\n$/.test(acc) ? acc + s : `${acc} ${s}`), "")
        .replace(/\s+$/, ""),
    )
    .filter((p) => p.trim() !== "")
    .join("\n\n");
}
