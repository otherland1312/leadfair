// @relation(US-352-AC2, scope=file)
// The fair cost of an event. The event manager enters the total in EUR, or splits it into lines;
// with lines the total is their sum (the API computes it, the database checks it: migration 0840). Amounts travel
// as euros with at most two decimals and are stored as integer cents (no float arithmetic on money).
import { z } from "zod";

export const COST_LINES = ["standSpace", "standBuild", "travel", "staff", "other"] as const;
export type CostLine = (typeof COST_LINES)[number];
export const COST_COLUMN: Record<CostLine, string> = {
  standSpace: "stand_space_cents",
  standBuild: "stand_build_cents",
  travel: "travel_cents",
  staff: "staff_cents",
  other: "other_cents",
};

/** 100 million euros: far above any fair budget, far below bigint trouble */
export const MAX_EUR = 100_000_000;
const Euro = z
  .number()
  .finite()
  .min(0)
  .max(MAX_EUR)
  .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, { message: "at most two decimals" });

export const EventCostBody = z
  .object({
    /** the total in EUR; ignored (must match or be omitted) when lines are given */
    total: Euro.nullable().optional(),
    /** optional split; a missing or null line counts as 0 in the sum */
    lines: z
      .object({
        standSpace: Euro.nullable().optional(),
        standBuild: Euro.nullable().optional(),
        travel: Euro.nullable().optional(),
        staff: Euro.nullable().optional(),
        other: Euro.nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    /** optimistic concurrency: the version the form was opened with; another editor's save in between -> 409 */
    version: z.number().int().min(1).optional(),
  })
  .strict();
export type EventCostBody = z.infer<typeof EventCostBody>;

export interface EventCost {
  currency: "EUR";
  totalCents: number;
  /** null: the total was entered without a split */
  lines: Record<CostLine, number | null> | null;
  version: number;
  updatedAt: string;
}

export const toCents = (eur: number) => Math.round(eur * 100);

/**
 * The stored shape of a cost entry, or an error key. Lines win: with at least one line the total is their sum
 * (a total sent together with lines must equal that sum, otherwise the request is refused, so nothing is lost silently).
 * Neither total nor lines: null (remove the cost).
 */
export type CostError = "cost_total_mismatch" | "cost_too_large" | "cost_zero";
export function normalizeCost(
  b: EventCostBody,
):
  | { ok: true; cost: { totalCents: number; lines: Record<CostLine, number | null> | null } | null }
  | { ok: false; error: CostError } {
  const given = b.lines ? COST_LINES.filter((k) => b.lines![k] !== undefined && b.lines![k] !== null) : [];
  if (given.length) {
    const lines = Object.fromEntries(
      COST_LINES.map((k) => [k, b.lines![k] === undefined || b.lines![k] === null ? null : toCents(b.lines![k]!)]),
    ) as Record<CostLine, number | null>;
    const sum = COST_LINES.reduce((s, k) => s + (lines[k] ?? 0), 0);
    if (b.total !== undefined && b.total !== null && toCents(b.total) !== sum)
      return { ok: false, error: "cost_total_mismatch" };
    // each line is within MAX_EUR, the sum must be too (the database caps the total; no 500)
    if (sum > MAX_EUR * 100) return { ok: false, error: "cost_too_large" };
    // a cost of 0 would print "cost per lead 0.00" in the board document
    if (sum === 0) return { ok: false, error: "cost_zero" };
    return { ok: true, cost: { totalCents: sum, lines } };
  }
  if (b.total === undefined || b.total === null) return { ok: true, cost: null };
  if (toCents(b.total) === 0) return { ok: false, error: "cost_zero" };
  return { ok: true, cost: { totalCents: toCents(b.total), lines: null } };
}

export const COST_ERROR_MESSAGE: Record<CostError, string> = {
  cost_total_mismatch: "the total must equal the sum of the lines (or leave the total out)",
  cost_too_large: `the total must not exceed ${MAX_EUR} EUR`,
  cost_zero: "a fair cost of 0 is not a cost: remove the cost instead",
};

export function costOfRow(r: Record<string, any> | undefined | null): EventCost | null {
  if (!r) return null;
  const lines = Object.fromEntries(
    COST_LINES.map((k) => [
      k,
      r[COST_COLUMN[k]] === null || r[COST_COLUMN[k]] === undefined ? null : Number(r[COST_COLUMN[k]]),
    ]),
  ) as Record<CostLine, number | null>;
  const split = COST_LINES.some((k) => lines[k] !== null);
  return {
    currency: "EUR",
    totalCents: Number(r.total_cents),
    lines: split ? lines : null,
    version: r.version,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}
