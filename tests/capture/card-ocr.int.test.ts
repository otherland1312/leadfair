// @relation(US-203-AC1, REQ-NF-004, US-203b-AC2, REQ-F-036, scope=file)
// Card capture against the real API (Postgres + RLS, extraction route, sync upload): the
// device side is the real capture-core CaptureFlow + Uploader on node:sqlite.
//   OCR text goes ahead of the image; first-usable fields within 3.0 s p95 on the
//               "good" profile (10 Mbit/s, 100 ms RTT). The time bound is asserted only in
//               the perf tier (`pnpm test:perf`, PERF_TIER=1): on a shared CI runner it measures the runner.
//   offline capture, reconnect: the server result is computed and every changed field is
//               offered as a suggestion, never applied silently, on the phone or server.
// Model latency is scripted (no network to a model provider here): lognormal, median 1.1 s, p95
// ~1.7 s for the Haiku fast path on text (an assumption); the device OCR
// time (800 ms) is added before the request, as measured on the emulator (ML Kit, 0.5-1.0 s).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CardPipeline } from "@leadfair/extraction";
import { modelCardJson } from "../../packages/extraction/src/testing.ts";
import { LLMError, type LLMClient, type LLMRequest, type LLMResponse } from "@leadfair/llm-gateway";
import {
  CaptureFlow,
  LeadRepo,
  Uploader,
  contactOf,
  openDevice,
  type ExtractApi,
  type SyncApi,
} from "@leadfair/capture-core";
import { HttpError } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../packages/capture-core/src/testing/sqlite.ts";
import { harness, type Harness } from "../helpers/harness.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Deterministic lognormal latency (median m, sigma s). */
function latencies(seed: number, m: number, s: number) {
  let x = seed;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  return () => {
    const u = Math.max(1e-9, rnd()),
      v = rnd();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return Math.round(m * Math.exp(s * z));
  };
}

class TimedLLM implements LLMClient {
  card = { given: "Anna", family: "Becker", company: "Kessler Antriebe GmbH", city: "" };
  next = latencies(20261128, 1100, 0.25);
  async complete(req: LLMRequest): Promise<LLMResponse> {
    await sleep(this.next());
    const f: Record<string, string> = {
      given_name: this.card.given,
      family_name: this.card.family,
      company: this.card.company,
      job_title: "Leiterin Einkauf",
    };
    if (this.card.city) f.city = this.card.city;
    return {
      text: modelCardJson({ fields: f, emails: ["anna.becker@kessler-antriebe.example"] }),
      stopReason: "end_turn",
      model: req.model,
      route: "bedrock-eu-central-1",
      region: "eu",
      usage: { inputTokens: 300, outputTokens: 200, cachedTokens: 1200 },
      latencyMs: 0,
      replayed: false,
      requestHash: "x",
    };
  }
}

/** "Good" network profile: 100 ms RTT + payload at 10 Mbit/s each way; records what went out when. */
class Network {
  online = true;
  log: { what: string; at: number; bytes: number }[] = [];
  async send<T>(
    what: string,
    body: unknown,
    call: () => Promise<{ status: number; json: any; text: string }>,
  ): Promise<T> {
    if (!this.online) throw new TypeError("Network request failed");
    const bytes = JSON.stringify(body).length;
    this.log.push({ what, at: Date.now(), bytes });
    await sleep(50 + (bytes * 8) / 10_000);
    const r = await call();
    await sleep(50 + (r.text.length * 8) / 10_000);
    if (r.status >= 400) throw new HttpError(r.status, r.json?.error ?? r.text);
    return r.json as T;
  }
}

let h: Harness;
let ws: Awaited<ReturnType<Harness["workspace"]>>;
const llm = new TimedLLM();
before(async () => {
  h = await harness({ extractor: new CardPipeline(llm) });
  ws = await h.workspace("CardOcr");
});
after(() => h.stop());

async function phone(net: Network) {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, {
    clock: { now: () => Date.now() },
    random: (n) => new Uint8Array(randomBytes(n)),
  });
  const repo = new LeadRepo(device);
  const api: ExtractApi = {
    async extract(body) {
      const r = await net.send<{ status: string; fields?: Record<string, string> }>("extract", body, () =>
        h.call("POST", "/api/extract", { token: ws.deviceKey, body }),
      );
      return r.status === "done" ? { status: "done", fields: r.fields ?? {} } : { status: "queued" };
    },
  };
  const sync: SyncApi = {
    async postMutations(batch) {
      const hasImage = batch.mutations.some((m) => m.patches.some((p) => p.path === "cardImage"));
      return net.send(hasImage ? "mutations+image" : "mutations", batch, () =>
        h.call("POST", "/api/sync/mutations", { token: ws.deviceKey, body: batch }),
      );
    },
  };
  // a ~250 KB card JPEG (base64 of random bytes behind a JPEG header)
  const jpeg = `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(250_000)]).toString("base64")}`;
  const flow = new CaptureFlow({ repo, api, online: () => net.online, readImage: async () => jpeg, locale: "de-DE" });
  return { db, repo, flow, uploader: new Uploader(device, sync, { appVersion: "int" }) };
}

const OCR_LINES = [
  { text: "Anna Becker", h: 40 },
  { text: "Leiterin Einkauf", h: 20 },
  { text: "Kessler Antriebe GmbH", h: 24 },
  { text: "anna.becker@kessler-antriebe.example", h: 16 },
];

// @relation(US-203-AC1, REQ-NF-004, scope=range_start)
test("good profile: OCR text goes ahead of the image, first-usable fields timed (3.0 s p95 in the perf tier)", async () => {
  const net = new Network();
  const p = await phone(net);
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    net.log = [];
    const t0 = Date.now();
    const id = await p.flow.cardCaptured({
      eventId: ws.eventId,
      capturedBy: "booth",
      uri: `leadfaircard://00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`,
      cropped: true,
    });
    // the upload queue runs as usual meanwhile (the create of the lead goes out at once)
    const drain = p.uploader.drain().catch(() => []);
    await sleep(800); // on-device OCR (ML Kit on the emulator: 0.5-1.0 s)
    // a different card each run (the same card read twice within 10 s would be deduplicated)
    await p.flow.ocrArrived(id, [
      { text: "Anna Bccker", h: 40 },
      ...OCR_LINES.slice(1),
      { text: `Kabine${i}x Raum${i}y Tisch${i}z Code${i}w`, h: 14 },
    ]);
    await p.flow.step();
    const m = (await p.flow.meta(id))!;
    assert.equal(m.server, "applied", `run ${i}: ${m.server}`);
    times.push(Date.now() - t0);
    assert.equal(
      contactOf((await p.repo.get(id))!).lastName,
      "Becker",
      "server fields replaced the provisional misread",
    );
    await drain;
    await p.uploader.drain();
    const firstImage = net.log.findIndex((l) => l.what === "mutations+image");
    const extract = net.log.findIndex((l) => l.what === "extract");
    assert.ok(
      extract >= 0 && firstImage > extract,
      `run ${i}: text before image (${net.log.map((l) => l.what).join(", ")})`,
    );
    assert.ok(net.log[extract]!.bytes < 2_000, "the text request is small");
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(0.95 * times.length) - 1]!;
  console.log(
    JSON.stringify({
      // the measurement record names its criterion
      // @relation(skip, scope=range_start)
      test: "US-203/AC1",
      // @relation(skip, scope=range_end)
      n: times.length,
      p50: times[Math.floor(times.length / 2)],
      p95,
      max: times[times.length - 1],
    }),
  );
  if (process.env.PERF_TIER === "1") assert.ok(p95 <= 3_000, `first-usable p95 ${p95} ms`);
});
// @relation(US-203-AC1, REQ-NF-004, scope=range_end)

// @relation(US-203b-AC3, REQ-F-036, US-203-AC1, scope=range_start)
test("reconnect after an offline capture: the server corrects the provisional on-device values (they never synced as typed); a field the user typed is offered as a suggestion; accepted ones sync", async () => {
  const net = new Network();
  net.online = false;
  const p = await phone(net);
  const id = await p.flow.cardCaptured({
    eventId: ws.eventId,
    capturedBy: "booth",
    uri: "leadfaircard://00000000-0000-4000-8000-0000000000aa",
    cropped: true,
  });
  const r = await p.flow.ocrArrived(id, [
    { text: "Anna Bccker", h: 40 },
    { text: "Kessler Antriebe GmbH", h: 24 },
  ]);
  assert.deepEqual([r.name, r.provisional], ["Anna Bccker", true], "provisional name offline");
  await p.repo.updateContact(id, { jobTitle: "Einkauf" }); // typed by the user at the booth
  await p.flow.step();
  assert.equal(contactOf((await p.repo.get(id))!).lastName, undefined, "the provisional misread is not in the lead");

  // reconnect: the queue drains (the server never sees the provisional values), the text goes to the server
  net.online = true;
  llm.card = { given: "Anna", family: "Becker", company: "Kessler Antriebe GmbH", city: "Hannover" };
  await p.uploader.drain();
  await p.flow.step();
  const local = contactOf((await p.repo.get(id))!);
  assert.equal(local.lastName, "Becker", "the server corrects the provisional value");
  assert.equal(local.city, "Hannover");
  assert.equal(local.jobTitle, "Einkauf", "the user's own edit wins");
  assert.deepEqual(await p.flow.suggestions(id), [
    { field: "jobTitle", current: "Einkauf", proposed: "Leiterin Einkauf" },
  ]);
  await p.uploader.drain();
  const server = async () => {
    const list = await h.call("GET", `/api/leads?event=${ws.eventId}`, { token: ws.ownerToken });
    const rows = (list.json.leads ?? list.json) as { id: string; contact: Record<string, string> }[];
    const row = rows.find((x) => x.id === id);
    // rare on the CI host (also seen locally when pinned to one CPU after): the lead
    // was not on the server after the drain. Say what the phone sent and what it kept, instead of a TypeError
    if (!row)
      assert.fail(
        `lead ${id} not on the server (${rows.length} leads in the event); phone sent: ${net.log.map((l) => l.what).join(", ")}; issues: ${JSON.stringify(await p.db.getAll("SELECT code, reason FROM sync_issues", []))}; local: ${JSON.stringify(await p.flow.meta(id))}`,
      );
    return row!;
  };
  assert.equal((await server()).contact.lastName, "Becker");
  assert.equal((await server()).contact.jobTitle, "Einkauf", "the server keeps the typed value until the user decides");
  await p.flow.accept(id, "jobTitle");
  await p.uploader.drain();
  assert.equal((await server()).contact.jobTitle, "Leiterin Einkauf", "the accepted suggestion syncs like an edit");
});
// @relation(US-203b-AC3, REQ-F-036, US-203-AC1, scope=range_end)

// @relation(REQ-NF-004, scope=range_start)
test("B-2 the extraction failing on the server (502) or the LLM budget used up (429) never keeps the photo on the phone", async () => {
  const net = new Network();
  const p = await phone(net);
  const prev = llm.complete.bind(llm);
  llm.complete = async () => {
    throw new LLMError("budget", "budget used up", 429);
  };
  try {
    const id = await p.flow.cardCaptured({
      eventId: ws.eventId,
      capturedBy: "booth",
      uri: "leadfaircard://00000000-0000-4000-8000-0000000000bb",
      cropped: true,
    });
    await p.flow.ocrArrived(id, OCR_LINES);
    await p.flow.step();
    const m = (await p.flow.meta(id))!;
    assert.ok(["later", "failed", "queued"].includes(m.server!), `text path ended as ${m.server}`);
    assert.ok((await p.repo.get(id))!.card_image, "the photo is queued");
    await p.uploader.drain();
    assert.ok(
      net.log.some((l) => l.what === "mutations+image"),
      "the photo was uploaded",
    );
  } finally {
    llm.complete = prev;
  }
});
// @relation(REQ-NF-004, scope=range_end)
