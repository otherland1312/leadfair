// @relation(US-346-AC4, scope=file)
// Compose links: the user's own mailbox opens with recipient, subject and body (Outlook web compose deep
// link, Gmail compose URL, mailto:). Nothing is sent by leadfair and no mailbox permission is needed. When a link with
// the body would be too long for the browser or the mail program, the link carries recipient and subject only and the
// body goes to the clipboard (the panel says so). The recipient is the conversation's address, never model output.

/** a conservative URL length every mailto: handler opens */
export const LINK_MAX = 2000;
/** per target: Outlook on the web and Gmail open compose URLs of 8 000 characters; mailto: handlers break above ~2 000 */
export const LINK_MAX_BY_TARGET: Record<"outlook" | "gmail" | "mailto", number> = {
  outlook: 8000,
  gmail: 8000,
  mailto: LINK_MAX,
};

export type ComposeTarget = "outlook" | "gmail" | "mailto";
export interface ComposeLink {
  target: ComposeTarget;
  href: string;
  /** false: the body did not fit; copy it to the clipboard when the link is opened */
  bodyInLink: boolean;
}

const enc = (s: string) => encodeURIComponent(s.replace(/\r?\n/g, "\r\n"));
/** one line, no header tricks */
export const cleanSubject = (s: string) =>
  s
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 300);
export const validRecipient = (to: string | null | undefined): to is string =>
  typeof to === "string" &&
  to.length <= 254 &&
  /^[^\s@<>()"',;:\\?&=#%]+@[^\s@<>()"',;:\\?&=#%]+\.[A-Za-z]{2,}$/.test(to);

function href(target: ComposeTarget, to: string, subject: string, body: string | null): string {
  const b = body === null ? "" : body;
  switch (target) {
    case "outlook":
      return `https://outlook.office.com/mail/deeplink/compose?to=${enc(to)}&subject=${enc(subject)}${body === null ? "" : `&body=${enc(b)}`}`;
    case "gmail":
      return `https://mail.google.com/mail/?view=cm&fs=1&to=${enc(to)}&su=${enc(subject)}${body === null ? "" : `&body=${enc(b)}`}`;
    case "mailto":
      return `mailto:${enc(to).replace(/%40/g, "@")}?subject=${enc(subject)}${body === null ? "" : `&body=${enc(b)}`}`;
  }
}

/** The three compose links, or none when the conversation has no usable address (copy only, AC7). */
export function composeLinks(to: string | null | undefined, subject: string, body: string): ComposeLink[] {
  if (!validRecipient(to)) return [];
  const s = cleanSubject(subject);
  return (["outlook", "gmail", "mailto"] as const).map((target) => {
    const max = LINK_MAX_BY_TARGET[target];
    const full = href(target, to, s, body);
    if (full.length <= max) return { target, href: full, bodyInLink: true };
    // without the body; a subject that alone does not fit (CJK encodes ~9 characters per letter) is cut until it does
    let subj = s;
    while (subj.length > 0 && href(target, to, subj, null).length > max)
      subj = subj.slice(0, Math.max(0, Math.floor(subj.length * 0.9) - 1)).trimEnd();
    return { target, href: href(target, to, subj, null), bodyInLink: false };
  });
}

/**
 * What "Copy" puts on the clipboard: with an address the body only (it goes into an open compose window;
 * the subject has its own copy button); without one the subject and the body.
 */
export function copyText(
  to: string | null | undefined,
  subject: string,
  body: string,
  labels: { to: string; subject: string },
): string {
  if (validRecipient(to)) return body;
  return [`${labels.subject}: ${cleanSubject(subject)}`, "", body].join("\n");
}
