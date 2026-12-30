// SPEC-26 gateway: residency guard, routing, record/replay determinism (no network in CI).
process.env.LEADFAIR_ENV ??= "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BedrockEuProvider,
  Gateway,
  type CallRecord,
  RecordReplayClient,
  ReplayMissError,
  ResidencyError,
  requestHash,
  type LLMProvider,
  type LLMRequest,
} from "./index.ts";

class FakeProvider implements LLMProvider {
  calls = 0;
  readonly route: string;
  readonly region: "eu" | "global";
  constructor(route: string, region: "eu" | "global") {
    this.route = route;
    this.region = region;
  }
  supports() {
    return true;
  }
  async call(req: LLMRequest) {
    this.calls++;
    return {
      text: JSON.stringify({ echo: req.task }),
      stopReason: "end_turn",
      model: req.model,
      usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
      latencyMs: 1,
    };
  }
}

const req = (over: Partial<LLMRequest> = {}): LLMRequest => ({
  task: "card.extract.fast",
  promptVersion: "v1",
  model: "claude-haiku-5-5",
  system: "s",
  user: [{ type: "text", text: "hi" }],
  maxTokens: 100,
  tenant: { id: "t1", residency: "eu" },
  ...over,
});

// @relation(TST-068, REQ-NF-041, scope=range_start)
test("residency guard: an EU tenant never reaches a non-EU route", async () => {
  const direct = new FakeProvider("anthropic-direct", "global");
  await assert.rejects(new Gateway([direct]).complete(req()), ResidencyError);
  assert.equal(direct.calls, 0, "no call was made");
  await assert.rejects(
    new Gateway([direct]).complete(req({ tenant: undefined })),
    ResidencyError,
    "unknown tenant = strictest rule",
  );
});
// @relation(TST-068, REQ-NF-041, scope=range_end)

// @relation(TST-068, REQ-NF-041, scope=range_start)
test("EU route preferred; dev override is explicit and refused in production", async () => {
  const direct = new FakeProvider("anthropic-direct", "global");
  const eu = new FakeProvider("bedrock-eu", "eu");
  const r = await new Gateway([direct, eu]).complete(req());
  assert.equal(r.route, "bedrock-eu");
  assert.equal(
    (
      await new Gateway([direct], { allowNonEu: true }).complete(
        req({ tenant: { id: "t1", residency: "eu", nonEuOptIn: true } }),
      )
    ).route,
    "anthropic-direct",
  );
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => new Gateway([direct], { allowNonEu: true }), ResidencyError);
  } finally {
    process.env.NODE_ENV = prev;
  }
});
// @relation(TST-068, REQ-NF-041, scope=range_end)

test("gateway reports every call for cost accounting (llm_call)", async () => {
  const seen: unknown[] = [];
  await new Gateway([new FakeProvider("eu", "eu")], { onCall: (r) => void seen.push(r) }).complete(req());
  assert.equal(seen.length, 1);
  assert.match(JSON.stringify(seen[0]), /"tenantId":"t1".*"route":"eu"/);
});

test("SPEC-26 replay is deterministic and offline: recorded once, served without the provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lc-replay-"));
  const p = new FakeProvider("eu", "eu");
  const rec = new RecordReplayClient({ inner: new Gateway([p]), mode: "record", dir });
  const a = await rec.complete(req());
  assert.equal(p.calls, 1);
  assert.equal(readdirSync(join(dir, "card.extract.fast")).length, 1);
  const rep = new RecordReplayClient({ inner: null, mode: "replay", dir });
  const b = await rep.complete(req());
  const c = await rep.complete(req({ user: [{ type: "text", text: "hi" }] }));
  assert.equal(p.calls, 1, "replay made no provider call");
  assert.equal(b.text, a.text);
  assert.equal(c.text, a.text);
  assert.equal(b.replayed, true);
  await assert.rejects(
    rep.complete(req({ promptVersion: "v2" })),
    ReplayMissError,
    "a prompt change is a miss, never a stale answer",
  );
});

test("replay key ignores tenant and key order, covers inputs", () => {
  assert.equal(requestHash(req()), requestHash(req({ tenant: { id: "other", residency: "eu" } })));
  assert.notEqual(requestHash(req()), requestHash(req({ user: [{ type: "text", text: "other" }] })));
  assert.notEqual(requestHash(req()), requestHash(req({ model: "claude-sonnet-5-5" })));
});

// @relation(TST-068, REQ-NF-041, scope=range_start)
test("Bedrock EU route is tagged EU and preferred over the direct route", () => {
  const b = new BedrockEuProvider();
  assert.equal(b.region, "eu");
  assert.equal(
    new Gateway([new FakeProvider("anthropic-direct", "global"), b]).route(req()).route,
    "bedrock-eu-central-1",
  );
});
// @relation(TST-068, REQ-NF-041, scope=range_end)

// @relation(REQ-NF-031, scope=range_start)
test("failed calls are reported with zero cost; successful calls carry list-price cost", async () => {
  const seen: CallRecord[] = [];
  const failing: LLMProvider = {
    route: "eu",
    region: "eu",
    supports: () => true,
    call: async () => {
      throw new Error("boom");
    },
  };
  await assert.rejects(new Gateway([failing], { onCall: (r) => void seen.push(r) }).complete(req()), /boom/);
  assert.equal(seen[0]!.error, "Error", "only the error class, never its text");
  assert.equal(seen[0]!.costUsd, 0);
  await new Gateway([new FakeProvider("eu", "eu")], { onCall: (r) => void seen.push(r) }).complete(req());
  assert.ok(Math.abs(seen[1]!.costUsd! - (10 * 0.1 + 5 * 0.5) / 1e6) < 1e-12);
});
// @relation(REQ-NF-031, scope=range_end)

test("replay key covers thinking mode but not deadlines or caching hints", () => {
  assert.notEqual(requestHash(req()), requestHash(req({ thinking: "off" })));
  assert.equal(
    requestHash(req({ thinking: "off" })),
    requestHash(req({ thinking: "off", timeoutMs: 10, cacheSystem: true })),
  );
});
