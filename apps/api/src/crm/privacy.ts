// CRM tables in the personal-data inventory (SPEC-24; merged into privacy/pii.ts like the sync plan).
export const CRM_SYNC_PII_PLAN: Record<string, { class: "subject" | "pseudonymous" | "staff" | "none"; how: string }> =
  {
    crm_incident: { class: "none", how: "CRM outage incidents: cause, times, counts" },
    crm_health: { class: "none", how: "failure streak per CRM integration" },
    crm_written: {
      class: "pseudonymous",
      how: "hash per CRM record and field of the value we wrote (US-205b guard); deleted with the conversation (erasure trigger)",
    },
    routing_rule: {
      class: "none",
      how: "territory rules: key-account company names / domains, postal code ranges, countries -> member",
    },
    owner_digest: { class: "staff", how: "one row per owner and day a digest went out (member id, count)" },
  };
