// Model card -> normalised, validated field values (SPEC-08 step 4). Pure and synchronous; the
// optional MX check runs separately in the pipeline.
import type { CountryCode } from "libphonenumber-js/max";
import { fuzzyContains } from "../evidence.ts";
import { detectInjection } from "../prompt.ts";
import type { ModelCard, ModelField } from "../schema.ts";
import { countryFromName, countryFromZipPrefix, countryName, inferCountry } from "./country.ts";
import { normaliseCompany } from "./company.ts";
import { normaliseEmail } from "./email.ts";
import { splitName, stripHonorifics, titleCaseToken } from "./name.ts";
import { normalisePhone, stripPhoneLabel, type PhoneType } from "./phone.ts";
import { splitTitle } from "./title.ts";
import { emailMatchesWebsite, FREEMAIL, normaliseWebsite, registrableDomain } from "./web.ts";

export * from "./company.ts";
export * from "./country.ts";
export * from "./email.ts";
export * from "./name.ts";
export * from "./phone.ts";
export * from "./title.ts";
export * from "./web.ts";

/** Fields with per-field detail. ContactFields keys plus honorific, department, legalForm. */
export const DETAIL_KEYS = [
  "honorific",
  "firstName",
  "lastName",
  "jobTitle",
  "department",
  "company",
  "legalForm",
  "email",
  "phone",
  "mobile",
  "website",
  "street",
  "zip",
  "city",
  "country",
] as const;
export type DetailKey = (typeof DETAIL_KEYS)[number];

export interface FieldValue {
  value: string;
  confidence: number;
  /** the model's own confidence before validator caps */
  modelConfidence?: number;
  evidence?: string;
  /** not found in the OCR text (or derived, e.g. a split), so not verified against the print */
  inferred: boolean;
  issues: string[];
}

export interface NormalisedCard {
  values: Partial<Record<DetailKey, FieldValue>>;
  emails: FieldValue[];
  phones: (FieldValue & { type: PhoneType })[];
  legible: boolean;
  peopleCount: number;
  kind: ModelCard["kind"];
  script: ModelCard["script"];
  language: string | null;
  modelFlaggedInjection: boolean;
  /** instruction-like text found in the model's own values/evidence (output scan) */
  outputInjection: boolean;
  countryCode?: CountryCode;
}

export interface NormaliseContext {
  ocrText?: string;
  /** true when the model also saw the image (OCR mismatch is weaker evidence then) */
  hadImage: boolean;
  locale?: string;
  /** lower-cased OCR lines flagged by detectInjection(); values copied from them are dropped */
  injectionLines?: string[];
}

const cap = (v: FieldValue, max: number, issue: string): FieldValue =>
  v.confidence > max ? { ...v, confidence: max, issues: [...v.issues, issue] } : { ...v, issues: [...v.issues, issue] };

export function normaliseModelCard(card: ModelCard, ctx: NormaliseContext): NormalisedCard {
  const f = card.fields;
  const injection = ctx.injectionLines ?? [];
  const cleanLines = (ctx.ocrText ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l && !injection.includes(l));
  let outputInjection = false;
  const fromInjection = (m: ModelField | { value: string | null; evidence: string | null }) => {
    // Output scan: the model's own value/evidence must not carry instructions (image-only runs too).
    if ([m.value, m.evidence].some((x) => x && detectInjection(x).suspected)) {
      outputInjection = true;
      return true;
    }
    const value = m.value?.toLowerCase();
    if (!value || value.length < 3) return false;
    const inInjected = injection.some(
      (line) =>
        line.includes(value) ||
        (!!m.evidence &&
          m.evidence.length >= 3 &&
          line.includes(m.evidence.toLowerCase()) &&
          !cleanLines.some((c) => c.includes(m.evidence!.toLowerCase()))),
    );
    // Keep a genuine value that is also printed on a clean line.
    return inInjected && !cleanLines.some((c) => c.includes(value));
  };

  // Evidence check against the OCR text (SPEC-08 step 3).
  const verify = (
    m: { value: string | null; confidence: number; evidence: string | null },
    value: string,
    derived = false,
  ): FieldValue => {
    const v: FieldValue = {
      value,
      confidence: m.confidence,
      modelConfidence: m.confidence,
      evidence: m.evidence ?? undefined,
      inferred: derived,
      issues: [],
    };
    if (!ctx.ocrText) return v;
    const found =
      fuzzyContains(ctx.ocrText, m.evidence ?? m.value ?? value) || fuzzyContains(ctx.ocrText, m.value ?? value);
    if (found) return v;
    // With the image, the model may have read what OCR missed: weaker evidence, goes to review.
    return { ...cap(v, ctx.hadImage ? 0.8 : 0.5, "evidence_not_in_ocr"), inferred: true };
  };

  const values: NormalisedCard["values"] = {};
  const put = (k: DetailKey, m: ModelField | undefined, value?: string | null, derived = false) => {
    if (!m || !m.value) return;
    const val = (value ?? m.value).trim();
    if (!val) return;
    // @relation(REQ-NF-067, scope=range_start)
    if (fromInjection(m)) return; // never take a value from an instruction-like line
    // @relation(REQ-NF-067, scope=range_end)
    values[k] = verify(m, val, derived);
  };

  // --- name ---
  const fullSplit = splitName(f.full_name.value);
  const honorific =
    f.honorific.value?.trim() || stripHonorifics(f.given_name.value ?? "").honorific || fullSplit.honorific;
  if (honorific)
    put(
      "honorific",
      f.honorific.value ? f.honorific : { ...f.full_name, value: honorific },
      honorific,
      !f.honorific.value,
    );
  let given = f.given_name.value ? stripHonorifics(f.given_name.value).rest : undefined;
  let family = f.family_name.value?.trim() || undefined;
  let derivedName = false;
  if ((!given || !family) && f.full_name.value) {
    given ??= fullSplit.givenName;
    family ??= fullSplit.familyName;
    derivedName = true;
  }
  if (card.script === "latin" || card.script === "mixed") {
    // All-caps names ("Jean DUPONT", "ERIKA MUSTERMANN") -> title case for the CRM.
    given = given?.split(" ").map(titleCaseToken).join(" ");
    family = family
      ?.split(/(\s+)/)
      .map((t) =>
        /^(von|van|de|der|den|di|da|del|della|du|des|le|la|zu)$/i.test(t) ? t.toLowerCase() : titleCaseToken(t),
      )
      .join("");
  }
  const nameSrc = (m: ModelField) => (m.value ? m : f.full_name);
  if (given) put("firstName", nameSrc(f.given_name), given, derivedName && !f.given_name.value);
  if (family) put("lastName", nameSrc(f.family_name), family, derivedName && !f.family_name.value);

  // --- title / department ---
  const t = splitTitle(f.job_title.value, f.department.value);
  if (t.jobTitle) put("jobTitle", f.job_title, t.jobTitle);
  if (t.department)
    put("department", f.department.value ? f.department : f.job_title, t.department, !f.department.value);

  // --- company + legal form ---
  const co = normaliseCompany(f.company.value);
  if (co) {
    put("company", f.company, co.name);
    if (co.legalForm && values.company) values.legalForm = { ...values.company, value: co.legalForm.form };
  }

  // --- address ---
  const zipRaw = f.postal_code.value?.trim();
  // Postal prefix only from the postal code or the start of the city line, never the street.
  const zipCountry = countryFromZipPrefix(zipRaw) ?? countryFromZipPrefix(f.city.value);
  put("street", f.street);
  if (zipRaw)
    put("zip", f.postal_code, zipRaw.replace(/^(?:D|A|CH|F|I|PL|NL|B|E|CZ|DK|S)-\s?/, "").replace(/^〒\s?/, ""));
  put("city", f.city, f.city.value?.replace(/^(?:D|A|CH|F|I|PL|NL|B|E)-\s?\d[\d -]*\s*/, "").trim());

  // --- emails ---
  const emails: FieldValue[] = [];
  for (const e of card.emails) {
    if (!e.value || fromInjection(e)) continue;
    const n = normaliseEmail(e.value);
    if (!n || emails.some((x) => x.value === n.value)) continue;
    let v = verify(e, n.value);
    if (!n.valid) v = cap(v, 0.3, `email_invalid:${n.reason}`);
    else if (n.reason === "non_ascii_local") v = cap(v, 0.5, "email_non_ascii");
    emails.push(v);
  }
  emails.sort((a, b) => b.confidence - a.confidence);
  const bestEmail = emails.find((e) => !e.issues.some((i) => i.startsWith("email_invalid"))) ?? emails[0];
  if (bestEmail) values.email = bestEmail;

  // --- website ---
  const web = normaliseWebsite(f.website.value);
  if (web) put("website", f.website, web);
  else if (f.website.value && !fromInjection(f.website))
    values.website = cap(verify(f.website, f.website.value.trim()), 0.3, "website_invalid");

  // --- country (printed name, or a printed zip prefix like D-30159) ---
  const inferred = inferCountry({
    country: f.country.value,
    address: zipRaw && /^\D/.test(zipRaw) ? zipRaw : (f.city.value ?? undefined),
    emails: emails.map((e) => e.value),
    website: web,
    locale: ctx.locale,
  });
  // The model may report a postal prefix ("A", "CH") as the country, as the prompt allows.
  const printedCc =
    countryFromName(f.country.value) ?? countryFromZipPrefix(f.country.value ? `${f.country.value.trim()}-1` : null);
  if (f.country.value) put("country", f.country, countryName(printedCc) ?? f.country.value.trim());
  // Derived from a postal prefix only: below the review threshold.
  else if (zipCountry)
    values.country = {
      value: countryName(zipCountry)!,
      confidence: 0.8,
      evidence: zipRaw ?? undefined,
      inferred: true,
      issues: ["country_from_zip_prefix"],
    };

  // --- phones (E.164; default country from the best evidence) ---
  const phones: NormalisedCard["phones"] = [];
  for (const p of card.phones) {
    if (!p.value || fromInjection({ value: p.value, evidence: p.evidence })) continue;
    const n = normalisePhone(p.value, inferred.cc, p.type === "other" ? undefined : p.type);
    if (!n) {
      // No country evidence for a national number: keep it raw for review instead of dropping it.
      const raw = stripPhoneLabel(p.value).rest.trim();
      const digits = raw.replace(/\D/g, "").length;
      if (!inferred.cc && digits >= 6 && digits <= 15 && !phones.some((x) => x.value === raw)) {
        phones.push({
          ...cap(
            verify({ value: p.value, confidence: p.confidence, evidence: p.evidence }, raw),
            0.5,
            "phone_country_unknown",
          ),
          type:
            p.type === "fax" ? "fax" : p.type === "mobile" ? "mobile" : p.type === "landline" ? "landline" : "other",
        });
      }
      continue;
    }
    if (phones.some((x) => x.value === n.e164)) continue;
    let v = verify({ value: p.value, confidence: p.confidence, evidence: p.evidence }, n.e164);
    if (!n.valid) v = cap(v, 0.3, "phone_invalid");
    if (
      !p.value.trim().startsWith("+") &&
      !p.value.trim().startsWith("00") &&
      inferred.by &&
      inferred.by !== "name" &&
      inferred.by !== "zip-prefix"
    )
      v = cap(v, 0.9, `phone_country_from_${inferred.by}`);
    phones.push({ ...v, type: n.type });
  }
  const landline = phones.find((p) => p.type === "landline") ?? phones.find((p) => p.type === "other");
  const mobile = phones.find((p) => p.type === "mobile");
  if (landline) values.phone = landline;
  if (mobile) values.mobile = mobile;

  // --- cross-field rule: email domain ~ website ---
  if (values.email && values.website && !values.website.issues.length) {
    const dom = registrableDomain(values.email.value);
    if (!FREEMAIL.has(dom) && !emailMatchesWebsite(values.email.value, values.website.value)) {
      values.email = cap(values.email, Math.min(values.email.confidence, 0.9), "email_website_mismatch");
      values.website = cap(values.website, Math.min(values.website.confidence, 0.9), "email_website_mismatch");
    }
  }

  return {
    values,
    emails,
    phones,
    legible: card.legible,
    peopleCount: card.people_count,
    kind: card.kind,
    script: card.script,
    language: card.language,
    modelFlaggedInjection: card.suspicious_instructions,
    outputInjection,
    countryCode: printedCc ?? zipCountry ?? inferred.cc,
  };
}
