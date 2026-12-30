// @relation(US-248-AC4, US-248-AC5, scope=file)
// A member's Teams address. Stored per membership: teams_address (set by the member or an
// admin) or null = the sign-in e-mail (default); teams_address_off = no Teams address at all. One SQL expression,
// used by GET /api/sync/team-members (the phones' Teams links), the console and the key-account @mention.
import { z } from "zod";

/** e-mail / UPN form (also the DB check in 0820) */
export const TEAMS_ADDRESS_RE = /^[^\s@<>"(),;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** SQL: the effective Teams address of membership `m` joined with app_user `u` */
export const TEAMS_ADDRESS_SQL = String.raw`(case when m.teams_address_off then null else coalesce(m.teams_address, case when u.email ~ '^[^\s@<>"(),;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' then lower(u.email) end) end)`;

/**
 * PUT body: a string sets the address; null goes back to the sign-in e-mail; false = no Teams address.
 * The address is normalised to lower case (Teams addresses are case-insensitive).
 */
export const TeamsAddressBody = z
  .object({
    teamsAddress: z.union([
      z.literal(false),
      z.null(),
      z
        .string()
        .trim()
        .toLowerCase()
        .max(254)
        .regex(TEAMS_ADDRESS_RE, "an e-mail address or user principal name, e.g. jonas.weber@kessler.example"),
    ]),
  })
  .strict();

export type TeamsAddressMode = "default" | "custom" | "off";
export const addressMode = (r: { teams_address: string | null; teams_address_off: boolean }): TeamsAddressMode =>
  r.teams_address_off ? "off" : r.teams_address ? "custom" : "default";

/** "Jonas Weber" -> "Jonas"; "jonas.weber@kessler.example" -> "Jonas"; null when nothing usable */
export function firstNameOf(displayName: string | null | undefined, email?: string | null): string | null {
  const d = (displayName ?? "").trim();
  if (d && !d.includes("@")) return d.split(/\s+/)[0]!;
  const local = (d.includes("@") ? d : (email ?? "")).split("@")[0] ?? "";
  const w = local.split(/[._-]+/).find((x) => /[A-Za-zÀ-ž]/.test(x));
  return w ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : null;
}

/** "Jonas Weber" or, without a display name, "Jonas" from the e-mail */
export const nameOf = (displayName: string | null | undefined, email?: string | null): string | null =>
  displayName?.trim() && !displayName.includes("@") ? displayName.trim() : firstNameOf(displayName, email);

/** move the sign-in defaults of one domain to the Teams (UPN) domain */
const Domain = z
  .string()
  .trim()
  .toLowerCase()
  .max(200)
  .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "a domain, e.g. kessler.onmicrosoft.com");
export const ReplaceDomainBody = z.object({ from: Domain, to: Domain }).strict();
