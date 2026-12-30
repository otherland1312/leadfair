// PII inventory line of the report tables (migration 0840), merged into privacy/pii.ts like the other packages' maps.
export const REPORT_PII_PLAN: Record<string, { class: "staff" | "none" | "pseudonymous"; how: string }> = {
  event_cost: {
    class: "staff",
    // @relation(US-352, scope=range_start)
    how: "the fair cost of an event in cents (total, lines) and the member who entered it; no visitor data",
    // @relation(US-352, scope=range_end)
  },
};
