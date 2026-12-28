// Writes that bypass the device write path (web capture PUT /api/leads/:id) still stamp the
// field clocks and the server score, so a later device edit is ordered against them (ADR-003).
import type { Tx } from "@leadfair/db";
import type { Lead, Questionnaire } from "@leadfair/domain";
import { score } from "@leadfair/questionnaire-engine";
import { flattenLead } from "@leadfair/sync-core";
import { stampAbove } from "./clock.ts";

export async function stampServerWrite(
  tx: Tx,
  lead: Lead,
  previous: Lead | undefined,
  ev: { questionnaire: Questionnaire; questionnaireVersionId: string },
) {
  const now = flattenLead({ ...lead, status: "draft" });
  const before = previous ? flattenLead({ ...previous, status: "draft" }) : {};
  const changed = [...new Set([...Object.keys(now), ...Object.keys(before)])].filter(
    (k) => k !== "status" && JSON.stringify(now[k] ?? null) !== JSON.stringify(before[k] ?? null),
  );
  const row = (await tx.q("select field_hlc from lead where tenant_id = $1 and id = $2", [tx.ctx.tenantId, lead.id]))
    .rows[0];
  const stamp = stampAbove(row?.field_hlc ?? {});
  const stamps = Object.fromEntries(changed.map((k) => [k, stamp]));
  await tx.q(
    "update lead set field_hlc = field_hlc || $3::jsonb, score = $4, score_version = $5 where tenant_id = $1 and id = $2",
    [tx.ctx.tenantId, lead.id, JSON.stringify(stamps), score(ev.questionnaire, lead).score, ev.questionnaireVersionId],
  );
}
