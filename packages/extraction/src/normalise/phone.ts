// Phone numbers -> E.164 with type (SPEC-08 step 4, libphonenumber). OCR artefacts (O/0, l/1,
// "(0)" trunk prefix, labels like "Tel.:", "Mobil", "手机") are cleaned before parsing.
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";

export type PhoneType = "mobile" | "landline" | "fax" | "other";

export interface NormalisedPhone {
  e164: string;
  type: PhoneType;
  country?: CountryCode;
  valid: boolean;
}

const LABELS: [RegExp, PhoneType][] = [
  [/^(?:fax|telefax|télécopie|telecopie|faks|传真|傳真|ファックス|ファクス)\b\.?:?/i, "fax"],
  [
    /^(?:mobile?|mobil|mob|handy|cell(?:ulare)?|cellphone|portable|port|tel\.? ?kom\.?|kom\.?|komórka|mobiel|手机|手機|携帯|携帯電話|m)\b\.?:?/iu,
    "mobile",
  ],
  [
    /^(?:tel(?:efon|ephone|éfono|efono|\.)?|phone|fon|tél\.?|t|direct|durchwahl|zentrale|office|电话|電話|tel\/fax)\b\.?:?/iu,
    "landline",
  ],
];

/** Strip a leading label; return the label's type hint. */
export function stripPhoneLabel(raw: string): { rest: string; hint?: PhoneType } {
  const s = raw.trim().replace(/^[☎✆📞📱]\s*/u, "");
  for (const [re, t] of LABELS) {
    const m = re.exec(s);
    if (m) return { rest: s.slice(m[0].length).replace(/^[\s:.\-–]+/, ""), hint: t };
  }
  // CJK labels are not \b-delimited
  const cjk = /^(手机|手機|携帯|传真|傳真|電話|电话|ファックス|ファクス|TEL|FAX)[:：]?\s*/iu.exec(s);
  if (cjk) {
    const l = cjk[1]!.toLowerCase();
    const hint: PhoneType = /手机|手機|携帯/.test(l) ? "mobile" : /传真|傳真|ファ|fax/.test(l) ? "fax" : "landline";
    return { rest: s.slice(cjk[0].length), hint };
  }
  return { rest: s };
}

/** OCR fixes inside a number: letter O -> 0, l/I/| -> 1, fullwidth digits -> ASCII. */
export function cleanPhoneOcr(s: string): string {
  return s
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/[＋]/g, "+")
    .replace(/(?<=[\d\s\-/().])[oO](?=[\d\s\-/().]|$)|^[oO](?=\d)/g, "0")
    .replace(/(?<=[\d\s\-/().])[lI|](?=[\d\s\-/().]|$)/g, "1")
    .replace(/\s*\(0\)\s*/g, " ")
    .replace(/^00(?=[1-9])/, "+")
    .replace(/[^\d+]/g, (c) => (c === "+" ? c : " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function normalisePhone(
  raw: string,
  defaultCountry?: CountryCode,
  typeHint?: PhoneType,
): NormalisedPhone | null {
  const ascii = raw?.normalize("NFKC");
  if (!ascii || !/\d/.test(ascii)) return null;
  const { rest, hint } = stripPhoneLabel(ascii);
  const cleaned = cleanPhoneOcr(rest);
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length < 6 || digits.length > 15) return null;
  const p = parsePhoneNumberFromString(cleaned, cleaned.startsWith("+") ? undefined : defaultCountry);
  if (!p) return null;
  const libType = p.getType();
  const type: PhoneType =
    hint ??
    typeHint ??
    (libType === "MOBILE"
      ? "mobile"
      : libType === "FIXED_LINE" || libType === "FIXED_LINE_OR_MOBILE" || libType === "TOLL_FREE"
        ? "landline"
        : "other");
  return { e164: p.number, type, country: p.country, valid: p.isValid() };
}
