// @relation(US-242, scope=file)
// Who parked a change, and what the booth is told. `sync_issues` holds two kinds of rows:
// - the server's judgement: a permanent rejection of a mutation (code = the server's code, `http_4xx` for a whole
//   request, `dropped:*` for one refused patch). Only these read "Server refused this change: …" and count as refused.
// - the phone's own parking, never seen by the server: `held` (the person's session ended with a 401; reason = that
//   person's label), and `network` (reserved: the uploader defers on network errors and parks nothing
//   today). Older app versions parked a signed-out person's 401 as `http_403` with a reason of their own making.
//   These say the real reason, count as "on this phone", and go out again by themselves: `held` after that person
//   signs in again (releaseHeld), `network` on the next session check with a connection.
// Pure: unit-tested (issues.test.ts).
import type { StatusInputs } from "@leadfair/capture-core";

export type IssueOrigin = "server" | "signin" | "network";
export interface IssueRow {
  lead_id: string;
  code: string;
  reason: string;
}

/** Reasons the app itself wrote for a 401 of a signed-out person in older versions (queue.ts). */
const LEGACY_AUTH = new Set(["session of the signed-out person ended", "no session for the signed-out person"]);

export function issueOrigin(code: string, reason: string): IssueOrigin {
  if (code === "held") return "signin";
  if (code === "network") return "network";
  if (code === "http_403" && LEGACY_AUTH.has(reason)) return "signin";
  return "server";
}

/** The reason line of a row: message key + params (lead.*.ts "reason.*"). */
export function issueReason(
  i: IssueRow,
  currentLabel: string,
): {
  key: "reason.rejected" | "reason.signin" | "reason.signinOther" | "reason.waiting";
  params?: Record<string, string>;
} {
  const o = issueOrigin(i.code, i.reason);
  if (o === "network") return { key: "reason.waiting" };
  if (o === "signin") {
    const owner = i.code === "held" ? i.reason : "";
    return owner && currentLabel && owner !== currentLabel
      ? { key: "reason.signinOther", params: { name: owner } }
      : { key: "reason.signin" };
  }
  return { key: "reason.rejected", params: { reason: i.reason } };
}

export interface SyncSets extends StatusInputs {
  /** the server's rejections only */
  issueRows: IssueRow[];
  /** lead id -> the phone's own parking (its latest row): shown as on this phone with the real reason */
  parkedHere: Map<string, IssueRow>;
}

/**
 * Status inputs for the list: a lead the phone parked by itself is "on this phone" (pending), not an error; a lead
 * the server refused is an error. A lead with both shows the refusal (the booth has to act on it).
 */
export function syncSetsOf(
  pending: readonly { id: string }[],
  issues: readonly IssueRow[],
  uploading: Set<string>,
): SyncSets {
  const issueRows = issues.filter((i) => issueOrigin(i.code, i.reason) === "server");
  const refused = new Set(issueRows.map((i) => i.lead_id));
  const parkedHere = new Map<string, IssueRow>();
  for (const i of issues)
    if (!refused.has(i.lead_id) && issueOrigin(i.code, i.reason) !== "server") parkedHere.set(i.lead_id, i);
  return {
    pending: new Set([...pending.map((p) => p.id), ...parkedHere.keys()]),
    uploading,
    issues: refused,
    issueRows,
    parkedHere,
  };
}

// @relation(US-331-AC3, scope=range_start)
/** lead id -> why the phone itself holds it back (for the verdict). */
export function parkedCauses(issues: readonly IssueRow[]): Map<string, "signin" | "network"> {
  const out = new Map<string, "signin" | "network">();
  const refused = new Set(issues.filter((i) => issueOrigin(i.code, i.reason) === "server").map((i) => i.lead_id));
  for (const i of issues) {
    const o = issueOrigin(i.code, i.reason);
    if (o !== "server" && !refused.has(i.lead_id) && out.get(i.lead_id) !== "signin") out.set(i.lead_id, o);
  }
  return out;
}
// @relation(US-331-AC3, scope=range_end)
