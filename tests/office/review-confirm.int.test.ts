// @relation(US-222-AC2, scope=file)
// A field the booth confirms on the phone is checked: the hold of the lead
// loses that reason, and the review-queue item goes when nothing else waits (card-level reasons stay).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MockExtractor, type CardInput, type ExtractionResult } from "@leadfair/extraction";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice, deviceFor } from "../helpers/sync.ts";

/** the mock card, unsure about the job title (a backfill run: nobody looked at it yet) */
class UnsureExtractor extends MockExtractor {
  override async extract(input: CardInput): Promise<ExtractionResult> {
    const r = await super.extract(input);
    return { ...r, needsReview: ["jobTitle"] };
  }
}

let h: Harness;
before(async () => {
  h = await harness({ extractor: new UnsureExtractor() });
});
after(() => h?.stop());

const PNG = "data:image/png;base64,iVBORw0KGgo=";

// @relation(US-222-AC2, scope=range_start)
test("confirming the unsure field on the phone clears the mark's review reason and the review-queue item; the lead goes to the CRM", async () => {
  const ws = await h.workspace("Confirm");
  const id = randomUUID();
  const put = await h.call("PUT", `/api/leads/${id}`, {
    token: ws.deviceKey,
    body: h.lead(ws.eventId, { id, source: "card", contact: {}, cardImage: PNG }),
  });
  assert.equal(put.status, 200, put.text);
  const row = async () =>
    (await h.db.read(ws.tenantId, (q) => q.query("select status, review_reasons from lead where id = $1", [id])))
      .rows[0];
  await h.until(async () => (await row())?.status === "needs_review", 20_000);
  const reasons = (await row()).review_reasons as string[];
  assert.ok(reasons.includes("review:jobTitle"), JSON.stringify(reasons));
  const queued = async () =>
    (
      (await h.call("GET", "/api/office/review/low-confidence", { token: ws.ownerToken })).json.items as {
        leadId: string;
      }[]
    ).some((x) => x.leadId === id);
  assert.equal(await queued(), true, "in the review queue");
  // the booth taps "Use" / confirms each marked field on the phone: device writes of those fields
  const d = new TestDevice(deviceFor(ws.ownerToken));
  const lead = (await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).json;
  const marked = reasons.filter((r) => r.startsWith("review:")).map((r) => r.slice(7));
  const first = await d.send(h, ws.ownerToken, [
    d.edit(id, { [`contact.${marked[0]}`]: lead.contact?.[marked[0]!] ?? "Einkauf" }),
  ]);
  assert.equal(first.status, 200, first.text);
  if (marked.length > 1) {
    const r = await row();
    assert.ok(
      !(r.review_reasons as string[]).includes(`review:${marked[0]}`),
      "the confirmed field is no longer a reason",
    );
    assert.equal(await queued(), true, "other unsure fields still wait");
    assert.equal(
      (
        await d.send(h, ws.ownerToken, [
          d.edit(id, Object.fromEntries(marked.slice(1).map((f) => [`contact.${f}`, lead.contact?.[f] ?? "x"]))),
        ])
      ).status,
      200,
    );
  }
  await h.until(async () => (await row())?.status !== "needs_review", 20_000);
  assert.equal(await queued(), false, "the review-queue item is gone");
  await h.until(
    async () =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select status from lead_sync where lead_id = $1 and target = 'crm'", [id]),
        )
      ).rows[0]?.status === "synced",
    20_000,
  );
});
// @relation(US-222-AC2, scope=range_end)

// @relation(US-222-AC2, scope=range_start)
test("a card-level reason (unreadable card) is not cleared by a field confirmation", async () => {
  const { confirmedOnDevice, holdReasons } = await import("../../apps/api/src/jobs/pipeline.ts");
  const run = { trigger: "backfill" as const, needsReview: ["jobTitle"], reviewReasons: ["not_legible"] };
  const clocks: Record<string, string> = { "contact.jobTitle": "001732888888888.000000.dabc" };
  const left = holdReasons(run).filter(
    (r) => !(r.startsWith("review:") && confirmedOnDevice(clocks[`contact.${r.slice(7)}`])),
  );
  assert.deepEqual(left, ["not_legible"]);
  assert.equal(
    confirmedOnDevice("001732888888888.000000.server"),
    false,
    "an extraction / server write is not a confirmation",
  );
});
// @relation(US-222-AC2, scope=range_end)
