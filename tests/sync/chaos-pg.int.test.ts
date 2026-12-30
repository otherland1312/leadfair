// @relation(REQ-F-035, REQ-F-037, REQ-F-023, scope=file)
// Chaos variant against the REAL write path: the API's applyBatch on Postgres with RLS,
// graphile-worker running the badge lookup, the extraction backfill and the CRM push alongside.
// Three phones (two of one manager, one of an event manager) run the real capture-core over a
// faulty network (lost requests, lost responses, duplicates) and download through the real sync
// rules. Invariants: every created lead is on the server or parked on its phone; no unexpected
// refusal; every field holds its highest-HLC accepted device write unless only server fills
// touched it; queues drain.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { compareHlc, type MutationBatch, type MutationResponse } from "@leadfair/sync-core";
import { HttpError, UploadDeferred, parkedLeads, type SyncApi } from "@leadfair/capture-core";
import { harness, demoEvent, type Harness } from "../helpers/harness.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { simApp, type SimApp } from "../helpers/device.ts";

let h: Harness;
let syncDb: SyncSource;
before(async () => {
  h = await harness();
  syncDb = await openSyncSource();
});
after(async () => {
  await syncDb?.end();
  await h?.stop();
});

function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!,
  };
}

// @relation(REQ-F-035, REQ-F-037, scope=range_start)
test("chaos on the real API + Postgres + jobs: no lost lead, LWW holds, queues drain", async () => {
  const r = prng(4242);
  const W = await h.workspace("ChaosPg");
  await h.call("PUT", `/api/events/${W.eventId}/badge-provider`, {
    token: W.ownerToken,
    body: { provider: { provider: "fake" } },
  });
  const email = "mgr-chaos@chaos.test";
  await h.call("POST", "/api/members", {
    token: W.ownerToken,
    body: { email, role: "event_manager", eventScopes: [W.eventId] },
  });
  const manager = await h.login(email, false);
  const accepted = new Map<string, { id: string; patches: { path: string; value: unknown; hlc: string }[] }>();
  const created = new Set<string>();

  const phones: SimApp[] = [];
  for (const token of [W.ownerToken, W.ownerToken, manager]) {
    const app = await simApp(h, token, syncDb);
    const inner = app.uploader.api;
    const faulty: SyncApi = {
      async postMutations(batch: MutationBatch): Promise<MutationResponse> {
        if (r.next() < 0.12) throw new Error("request lost");
        const res = await inner.postMutations(batch);
        for (const a of res.applied) {
          const m = batch.mutations.find((x) => x.mutation_id === a.mutation_id);
          if (m && !accepted.has(m.mutation_id)) accepted.set(m.mutation_id, { id: m.id, patches: m.patches });
        }
        if (r.next() < 0.12) await inner.postMutations(batch).catch(() => {}); // duplicate delivery
        if (r.next() < 0.12) throw new HttpError(502, "response lost");
        return res;
      },
    };
    (app.uploader as unknown as { api: SyncApi }).api = faulty;
    phones.push(app);
  }

  for (let i = 0; i < 90; i++) {
    const p = r.pick(phones);
    const local = await p.repo.list(W.eventId);
    const a = r.next();
    if (a < 0.3 || !local.length) {
      const kind = r.pick(["manual", "badge", "card"] as const);
      const id = await p.repo.create({
        eventId: W.eventId,
        source: kind,
        capturedBy: "chaos",
        ...(kind === "badge" ? { rawQr: r.pick(["LC-1001", "LC-1002", "LC-1003", `NOPE-${i}`]) } : {}),
        ...(kind === "card"
          ? { cardImage: "data:image/png;base64,iVBORw0KGgo=" }
          : { contact: { lastName: `P${i}`, company: "Chaos AG" } }),
      });
      created.add(id);
    } else {
      const t = r.pick(local);
      if (a < 0.55) await p.repo.updateContact(t.id, { [r.pick(["email", "city", "jobTitle"])]: `v${i}@x.de` });
      else if (a < 0.75)
        await p.repo.setAnswer(
          t.id,
          r.pick(["interest", "followup", "timeline"]),
          r.pick([["Drives"], "Offer", "< 3 months", "Call"]),
        );
      else if (a < 0.9) {
        await p.repo.setAnswer(t.id, "interest", ["Sensors"]);
        await p.repo.setAnswer(t.id, "followup", "Visit");
        await p.repo.complete(t.id, demoEvent.questionnaire);
      } else await p.repo.setNotes(t.id, `note ${i}`);
    }
    for (const x of phones) {
      if (r.next() < 0.5)
        await x.uploader.uploadOnce().catch((e) => {
          if (!(e instanceof UploadDeferred)) throw e;
        });
      if (r.next() < 0.25) await x.download();
    }
  }
  // heal: drain everything, let the jobs settle, download
  for (let round = 0; round < 30; round++) {
    let pending = 0;
    for (const x of phones) {
      (x.uploader as unknown as { api: SyncApi }).api = {
        postMutations: async (b) => {
          const res = await h.call("POST", "/api/sync/mutations", {
            token: x === phones[2] ? manager : W.ownerToken,
            body: b,
          });
          if (res.status !== 200) throw new HttpError(res.status, res.text);
          for (const a of res.json.applied) {
            const m = b.mutations.find((y) => y.mutation_id === a.mutation_id);
            if (m && !accepted.has(m.mutation_id)) accepted.set(m.mutation_id, { id: m.id, patches: m.patches });
          }
          return res.json;
        },
      };
      await x.uploader.drain().catch((e) => {
        if (!(e instanceof UploadDeferred)) throw e;
      });
      pending += x.db.queueLength();
    }
    if (!pending) break;
    await new Promise((res) => setTimeout(res, 300));
  }
  for (const x of phones) assert.equal(x.db.queueLength(), 0, "queue drained");
  await h.until(
    async () =>
      (
        await h.db.read(W.tenantId, (q) =>
          q.query("select count(*)::int as n from badge_scan where status = 'pending'"),
        )
      ).rows[0].n === 0,
    30_000,
  );
  for (const x of phones) assert.ok(await x.download());

  const server = new Map(
    (
      await h.db.read(W.tenantId, (q) =>
        q.query("select id, contact, answers, notes, field_hlc from lead where tenant_id = $1", [W.tenantId]),
      )
    ).rows.map((row) => [row.id, row]),
  );
  // 1: no lost lead
  for (const id of created) {
    const parked = (await Promise.all(phones.map((p) => parkedLeads(p.repo)))).flat().some((x) => x.leadId === id);
    assert.ok(server.has(id) || parked, `lead ${id} lost`);
  }
  // no unexpected refusals
  for (const x of phones) {
    const issues = await x.db.getAll<{ code: string; reason: string }>("SELECT code, reason FROM sync_issues");
    assert.deepEqual(
      issues.map((i) => i.code),
      [],
      `unexpected refusals: ${JSON.stringify(issues)}`,
    );
  }
  // 4: LWW over accepted device writes (server fills carry lower stamps, so the device max wins)
  const best = new Map<string, { hlc: string; value: unknown }>();
  for (const m of accepted.values()) {
    for (const p of m.patches) {
      if (!p.path.startsWith("contact.") && !p.path.startsWith("answers.") && p.path !== "notes") continue;
      const k = `${m.id}|${p.path}`;
      const cur = best.get(k);
      if (!cur || compareHlc(p.hlc, cur.hlc) > 0) best.set(k, { hlc: p.hlc, value: p.value });
    }
  }
  assert.ok(best.size > 50, `enough writes exercised (${best.size})`);
  for (const [k, w] of best) {
    const [id, path] = k.split("|") as [string, string];
    const row = server.get(id)!;
    assert.equal(row.field_hlc[path], w.hlc, `${k}: stored clock is the highest accepted HLC`);
    const v = path.startsWith("contact.")
      ? row.contact[path.slice(8)]
      : path.startsWith("answers.")
        ? row.answers[path.slice(8)]
        : row.notes;
    assert.deepEqual(v ?? null, w.value ?? null, `${k}: stored value is the highest-HLC write`);
  }
  for (const x of phones) x.close();
});
// @relation(REQ-F-035, REQ-F-037, scope=range_end)
