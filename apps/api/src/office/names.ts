// @relation(US-301-AC2, scope=file)
// People by name, never by device key or e-mail.
// Pure helpers, shared by the grid, the lead page and the tests.

/** "jonas.weber@kessler.example" -> "Jonas Weber" (only used when a member has no display name) */
export function nameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? "";
  const parts = local
    .replace(/\+.*$/, "")
    .split(/[._-]+/)
    .filter((p) => p && !/^\d+$/.test(p));
  if (!parts.length) return "";
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join(" ");
}

export interface CapturedByRow {
  captured_by_principal: string | null;
  member_display_name?: string | null;
  member_email?: string | null;
  key_name?: string | null;
}

/**
 * The capturer as people read it: a member's display name (else a name made from the e-mail's local part),
 * a shared device as "Shared phone · <key name>". Never the key itself, an id or an e-mail address.
 */
export function capturedByName(r: CapturedByRow): { kind: "member" | "device" | "unknown"; name: string | null } {
  const ref = r.captured_by_principal ?? "";
  if (ref.startsWith("user:")) {
    const n = r.member_display_name?.trim() || (r.member_email ? nameFromEmail(r.member_email) : "");
    return { kind: "member", name: n || null };
  }
  if (ref.startsWith("apikey:"))
    return {
      kind: "device",
      name: r.key_name?.trim() && !/^lfk_/.test(r.key_name) ? r.key_name.trim().slice(0, 80) : null,
    };
  return { kind: "unknown", name: null };
}

/** SQL fragment: joins giving member_display_name, member_email, key_name for lead alias `l` */
export const CAPTURER_JOINS = `left join app_user cu on l.captured_by_principal = 'user:' || cu.id::text
  left join api_key ck on ck.tenant_id = l.tenant_id and l.captured_by_principal = 'apikey:' || ck.id::text`;
export const CAPTURER_COLS = "cu.display_name as member_display_name, cu.email as member_email, ck.name as key_name";
