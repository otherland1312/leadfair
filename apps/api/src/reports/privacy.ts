// PII inventory line of the report tables (migration 0840), merged into privacy/pii.ts like the other packages' maps.
export const REPORT_PII_PLAN: Record<string, { class: "staff" | "none" | "pseudonymous"; how: string }> = {
  event_cost: {
    class: "staff",
    how: "the fair cost of an event in cents (total, lines) and the member who entered it (US-352); no visitor data",
  },
};
