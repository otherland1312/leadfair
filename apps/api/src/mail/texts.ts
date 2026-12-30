// @relation(US-235, US-233, US-117, scope=file)
// Visitor-facing texts of the DOI mail, the reminder, the Art. 14 notice mail and the public pages
// . DRAFTS: the wording goes through the lawyer check before the pilot; the
// consent text itself and the Art. 14 notice come from the DPO's published versions.
import { mailLogoImg } from "../branding/assets.ts";

export type Lang = "de" | "en";

export interface DoiVars {
  firstName: string;
  lastName?: string;
  company: string;
  eventName: string;
  consentText: string;
  version: string;
  /** The date the wording was published (shown instead of the bare version id) */
  versionDate?: Date | null;
  confirmUrl: string;
  declineUrl: string;
  validUntil: Date;
  notice: string;
  noticeVersion: string;
  privacyUrl: string | null;
  /** The controller's contact (also the Reply-To) */
  contactEmail?: string | null;
  unsubscribeUrl: string;
  /** The host the links lead to (explained in the mail) */
  linkHost?: string;
  // @relation(US-124, scope=range_start)
  /** The company's logo as an <img> (absolute URL, alt = company name), shown as the mail header */
  logoHtml?: string | null;
  // @relation(US-124, scope=range_end)
}

const date = (d: Date, l: Lang) =>
  new Intl.DateTimeFormat(l === "de" ? "de-DE" : "en-GB", { dateStyle: "long", timeZone: "Europe/Berlin" }).format(d);
const escH = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
/** formal address with the full name ("Guten Tag Erika Muster"), or without a name */
const greeting = (v: Pick<DoiVars, "firstName" | "lastName">, l: Lang) => {
  const name = [v.firstName, v.lastName]
    .map((x) => x?.trim())
    .filter(Boolean)
    .join(" ");
  return l === "de" ? (name ? `Guten Tag ${name},` : "Guten Tag,") : name ? `Hello ${name},` : "Hello,";
};
const wording = (v: Pick<DoiVars, "version" | "versionDate">, l: Lang) =>
  v.versionDate
    ? l === "de"
      ? `Wortlaut vom ${date(v.versionDate, l)}, Fassung ${v.version}`
      : `Wording of ${date(v.versionDate, l)}, version ${v.version}`
    : l === "de"
      ? `Wortlaut Fassung ${v.version}`
      : `wording version ${v.version}`;

function noticeLines(
  v: Pick<DoiVars, "notice" | "noticeVersion" | "privacyUrl" | "company" | "contactEmail">,
  l: Lang,
) {
  return l === "de"
    ? [
        `Datenschutzhinweis (Art. 14 DSGVO, Fassung ${v.noticeVersion})`,
        `Verantwortlich: ${v.company}${v.contactEmail ? `, ${v.contactEmail}` : ""}`,
        v.notice,
        ...(v.privacyUrl ? [`Vollständige Datenschutzhinweise: ${v.privacyUrl}`] : []),
      ]
    : [
        `Privacy notice (Art. 14 GDPR, version ${v.noticeVersion})`,
        `Controller: ${v.company}${v.contactEmail ? `, ${v.contactEmail}` : ""}`,
        v.notice,
        ...(v.privacyUrl ? [`Full privacy notice: ${v.privacyUrl}`] : []),
      ];
}
const noticeBlock = (v: Parameters<typeof noticeLines>[0], l: Lang) => noticeLines(v, l).join("\n");
const linkNote = (v: Pick<DoiVars, "company" | "linkHost">, l: Lang) =>
  v.linkHost
    ? l === "de"
      ? `Die Links führen zu ${v.linkHost}, dem Dienstleister von ${v.company} für diese E-Mails (Auftragsverarbeiter).`
      : `The links lead to ${v.linkHost}, the service provider of ${v.company} for these e-mails (processor).`
    : null;

/** minimal, client-safe HTML (tables-free, inline styles, one button) next to the text part */
function htmlMail(
  l: Lang,
  paras: (
    string | { quote: string } | { button: string; url: string } | { link: string; url: string } | { small: string[] }
  )[],
  logoHtml?: string | null,
): string {
  const body = paras
    .map((p) =>
      typeof p === "string"
        ? `<p style="margin:0 0 14px">${escH(p)}</p>`
        : "quote" in p
          ? `<blockquote style="margin:0 0 14px;padding:10px 14px;border-left:4px solid #0b57d0;background:#f3f6fc">${escH(p.quote)}</blockquote>`
          : "button" in p
            ? `<p style="margin:20px 0"><a href="${escH(p.url)}" style="display:inline-block;background:#0b57d0;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:6px">${escH(p.button)}</a></p>`
            : "link" in p
              ? `<p style="margin:0 0 14px"><a href="${escH(p.url)}" style="color:#0b57d0">${escH(p.link)}</a></p>`
              : `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #dddddd;font-size:13px;color:#555555">${p.small.map((x) => `<p style="margin:0 0 8px">${escH(x).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1" style="color:#0b57d0">$1</a>')}</p>`).join("")}</div>`,
    )
    .join("");
  // the company sends this mail (controller): its logo heads the mail; leadfair (processor) shows only as a small
  // logo at the very end (brand.md)
  const head = logoHtml ? `<div style="margin:0 0 20px">${logoHtml}</div>` : "";
  return `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1a1a1a;background:#ffffff"><div style="max-width:560px">${head}${body}<div style="margin-top:20px">${mailLogoImg({ height: 24 })}</div></div></body></html>`;
}

export function doiMail(v: DoiVars, l: Lang, reminder = false): { subject: string; text: string; html: string } {
  const de = l === "de";
  const subject = de
    ? `${reminder ? "Erinnerung: " : ""}Bitte bestätigen Sie: E-Mails von ${v.company}`
    : `${reminder ? "Reminder: " : ""}Please confirm: e-mails from ${v.company}`;
  const intro = de
    ? `danke für das Gespräch auf der ${v.eventName}. Sie haben zugestimmt, E-Mails von ${v.company} zu erhalten:`
    : `thank you for talking to us at ${v.eventName}. You agreed that ${v.company} may send you e-mails:`;
  const how = de
    ? "Bitte öffnen Sie den Link und bestätigen Sie auf der Seite:"
    : "Please open the link and confirm on the page:";
  const no = de ? "Sie möchten das nicht? Nein, danke:" : "You do not want this? No, thanks:";
  const valid = de
    ? `Ohne Ihre Bestätigung senden wir Ihnen keine Werbe-E-Mails. Der Link gilt bis ${date(v.validUntil, l)}.`
    : `Without your confirmation we will not send you any marketing e-mails. The link is valid until ${date(v.validUntil, l)}.`;
  const unsub = de
    ? `Keine E-Mails mehr an diese Adresse: ${v.unsubscribeUrl}`
    : `No more e-mails to this address: ${v.unsubscribeUrl}`;
  const note = linkNote(v, l);
  const text = [
    greeting(v, l),
    "",
    intro,
    "",
    de ? `„${v.consentText}“` : `"${v.consentText}"`,
    `(${wording(v, l)})`,
    "",
    how,
    v.confirmUrl,
    "",
    no,
    v.declineUrl,
    "",
    valid,
    ...(note ? [note] : []),
    "",
    "-- ",
    noticeBlock(v, l),
    "",
    unsub,
  ].join("\n");
  const html = htmlMail(
    l,
    [
      greeting(v, l),
      intro,
      { quote: v.consentText },
      `(${wording(v, l)})`,
      { button: de ? "Ja, ich bestätige" : "Yes, I confirm", url: v.confirmUrl },
      { link: de ? "Nein, danke" : "No, thanks", url: v.declineUrl },
      valid,
      { small: [...(note ? [note] : []), ...noticeLines(v, l), unsub] },
    ],
    v.logoHtml,
  );
  return { subject, text, html };
}

export function noticeMail(
  v: Pick<
    DoiVars,
    | "firstName"
    | "lastName"
    | "company"
    | "eventName"
    | "notice"
    | "noticeVersion"
    | "privacyUrl"
    | "contactEmail"
    | "unsubscribeUrl"
    | "logoHtml"
  >,
  l: Lang,
): { subject: string; text: string; html: string } {
  const de = l === "de";
  const subject = de ? `Ihre Daten bei ${v.company}` : `Your data at ${v.company}`;
  const intro = de
    ? `danke für das Gespräch auf der ${v.eventName}. So gehen wir mit Ihren Daten um:`
    : `thank you for talking to us at ${v.eventName}. This is how we handle your data:`;
  const unsub = de
    ? `Keine E-Mails mehr an diese Adresse: ${v.unsubscribeUrl}`
    : `No more e-mails to this address: ${v.unsubscribeUrl}`;
  const text = [greeting(v, l), "", intro, "", noticeBlock(v, l), "", unsub].join("\n");
  return {
    subject,
    text,
    html: htmlMail(l, [greeting(v, l), intro, ...noticeLines(v, l), { small: [unsub] }], v.logoHtml),
  };
}

const dd = (d: Date, l: Lang) => date(d, l);
const reach = (contact: string | null | undefined, l: Lang) =>
  contact ? (l === "de" ? ` Schreiben Sie an ${contact}.` : ` Write to ${contact}.`) : "";

export const PAGE = {
  de: {
    confirmTitle: "E-Mails bestätigen",
    confirmLead: (company: string) => `${company} möchte Ihnen E-Mails senden, wie Sie es am Messestand erlaubt haben:`,
    confirmButton: "Ja, ich bestätige",
    declineLink: "Nein, danke",
    confirmedTitle: "Danke, bestätigt",
    confirmedBody: (company: string) => `Sie erhalten E-Mails von ${company}. Jede E-Mail enthält einen Abmeldelink.`,
    declineTitle: "Keine E-Mails",
    declineLead: (company: string) => `Sie möchten keine E-Mails von ${company}?`,
    declineButton: "Nein, keine E-Mails",
    declinedTitle: "In Ordnung",
    // what stays, and how to change one's mind
    declinedBody: (company: string, contact?: string | null) =>
      `Wir senden Ihnen keine Werbe-E-Mails. Ihre Kontaktdaten aus dem Gespräch bleiben bei ${company} gespeichert, damit Ihre Anfrage bearbeitet werden kann (siehe Datenschutzhinweise). Sie haben sich vertan?${reach(contact, "de") || " Antworten Sie auf die E-Mail."}`,
    expiredTitle: "Link abgelaufen",
    expiredBody: (until: Date | null, contact?: string | null) =>
      `${until ? `Dieser Link ist am ${dd(until, "de")} abgelaufen.` : "Dieser Link ist abgelaufen."} Ihre Einwilligung wurde nicht bestätigt; Sie erhalten keine Werbe-E-Mails.${contact ? ` Sie möchten doch E-Mails erhalten?${reach(contact, "de")}` : ""}`,
    staleTitle: "Link nicht mehr gültig",
    staleBody: (contact?: string | null) =>
      `Dieser Link gehört zu einer älteren Anfrage. Bitte nutzen Sie den Link aus der neuesten E-Mail.${reach(contact, "de")}`,
    invalidTitle: "Link ungültig",
    invalidBody:
      "Dieser Link ist unvollständig oder verändert. Bitte öffnen Sie den Link direkt aus der E-Mail; kopierte Links sind oft abgeschnitten.",
    withdrawnBody: (contact?: string | null) =>
      `Sie haben bereits abgelehnt oder Ihre Einwilligung widerrufen. Wir senden Ihnen keine Werbe-E-Mails.${contact ? ` Sie möchten doch E-Mails erhalten?${reach(contact, "de")}` : ""}`,
    version: (v: string, d?: Date | null) =>
      d ? `Wortlaut vom ${dd(d, "de")}, Fassung ${v}` : `Wortlaut Fassung ${v}`,
    other: "English",
  },
  en: {
    confirmTitle: "Confirm e-mails",
    confirmLead: (company: string) => `${company} would like to send you e-mails, as you agreed at the booth:`,
    confirmButton: "Yes, I confirm",
    declineLink: "No, thanks",
    confirmedTitle: "Thank you, confirmed",
    confirmedBody: (company: string) => `You will get e-mails from ${company}. Every e-mail has an unsubscribe link.`,
    declineTitle: "No e-mails",
    declineLead: (company: string) => `You do not want e-mails from ${company}?`,
    declineButton: "No e-mails, please",
    declinedTitle: "All right",
    declinedBody: (company: string, contact?: string | null) =>
      `We will not send you marketing e-mails. The contact details from our conversation stay with ${company} so your enquiry can be handled (see the privacy notice). Tapped by mistake?${reach(contact, "en") || " Reply to the e-mail."}`,
    expiredTitle: "Link expired",
    expiredBody: (until: Date | null, contact?: string | null) =>
      `${until ? `This link expired on ${dd(until, "en")}.` : "This link has expired."} Your consent was not confirmed; you will not get marketing e-mails.${contact ? ` Would you like e-mails after all?${reach(contact, "en")}` : ""}`,
    staleTitle: "Link no longer valid",
    staleBody: (contact?: string | null) =>
      `This link belongs to an older request. Please use the link in the most recent e-mail.${reach(contact, "en")}`,
    invalidTitle: "Link not valid",
    invalidBody:
      "This link is incomplete or changed. Please open the link directly from the e-mail; copied links are often cut off.",
    withdrawnBody: (contact?: string | null) =>
      `You already declined or withdrew your consent. We will not send you marketing e-mails.${contact ? ` Would you like e-mails after all?${reach(contact, "en")}` : ""}`,
    version: (v: string, d?: Date | null) => (d ? `Wording of ${dd(d, "en")} (version ${v})` : `Wording version ${v}`),
    other: "Deutsch",
  },
} as const;
