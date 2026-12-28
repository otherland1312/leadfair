// Card -> contact fields (SPEC-08). ADR-007/ADR-008: fast path Claude Haiku 5.5 on device OCR text
// plus the image, slow path Claude Sonnet 5.5 on the image when fields are missing or uncertain.
// All model calls go through the LLM gateway (SPEC-26): routing, EU residency guard, record/replay
// and cost accounting live there, not here.
import type { ContactFields } from "@leadfair/domain";
import {
  hashInput,
  type CardImage,
  type CardInput,
  type ExtractContext,
  type ExtractionResult,
  type Extractor,
  type FieldDetail,
  type Provenance,
  type RunOptions,
} from "./pipeline.ts";
import type { DetailKey } from "./normalise/index.ts";

export { parseQr, type QrResult } from "@leadfair/badge-decode";
export * from "./pipeline.ts";
export { AdmissionGate, DeadlineError, systemClock, withDeadline, type Clock } from "./clock.ts";
export { SYSTEM_PROMPT, buildUserContent, detectInjection, sanitiseCardText } from "./prompt.ts";
export { CARD_SCHEMA, ModelCard, parseModelCard } from "./schema.ts";
export { fuzzyContains } from "./evidence.ts";
export * as normalise from "./normalise/index.ts";
export { DETAIL_KEYS, type DetailKey, type FieldValue } from "./normalise/index.ts";

/**
 * Mock answer for a text-only request (device OCR text sent ahead of the image): name from the
 * first two-word line, company from the line with a legal form, e-mail from the text. Deterministic,
 * so emulator runs with fixture cards show the card's own name (dev/test only, like the mock itself).
 */
function mockFromText(text: string): ContactFields {
  const lines = text
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out: ContactFields = {};
  const email = /[\w.+-]+@[\w-]+(\.[\w-]+)+/.exec(text)?.[0];
  if (email) out.email = email.toLowerCase();
  const company = lines.find((l) =>
    /\b(GmbH|AG|SE|KG|Ltd\.?|Limited|Inc\.?|LLC|plc|PLC|Corp\.?|SARL|SAS|S\.?p\.?A\.?|SpA|S\.?r\.?l\.?|S\.A\.|B\.V\.)\b/.test(
      l,
    ),
  );
  if (company) out.company = company;
  const name = lines.find(
    (l) =>
      l !== company &&
      /^(?:(?:Dr|Prof|Ing|Dipl\.-Ing)\.?\s+)*[A-ZÀ-Þ][\p{L}'’-]+(?:\s+[A-ZÀ-Þ][\p{L}'’-]+){1,2}$/u.test(l),
  );
  if (name) {
    const w = name.replace(/^(?:(?:Dr|Prof|Ing|Dipl\.-Ing)\.?\s+)+/, "").split(/\s+/);
    out.firstName = w.slice(0, -1).join(" ");
    out.lastName = w[w.length - 1]!;
  }
  return out;
}

/** Demo mode without a model: deterministic fake result so the flow can be shown offline. */
export class MockExtractor implements Extractor {
  private delayMs: number;
  constructor(delayMs = 400) {
    this.delayMs = delayMs;
  }
  extractCard(image: CardImage, ctx?: ExtractContext) {
    return this.extract({ image }, ctx);
  }
  async extract(input: CardInput, _ctx?: ExtractContext, _opts?: RunOptions): Promise<ExtractionResult> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    const fields: ContactFields =
      input.ocrText && !input.image
        ? mockFromText(input.ocrText)
        : {
            firstName: "Erika",
            lastName: "Mustermann",
            email: "erika.mustermann@maschinenbau.example",
            company: "Example Maschinenbau GmbH",
            jobTitle: "Leiterin Einkauf",
            phone: "+495111234567",
            city: "Hannover",
            country: "Germany",
          };
    const provenance: Provenance = { model: "mock", route: "mock", region: "none", promptVersion: "mock" };
    const detail: Partial<Record<DetailKey, FieldDetail>> = {};
    for (const [k, v] of Object.entries(fields))
      detail[k as DetailKey] = { value: v!, confidence: 0.99, inferred: false, issues: [], source: "fast", provenance };
    detail.legalForm = { value: "GmbH", confidence: 0.99, inferred: false, issues: [], source: "fast", provenance };
    return {
      fields,
      model: "mock",
      fallbackUsed: false,
      ms: this.delayMs,
      provenance,
      detail,
      extras: {
        emails: fields.email ? [fields.email] : [],
        phones: fields.phone ? [{ e164: fields.phone, type: "landline" }] : [],
      },
      needsReview: [],
      reviewReasons: [],
      flags: {
        legible: true,
        peopleCount: 1,
        injectionSuspected: false,
        kind: "business_card",
        script: "latin",
        language: "de",
      },
      authoritative: true,
      escalation: null,
      timings: { fastMs: this.delayMs, firstUsableMs: this.delayMs, totalMs: this.delayMs },
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0,
      calls: [],
      inputHash: hashInput(input),
    };
  }
}
