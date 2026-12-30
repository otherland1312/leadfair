// Routing guards of the gateway: pinned Bedrock EU endpoint, model id forms, tenant residency and opt-in,
// per-tenant budget, dev-only routes and error text that never carries provider output.
process.env.LEADFAIR_ENV ??= "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import type { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { ClaudeCodeProvider } from "./dev.ts";
import {
  BedrockEuProvider,
  Gateway,
  LLMError,
  RecordReplayClient,
  ResidencyError,
  classifyError,
  devRoutesAllowed,
  type LLMProvider,
  type LLMRequest,
  type RegionTag,
} from "./index.ts";

const fake = (route: string, region: RegionTag): LLMProvider & { calls: number } => ({
  route,
  region,
  calls: 0,
  supports: () => true,
  async call(req: LLMRequest) {
    this.calls++;
    return {
      text: "{}",
      stopReason: "end_turn",
      model: req.model,
      usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
      latencyMs: 1,
    };
  },
});
const req = (tenant?: LLMRequest["tenant"]): LLMRequest => ({
  task: "card.extract.fast",
  promptVersion: "v",
  model: "claude-haiku-5-5",
  system: "s",
  user: [{ type: "text", text: "x" }],
  maxTokens: 10,
  tenant,
});

// @relation(REQ-NF-041, TST-068, scope=range_start)
test("Bedrock: a base-URL override env var is refused; the client is pinned to the validated EU endpoint", () => {
  const prev = process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL;
  try {
    process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL = "https://bedrock-mantle.us-east-1.api.aws/anthropic";
    assert.throws(() => new BedrockEuProvider(), ResidencyError);
    process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL = "https://proxy.example.com/anthropic";
    assert.throws(() => new BedrockEuProvider(), ResidencyError);
    delete process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL;
    const p = new BedrockEuProvider({ awsRegion: "eu-central-1" });
    assert.equal(p.endpoint, "https://bedrock-mantle.eu-central-1.api.aws/anthropic");
    const client = p.clientForTest() as AnthropicBedrockMantle;
    assert.equal(client.baseURL, "https://bedrock-mantle.eu-central-1.api.aws/anthropic", "baseURL passed explicitly");
    assert.equal(client.apiKey, null, "no ambient bearer token: IAM role chain only");
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL;
    else process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL = prev;
  }
});
// @relation(REQ-NF-041, TST-068, scope=range_end)

test("Bedrock model ids: anthropic.* (Mantle, EU by endpoint) by default, eu.anthropic.* accepted, global/us profiles refused", () => {
  const p = new BedrockEuProvider();
  assert.equal(p.modelId("claude-haiku-5-5"), "anthropic.claude-haiku-5-5");
  assert.equal(
    new BedrockEuProvider({ modelForm: "eu-profile" }).modelId("claude-sonnet-5-5"),
    "eu.anthropic.claude-sonnet-5-5",
  );
  for (const bad of [
    "global.anthropic.claude-haiku-5-5",
    "us.anthropic.claude-haiku-5-5",
    "apac.anthropic.claude-haiku-5-5",
  ]) {
    assert.throws(() => new BedrockEuProvider({ modelIds: { "claude-haiku-5-5": bad } }), ResidencyError, bad);
  }
});

test("a rejected model id is a configuration error (fails loudly), not an empty card", () => {
  const notFound = classifyError(
    new Anthropic.NotFoundError(
      404,
      { error: { type: "not_found_error", message: "model x not found" } },
      "model x not found",
      new Headers(),
    ),
  );
  assert.equal((notFound as LLMError).kind, "config");
  assert.equal(notFound.retryable, false);
});

// @relation(REQ-NF-041, TST-068, scope=range_start)
test("sovereign tenants never reach Bedrock or any Claude route", async () => {
  const eu = fake("bedrock-eu-central-1", "eu");
  const direct = fake("anthropic-direct", "global");
  await assert.rejects(new Gateway([eu, direct]).complete(req({ id: "t", residency: "sovereign" })), ResidencyError);
  await assert.rejects(
    new Gateway([eu, direct], { allowNonEu: true }).complete(
      req({ id: "t", residency: "sovereign", nonEuOptIn: true }),
    ),
    ResidencyError,
  );
  assert.equal(eu.calls + direct.calls, 0);
  const sov = fake("stackit-mistral", "sovereign");
  assert.equal(
    (await new Gateway([eu, sov]).complete(req({ id: "t", residency: "sovereign" }))).route,
    "stackit-mistral",
  );
});
// @relation(REQ-NF-041, TST-068, scope=range_end)

// @relation(REQ-NF-041, TST-068, scope=range_start)
test("the non-EU route needs the per-tenant opt-in, not only the global dev switch", async () => {
  const direct = fake("anthropic-direct", "global");
  const g = new Gateway([direct], { allowNonEu: true });
  await assert.rejects(g.complete(req({ id: "t", residency: "eu" })), ResidencyError, "no tenant opt-in");
  await assert.rejects(g.complete(req()), ResidencyError, "no tenant = no opt-in");
  assert.equal((await g.complete(req({ id: "t", residency: "eu", nonEuOptIn: true }))).route, "anthropic-direct");
  await assert.rejects(
    new Gateway([direct]).complete(req({ id: "t", residency: "eu", nonEuOptIn: true })),
    ResidencyError,
    "opt-in alone is not enough",
  );
});
// @relation(REQ-NF-041, TST-068, scope=range_end)

// @relation(REQ-NF-031, scope=range_start)
test("per-tenant budget: the gateway asks the budget guard before every call and stops at the limit", async () => {
  const p = fake("eu", "eu");
  let spent = 0;
  const g = new Gateway([p], {
    budget: {
      async check(tenantId) {
        if (spent >= 0.000002) throw new LLMError("budget", `tenant ${tenantId} over budget`);
      },
    },
    onCall: (r) => void (spent += r.costUsd ?? 0),
  });
  await g.complete(req({ id: "t", residency: "eu" }));
  await assert.rejects(
    g.complete(req({ id: "t", residency: "eu" })),
    (e: unknown) => e instanceof LLMError && e.kind === "budget" && !e.retryable,
  );
  assert.equal(p.calls, 1);
});
// @relation(REQ-NF-031, scope=range_end)

test("dev-only routes fail closed: they need LEADFAIR_ENV=dev|test, and NODE_ENV=production always refuses", () => {
  const prev = { ...process.env };
  try {
    delete process.env.LEADFAIR_ENV;
    process.env.NODE_ENV = "staging";
    assert.equal(devRoutesAllowed(), false);
    assert.throws(() => new Gateway([], { allowNonEu: true }), ResidencyError);
    assert.throws(() => new ClaudeCodeProvider(), ResidencyError);
    assert.throws(
      () => new RecordReplayClient({ inner: null, mode: "replay", dir: "/tmp" }),
      ResidencyError,
      "replay is dev/test only",
    );
    process.env.LEADFAIR_ENV = "dev";
    process.env.NODE_ENV = "production";
    assert.throws(() => new RecordReplayClient({ inner: null, mode: "replay", dir: "/tmp" }), ResidencyError);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
  }
});

test("failed calls record only the error kind and status, never provider text", async () => {
  const seen: { error?: string }[] = [];
  const failing: LLMProvider = {
    route: "eu",
    region: "eu",
    supports: () => true,
    call: async () => {
      throw new LLMError("invalid_request", "provider said: card of Erika Muster, erika@x.example", 400);
    },
  };
  await assert.rejects(
    new Gateway([failing], { onCall: (r) => void seen.push(r) }).complete(req({ id: "t", residency: "eu" })),
  );
  assert.equal(seen[0]!.error, "invalid_request 400");
});
