// Dev/test-only Claude Code CLI provider: refused in production and for EU tenants without
// the dev override; no built-in tools; output parsed from the CLI's stream-json result event.
// The fixture is a trimmed real CLI response (2026-11-27, claude-haiku-5-5).
process.env.LEADFAIR_ENV ??= "test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ClaudeCodeProvider } from "./dev.ts";
import { Gateway, LLMError, ResidencyError, type LLMRequest } from "./index.ts";

const fixture = readFileSync(join(import.meta.dirname, "../fixtures/claude-code/structured-result.jsonl"), "utf8");
const req = (over: Partial<LLMRequest> = {}): LLMRequest => ({
  task: "card.extract.fast",
  promptVersion: "card-extract-v2",
  model: "claude-haiku-5-5",
  system: "You extract contact data.",
  user: [
    { type: "image", mediaType: "image/png", base64: "iVBORw0KGgo=" },
    { type: "text", text: "Extract." },
  ],
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: { name: { type: ["string", "null"] } },
  },
  maxTokens: 512,
  effort: "low",
  tenant: { id: "t1", residency: "eu" },
  ...over,
});

function fakeSpawn(
  stdout: string,
  seen: { cmd?: string; args?: string[]; stdin?: string; env?: NodeJS.ProcessEnv; cwd?: string },
) {
  return ((cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => {
    Object.assign(seen, { cmd, args, env: opts.env, cwd: opts.cwd });
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let input = "";
    child.stdin.on("data", (d) => (input += d));
    child.stdin.on("end", () => {
      seen.stdin = input;
      child.stdout.end(stdout);
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  }) as never;
}

// @relation(REQ-NF-041, TST-068, scope=range_start)
test("claude-code route is non-EU: refused for EU tenants without the dev override, and in production", async () => {
  const p = new ClaudeCodeProvider({ spawnImpl: fakeSpawn(fixture, {}) });
  assert.equal(p.region, "global");
  await assert.rejects(new Gateway([p]).complete(req()), ResidencyError);
  await assert.rejects(
    new Gateway([p], { allowNonEu: true }).complete(req()),
    ResidencyError,
    "without the tenant opt-in",
  );
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => new ClaudeCodeProvider(), ResidencyError);
  } finally {
    process.env.NODE_ENV = prev;
  }
});
// @relation(REQ-NF-041, TST-068, scope=range_end)

// @relation(REQ-NF-067, TST-084, scope=range_start)
test("claude-code call: no built-in tools, our system prompt, schema, image as a content block, allowlisted env", async () => {
  const seen: Parameters<typeof fakeSpawn>[1] = {};
  process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
  process.env.DATABASE_URL = "postgres://secret@db/x";
  process.env.AWS_SECRET_ACCESS_KEY = "aws-secret-test";
  try {
    const r = await new Gateway([new ClaudeCodeProvider({ cli: "/opt/claude", spawnImpl: fakeSpawn(fixture, seen) })], {
      allowNonEu: true,
    }).complete(req({ tenant: { id: "t1", residency: "eu", nonEuOptIn: true } }));
    for (const k of ["DATABASE_URL", "AWS_SECRET_ACCESS_KEY", "DEV_AUTH_SECRET", "HUBSPOT_TOKEN"])
      assert.equal(seen.env![k], undefined, `${k} not passed to the CLI`);
    assert.ok(seen.env!.PATH, "PATH kept");
    assert.equal(seen.cmd, "/opt/claude");
    const a = seen.args!;
    assert.equal(a[a.indexOf("--tools") + 1], "", "no built-in tools");
    for (const f of ["-p", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"])
      assert.ok(a.includes(f), f);
    assert.equal(a[a.indexOf("--system-prompt") + 1], "You extract contact data.");
    assert.equal(a[a.indexOf("--model") + 1], "claude-haiku-5-5");
    assert.deepEqual(JSON.parse(a[a.indexOf("--json-schema") + 1]!), req().outputSchema);
    assert.equal(seen.env!.ANTHROPIC_API_KEY, undefined, "API key removed: the CLI uses the subscription login");
    const msg = JSON.parse(seen.stdin!);
    assert.equal(msg.message.content[0].type, "image");
    assert.equal(msg.message.content[0].source.data, "iVBORw0KGgo=");
    assert.equal(r.route, "claude-code-cli");
    assert.deepEqual(JSON.parse(r.text), { name: "Erika Muster", company: "Muster GmbH" });
    assert.deepEqual(r.usage, { inputTokens: 2, outputTokens: 83, cachedTokens: 0, cacheWriteTokens: 1168 });
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.DATABASE_URL;
    delete process.env.AWS_SECRET_ACCESS_KEY;
  }
});
// @relation(REQ-NF-067, TST-084, scope=range_end)

test("claude-code: extra tools in the session are refused; CLI errors are classified", () => {
  const p = new ClaudeCodeProvider();
  const withBash = fixture.replace('"tools": ["StructuredOutput"]', '"tools": ["StructuredOutput", "Bash"]');
  assert.throws(() => p.parse(withBash, req(), 1), /refusing/);
  const limited = JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: "API Error: 429 rate limit for erika@x.example",
    api_error_status: 429,
  });
  assert.throws(
    () => p.parse(limited, req(), 1),
    (e: unknown) => e instanceof LLMError && e.kind === "rate_limit" && !e.message.includes("erika"),
    "no result text in errors",
  );
  assert.throws(() => p.parse("not json", req(), 1), /no result event/);
});
