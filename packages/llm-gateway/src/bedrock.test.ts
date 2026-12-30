// ADR-009 Bedrock EU route: contract tests against fixtures (fixtures/bedrock-mantle). The real
// AnthropicBedrockMantle client runs (URL building, SigV4 signing with static test credentials,
// request body, response parsing); only fetch is replaced. NOT run live: see the skipped test below.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { BedrockEuProvider, Gateway, LLMError, ResidencyError, costUsd, type LLMRequest } from "./index.ts";

interface Fixture {
  provenance: string;
  expect?: { url: string; method: string; signingScope: string; body: Record<string, unknown> };
  response: { status: number; headers: Record<string, string>; body: unknown };
}
const fx = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/bedrock-mantle", name), "utf8")) as Fixture;

function mantle(f: Fixture, seen: { url?: string; method?: string; headers?: Headers; body?: any }) {
  return new AnthropicBedrockMantle({
    awsRegion: "eu-central-1",
    awsAccessKey: "AKIDEXAMPLETEST00000",
    awsSecretAccessKey: "test-secret-not-a-real-key",
    maxRetries: 0,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      seen.url = String(input instanceof Request ? input.url : input);
      seen.method = init?.method;
      seen.headers = new Headers(init?.headers);
      seen.body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return new Response(JSON.stringify(f.response.body), { status: f.response.status, headers: f.response.headers });
    }) as typeof fetch,
  });
}

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
};
const req = (over: Partial<LLMRequest> = {}): LLMRequest => ({
  task: "card.extract.fast",
  promptVersion: "card-extract-v2",
  model: "claude-haiku-5-5",
  system: "You extract contact data.",
  user: [{ type: "text", text: "<card_text>Erika Muster</card_text>" }],
  outputSchema: schema,
  maxTokens: 512,
  effort: "low",
  thinking: "off",
  cacheSystem: true,
  tenant: { id: "t1", residency: "eu" },
  ...over,
});

// @relation(REQ-NF-041, TST-068, scope=range_start)
test("ADR-009 Bedrock contract: eu-central-1 Mantle URL, SigV4 scope, EU profile id, structured output body", async () => {
  const f = fx("haiku-structured.json");
  const seen: Parameters<typeof mantle>[1] = {};
  const p = new BedrockEuProvider({ client: mantle(f, seen) });
  const r = await new Gateway([p]).complete(req());
  assert.equal(seen.url, f.expect!.url);
  assert.equal(seen.method, f.expect!.method);
  const auth = seen.headers!.get("authorization") ?? "";
  assert.match(
    auth,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLETEST00000\/\d{8}\/eu-central-1\/bedrock-mantle\/aws4_request/,
  );
  assert.ok(auth.includes(f.expect!.signingScope));
  assert.ok(seen.headers!.get("x-amz-date"), "SigV4 date header");
  assert.equal(seen.headers!.get("x-api-key"), null, "no Anthropic API key leaks to Bedrock");
  assert.equal(seen.body.model, "anthropic.claude-haiku-5-5");
  assert.deepEqual(seen.body.thinking, { type: "disabled" });
  assert.equal(seen.body.output_config.effort, "low");
  assert.deepEqual(seen.body.output_config.format, { type: "json_schema", schema });
  assert.deepEqual(seen.body.system, [
    { type: "text", text: "You extract contact data.", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(seen.body.messages[0].content[0].text, "<card_text>Erika Muster</card_text>");
  // Response mapping
  assert.equal(r.text, '{"ok":true}');
  assert.equal(r.route, "bedrock-eu-central-1");
  assert.equal(r.region, "eu");
  assert.equal(r.model, "claude-haiku-5-5", "provenance keeps the canonical model");
  assert.equal(r.providerModel, "anthropic.claude-haiku-5-5");
  assert.deepEqual(r.usage, { inputTokens: 412, outputTokens: 37, cachedTokens: 1180, cacheWriteTokens: 0 });
  assert.ok(Math.abs(costUsd("claude-haiku-5-5", r.usage) - (412 * 0.1 + 37 * 0.5 + 1180 * 0.01) / 1e6) < 1e-12);
});
// @relation(REQ-NF-041, TST-068, scope=range_end)

test("ADR-009 Bedrock contract: Sonnet 5.5 turns thinking off with between_tools (disabled 400s); refusal passes through", async () => {
  const f = fx("sonnet-refusal.json");
  const seen: Parameters<typeof mantle>[1] = {};
  const r = await new BedrockEuProvider({ client: mantle(f, seen) }).call(
    req({ model: "claude-sonnet-5-5", task: "card.extract.slow", refusalFallback: true }),
  );
  assert.equal(seen.body.model, "anthropic.claude-sonnet-5-5");
  assert.deepEqual(seen.body.thinking, { type: "between_tools" });
  assert.equal(seen.body.fallbacks, undefined, "refusal fallback beta is not sent on Bedrock (unconfirmed there)");
  assert.equal(r.stopReason, "refusal");
  assert.equal(r.text, "");
  assert.equal(r.usage.cacheWriteTokens, 1200);
});

test("Bedrock contract: 429 -> rate_limit, 529 -> overloaded (both retryable = queue), 400 -> invalid_request", async () => {
  for (const [file, kind, retryable] of [
    ["throttled-429.json", "rate_limit", true],
    ["overloaded-529.json", "overloaded", true],
    ["invalid-400.json", "invalid_request", false],
  ] as const) {
    const p = new BedrockEuProvider({ client: mantle(fx(file), {}) });
    await assert.rejects(p.call(req()), (e: unknown) => {
      assert.ok(e instanceof LLMError, file);
      assert.equal(e.kind, kind, file);
      assert.equal(e.retryable, retryable, file);
      return true;
    });
  }
});

// @relation(REQ-NF-041, TST-068, scope=range_start)
test("ADR-009 Bedrock EU guard: non-EU region or non-EU inference profile is refused at construction", () => {
  assert.throws(() => new BedrockEuProvider({ awsRegion: "us-east-1" }), ResidencyError);
  assert.throws(
    () => new BedrockEuProvider({ modelIds: { "claude-haiku-5-5": "global.anthropic.claude-haiku-5-5" } }),
    ResidencyError,
  );
  assert.throws(
    () => new BedrockEuProvider({ modelIds: { "claude-haiku-5-5": "us.anthropic.claude-haiku-5-5" } }),
    ResidencyError,
  );
  const p = new BedrockEuProvider({ awsRegion: "eu-west-1" });
  assert.equal(p.region, "eu");
  assert.equal(p.supports("claude-haiku-5-5"), true);
  assert.equal(p.supports("claude-opus-5-5"), false, "Opus is not in the per-lead path");
});
// @relation(REQ-NF-041, TST-068, scope=range_end)

test("Bedrock provider construction needs no credentials (lazy client)", () => {
  const prev = { ...process.env };
  for (const k of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_PROFILE", "AWS_BEARER_TOKEN_BEDROCK"])
    delete process.env[k];
  try {
    assert.doesNotThrow(() => new BedrockEuProvider());
  } finally {
    Object.assign(process.env, prev);
  }
});

// Live smoke against the real endpoint. Not run in this build (no AWS credentials).
test(
  "Bedrock EU live smoke (BEDROCK_LIVE=1 with AWS credentials)",
  { skip: process.env.BEDROCK_LIVE !== "1" && "not run live: needs AWS credentials" },
  async () => {
    const r = await new BedrockEuProvider().call(req({ cacheSystem: false }));
    assert.equal(JSON.parse(r.text).ok, true);
    assert.match(r.providerModel ?? "", /anthropic\./);
  },
);
