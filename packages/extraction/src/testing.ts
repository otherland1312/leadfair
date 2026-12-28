// Test helpers shared by the extraction unit tests, the burst load-shape test and the eval's
// hand-written replay fixtures: build model-output JSON in the card-extract-v2 schema.
import type { ModelCard } from "./schema.ts";
import { SINGLE_FIELDS, type SingleField } from "./schema.ts";

export interface CardSpec {
  fields?: Partial<Record<SingleField, string | { value: string; confidence?: number; evidence?: string }>>;
  emails?: (string | { value: string; confidence?: number })[];
  phones?: { value: string; type?: "mobile" | "landline" | "fax" | "other"; confidence?: number }[];
  legible?: boolean;
  kind?: ModelCard["kind"];
  people?: number;
  script?: ModelCard["script"];
  language?: string | null;
  suspicious?: boolean;
  /** default confidence for values without their own */
  confidence?: number;
}

export function modelCard(s: CardSpec): ModelCard {
  const c = s.confidence ?? 0.97;
  const fields = Object.fromEntries(
    SINGLE_FIELDS.map((k) => {
      const v = s.fields?.[k];
      if (v === undefined) return [k, { value: null, confidence: 0, evidence: null }];
      const o = typeof v === "string" ? { value: v } : v;
      return [k, { value: o.value, confidence: o.confidence ?? c, evidence: o.evidence ?? o.value }];
    }),
  ) as ModelCard["fields"];
  return {
    legible: s.legible ?? true,
    kind: s.kind ?? "business_card",
    people_count: s.people ?? 1,
    script: s.script ?? "latin",
    language: s.language === undefined ? "de" : s.language,
    suspicious_instructions: s.suspicious ?? false,
    fields,
    emails: (s.emails ?? []).map((e) =>
      typeof e === "string"
        ? { value: e, confidence: c, evidence: e }
        : { value: e.value, confidence: e.confidence ?? c, evidence: e.value },
    ),
    phones: (s.phones ?? []).map((p) => ({
      value: p.value,
      type: p.type ?? "landline",
      confidence: p.confidence ?? c,
      evidence: p.value,
    })),
  };
}

export const modelCardJson = (s: CardSpec) => JSON.stringify(modelCard(s));
