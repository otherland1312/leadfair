// @relation(REQ-F-090, scope=file)
// Plan catalogue (SPEC-22, ADR-017: "pricing experiments are config changes"). Prices are not
// fixed yet, so every number here is a placeholder and the whole catalogue is configurable:
//   BILLING_CATALOGUE       JSON (same shape as DEFAULT_CATALOGUE), or
//   BILLING_CATALOGUE_FILE  path to such a JSON file.
// plans differ only in capacity (staff, devices, seats, dates). Every plan includes every
// shipped feature (capture, scoring, dedupe, CRM connector, API, webhooks, follow-up); there is no
// feature flag in a plan and no add-on SKU, and the schema below has no field for one.
import { readFileSync } from "node:fs";
import { z } from "zod";

const Name = z.object({ en: z.string().min(1).max(80), de: z.string().min(1).max(80) });

export const EventPassPlan = z
  .object({
    kind: z.literal("event_pass"),
    name: Name,
    /** one-off price per event, minor units (cents) */
    amountCents: z.number().int().min(0).max(10_000_000),
    staffLimit: z.number().int().min(1).max(10_000),
    deviceLimit: z.number().int().min(1).max(10_000),
    // @relation(REQ-F-091, scope=range_start)
    /** pass stays valid this many days after the event's end date: late uploads of leads captured on the paid days */
    graceDays: z.number().int().min(0).max(90),
    // @relation(REQ-F-091, scope=range_end)
    /** one pass covers at most this many calendar days of one event */
    maxEventDays: z.number().int().min(1).max(31).default(7),
    /** captures this many days before the first event day count too (booth set-up, pre-show meetings) */
    leadInDays: z.number().int().min(0).max(7).default(1),
  })
  .strict();
export const PoolPlan = z
  .object({
    kind: z.enum(["seat_pool", "device_pool"]),
    name: Name,
    /** monthly price per seat / concurrent device, minor units */
    amountCentsPerUnit: z.number().int().min(0).max(1_000_000),
    interval: z.literal("month"),
    maxUnits: z.number().int().min(1).max(10_000),
  })
  .strict();
export const Plan = z.discriminatedUnion("kind", [EventPassPlan, PoolPlan]);
export type Plan = z.infer<typeof Plan>;

export const Catalogue = z
  .object({
    currency: z.string().regex(/^[a-z]{3}$/),
    /** CRM pushes per TENANT before anything is bought (the setup wizard's test lead) */
    trialCrmLeads: z.number().int().min(0).max(1000),
    /** the allowance is for the tenant's lifetime, or renews every calendar month (UTC) */
    trialPeriod: z.enum(["lifetime", "month"]).default("lifetime"),
    /** follow-up e-mail limits */
    followUp: z
      .object({
        dailyCapPerTenant: z.number().int().min(1).max(100_000).default(200),
        perRecipientPer24h: z.number().int().min(1).max(20).default(3),
      })
      .strict()
      .default({ dailyCapPerTenant: 200, perRecipientPer24h: 3 }),
    plans: z.record(z.string().regex(/^[a-z0-9_-]{1,64}$/), Plan),
  })
  .strict()
  .refine(
    (c) => Object.values(c.plans).some((p) => p.kind === "event_pass"),
    "the event pass is the primary licence: at least one event_pass plan is required",
  );
export type Catalogue = z.infer<typeof Catalogue>;

/** Placeholder prices for the hosted edition; an operator sets its own catalogue. */
export const DEFAULT_CATALOGUE: Catalogue = {
  currency: "eur",
  trialCrmLeads: 10,
  trialPeriod: "lifetime",
  followUp: { dailyCapPerTenant: 200, perRecipientPer24h: 3 },
  plans: {
    event_s: {
      kind: "event_pass",
      name: { en: "Event pass S", de: "Event-Pass S" },
      amountCents: 49_000,
      staffLimit: 5,
      deviceLimit: 5,
      graceDays: 14,
      maxEventDays: 7,
      leadInDays: 1,
    },
    event_m: {
      kind: "event_pass",
      name: { en: "Event pass M", de: "Event-Pass M" },
      amountCents: 89_000,
      staffLimit: 15,
      deviceLimit: 15,
      graceDays: 14,
      maxEventDays: 7,
      leadInDays: 1,
    },
    event_l: {
      kind: "event_pass",
      name: { en: "Event pass L", de: "Event-Pass L" },
      amountCents: 149_000,
      staffLimit: 40,
      deviceLimit: 40,
      graceDays: 14,
      maxEventDays: 7,
      leadInDays: 1,
    },
    seats: {
      kind: "seat_pool",
      name: { en: "Seat pool (monthly)", de: "Platz-Pool (monatlich)" },
      amountCentsPerUnit: 2_900,
      interval: "month",
      maxUnits: 500,
    },
    devices: {
      kind: "device_pool",
      name: { en: "Concurrent devices (monthly)", de: "Gleichzeitige Geräte (monatlich)" },
      amountCentsPerUnit: 1_900,
      interval: "month",
      maxUnits: 500,
    },
  },
};

export function loadCatalogue(env: NodeJS.ProcessEnv = process.env): Catalogue {
  const raw =
    env.BILLING_CATALOGUE ?? (env.BILLING_CATALOGUE_FILE ? readFileSync(env.BILLING_CATALOGUE_FILE, "utf8") : null);
  if (!raw) return DEFAULT_CATALOGUE;
  const r = Catalogue.safeParse(JSON.parse(raw));
  if (!r.success)
    throw new Error(
      `BILLING_CATALOGUE is invalid: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return r.data;
}

/** Price of a plan for a quantity (pools: seats/devices; passes: 1). */
export function priceOf(plan: Plan, quantity = 1): number {
  return plan.kind === "event_pass" ? plan.amountCents : plan.amountCentsPerUnit * quantity;
}

/** The public view of the catalogue (pricing page, console). */
export function publicCatalogue(c: Catalogue) {
  return {
    currency: c.currency,
    trialCrmLeads: c.trialCrmLeads,
    plans: Object.entries(c.plans).map(([key, p]) => ({ key, ...p })),
    includes: INCLUDED_FEATURES,
  };
}

// @relation(REQ-F-090, scope=range_start)
/** What every plan includes. Listed for the price page; nothing here is sold separately. */
export const INCLUDED_FEATURES = [
  "capture",
  "offline",
  "questionnaire",
  "scoring",
  "dedupe",
  "crm_connector",
  "exports",
  "api",
  "webhooks",
  "follow_up",
  "analytics",
] as const;
// @relation(REQ-F-090, scope=range_end)
