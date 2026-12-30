// @relation(US-229-AC2, scope=file)
// Key-account rule, per event, set by the event manager in the console (pages/key-accounts.tsx):
//   owned  every matched customer account with an owner (default)
//   field  a CRM field condition: the account's field equals a value (HubSpot company property `type`, Salesforce
//          Account.Type, or any other field name of the CRM)
//   list   an uploaded account list: company names and/or domains
// Every mode also needs an owner (the alert goes to the owner). `alertsEnabled` switches the alert off for the event.
import type { Queryable } from "@leadfair/db";
import { er, type CrmAccount } from "@leadfair/connector-sdk";

export interface KeyAccountRule {
  mode: "owned" | "field" | "list";
  fieldName: string | null;
  fieldValue: string | null;
  listDomains: string[];
  listNames: string[];
  /** the uploaded list as typed (the console shows and edits it) */
  listLines: string[];
  alertsEnabled: boolean;
  /** false = the default rule (nothing stored for the event) */
  stored: boolean;
}

export const DEFAULT_RULE: KeyAccountRule = {
  mode: "owned",
  fieldName: null,
  fieldValue: null,
  listDomains: [],
  listNames: [],
  listLines: [],
  alertsEnabled: true,
  stored: false,
};

export async function loadRule(q: Queryable, tenantId: string, eventId: string): Promise<KeyAccountRule> {
  const r = (
    await q.query("select * from key_account_rule where tenant_id = $1 and event_id = $2", [tenantId, eventId])
  ).rows[0];
  if (!r) return DEFAULT_RULE;
  return {
    mode: r.mode,
    fieldName: r.field_name,
    fieldValue: r.field_value,
    listDomains: r.list_domains ?? [],
    listNames: r.list_names ?? [],
    listLines: r.list_lines ?? [],
    alertsEnabled: r.alerts_enabled,
    stored: true,
  };
}

/** "Müller GmbH", "Müller GmbH;mueller.de", "mueller.de" -> names (normalised) and domains */
export function parseAccountList(lines: readonly string[]): { names: string[]; domains: string[] } {
  const names = new Set<string>();
  const domains = new Set<string>();
  for (const raw of lines) {
    for (const part of raw
      .split(/[;,\t]/)
      .map((x) => x.trim())
      .filter(Boolean)) {
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(part) && !/\s/.test(part)) domains.add(er.domainOf(part));
      else {
        const n = er.normCompany(part);
        if (n) names.add(n);
      }
    }
  }
  return { names: [...names].slice(0, 5000), domains: [...domains].slice(0, 5000) };
}

/** extra CRM fields the rule needs on each account */
export const ruleFields = (r: KeyAccountRule): string[] => (r.mode === "field" && r.fieldName ? [r.fieldName] : []);

export function isKeyAccount(
  r: KeyAccountRule,
  a: Pick<CrmAccount, "name" | "domain" | "ownerId" | "fields">,
): boolean {
  if (!a.ownerId) return false;
  if (r.mode === "owned") return true;
  if (r.mode === "field")
    return (
      r.fieldName !== null &&
      r.fieldValue !== null &&
      String(a.fields?.[r.fieldName] ?? "")
        .trim()
        .toLowerCase() === r.fieldValue.trim().toLowerCase()
    );
  return (!!a.domain && r.listDomains.includes(a.domain)) || r.listNames.includes(er.normCompany(a.name));
}
