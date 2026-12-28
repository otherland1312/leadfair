// Dev/test-only provider: runs the Claude Code CLI (`claude -p`) so live evals can use the
// developer's Claude subscription instead of an API key. It only shells out to the CLI; it never
// reads Claude Code's stored credentials. Route region "global" (the CLI reports
// inference_geo=global): the residency guard refuses it for EU tenants unless the dev override is
// set, and the constructor refuses NODE_ENV=production outright.
//
// How a request maps to the CLI:
//   --input-format stream-json   one user message with our content blocks (image as base64 block)
//   --system-prompt              our system prompt replaces the Claude Code default
//   --json-schema                structured output (the CLI enforces it through its own
//                                StructuredOutput tool, not output_config.format)
//   --tools ""                   no built-in tools: the model cannot read files or run commands
//   --safe-mode, --strict-mcp-config, --no-session-persistence, empty cwd: no CLAUDE.md, hooks,
//                                plugins, MCP servers or saved sessions influence the call
// Latency and cost from this route include CLI start-up and agent overhead; they are NOT
// representative of the API/Bedrock path.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  devRoutesAllowed,
  LLMError,
  ResidencyError,
  type LLMProvider,
  type LLMRequest,
  type RegionTag,
} from "./types.ts";

/** Environment passed to the CLI: an allowlist, so no database URL, AWS key or CRM token leaks. */
const ENV_ALLOW = [
  "HOME",
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "CLAUDE_CONFIG_DIR",
];
export function cliEnv(src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOW) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/** Resolve the CLI to an absolute path once (not re-resolved through $PATH on every call). */
export function resolveCli(cli: string, path = process.env.PATH ?? ""): string {
  const isExe = (f: string) => {
    try {
      accessSync(f, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (cli.startsWith("/")) {
    if (!isExe(cli)) throw new LLMError("config", `claude CLI not executable: ${cli}`);
    return cli;
  }
  for (const dir of path.split(":").filter(Boolean)) {
    const f = join(dir, cli);
    if (dir.startsWith("/") && isExe(f)) return f;
  }
  throw new LLMError("config", `claude CLI not found on PATH: ${cli}`);
}

const Usage = z.object({
  input_tokens: z.number().default(0),
  output_tokens: z.number().default(0),
  cache_read_input_tokens: z.number().default(0),
  cache_creation_input_tokens: z.number().default(0),
});
const ResultEvent = z.object({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  stop_reason: z.string().nullable().optional(),
  api_error_status: z.number().nullable().optional(),
  duration_api_ms: z.number().optional(),
  total_cost_usd: z.number().optional(),
  usage: Usage.optional(),
});
const InitEvent = z.object({
  type: z.literal("system"),
  subtype: z.literal("init"),
  model: z.string(),
  tools: z.array(z.string()),
});

export interface ClaudeCodeOptions {
  /** path to the CLI; default $CLAUDE_CLI or "claude" on PATH */
  cli?: string;
  /** hard timeout per call (ms), default 180 s; the request's own timeoutMs wins when smaller */
  timeoutMs?: number;
  /** injected spawner (tests) */
  spawnImpl?: typeof spawn;
}

const MODELS = new Set(["claude-haiku-5-5", "claude-sonnet-5-5"]);

export class ClaudeCodeProvider implements LLMProvider {
  readonly route = "claude-code-cli";
  readonly region: RegionTag = "global";
  private cli: string;
  private resolved?: string;
  private timeoutMs: number;
  private spawnImpl: typeof spawn;
  constructor(opts: ClaudeCodeOptions = {}) {
    if (!devRoutesAllowed())
      throw new ResidencyError(
        "claude-code provider is dev/test only (LEADFAIR_ENV=dev|test) and refused in production",
      );
    this.cli = opts.cli ?? process.env.CLAUDE_CLI ?? "claude";
    this.timeoutMs = opts.timeoutMs ?? 180_000;
    this.spawnImpl = opts.spawnImpl ?? spawn;
  }
  supports(model: string) {
    return MODELS.has(model);
  }

  /** CLI arguments for a request (exported for tests). */
  args(req: LLMRequest): string[] {
    const a = [
      "-p",
      "--verbose",
      "--model",
      req.model,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--safe-mode",
      "--system-prompt",
      req.system,
    ];
    if (req.effort) a.push("--effort", req.effort);
    if (req.outputSchema) a.push("--json-schema", JSON.stringify(req.outputSchema));
    return a;
  }

  static stdin(req: LLMRequest): string {
    const content = req.user.map((c) =>
      c.type === "text"
        ? { type: "text", text: c.text }
        : { type: "image", source: { type: "base64", media_type: c.mediaType, data: c.base64 } },
    );
    return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
  }

  async call(req: LLMRequest) {
    const t0 = performance.now();
    const cwd = mkdtempSync(join(tmpdir(), "lc-claude-code-"));
    // Allowlisted environment: the subscription login is used (no ANTHROPIC_* keys), no app secrets.
    const env = cliEnv();
    const cli = this.spawnImpl === spawn ? (this.resolved ??= resolveCli(this.cli)) : this.cli;
    const limit = Math.min(this.timeoutMs, req.timeoutMs ?? Infinity);
    try {
      const out = await new Promise<string>((resolve, reject) => {
        const child = this.spawnImpl(cli, this.args(req), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          req.signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish(() => reject(new LLMError("timeout", `claude CLI timed out after ${limit} ms`)));
        }, limit);
        const onAbort = () => {
          child.kill("SIGKILL");
          finish(() => reject(new LLMError("aborted", "aborted")));
        };
        req.signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout!.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
        child.stderr!.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
        child.on("error", (e) =>
          finish(() =>
            reject(
              new LLMError("config", `claude CLI failed to start (${(e as NodeJS.ErrnoException).code ?? "error"})`),
            ),
          ),
        );
        // Never copy stdout/stderr into errors: they can contain the extracted card data.
        child.on("close", (code) =>
          finish(() =>
            /"type"\s*:\s*"result"/.test(stdout)
              ? resolve(stdout)
              : reject(
                  new LLMError("unknown", `claude CLI exit ${code} without a result (stderr ${stderr.length} bytes)`),
                ),
          ),
        );
        child.stdin!.end(ClaudeCodeProvider.stdin(req));
      });
      return this.parse(out, req, Math.round(performance.now() - t0));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  parse(stdout: string, req: LLMRequest, latencyMs: number) {
    let result: z.infer<typeof ResultEvent> | undefined;
    for (const line of stdout.split("\n")) {
      if (!line.trim().startsWith("{")) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const init = InitEvent.safeParse(ev);
      if (init.success) {
        // Defence in depth: the only tool may be the CLI's structured-output tool.
        const extra = init.data.tools.filter((t) => t !== "StructuredOutput");
        if (extra.length)
          throw new LLMError("invalid_request", `claude CLI offered tools ${extra.join(", ")}; refusing`);
      }
      const r = ResultEvent.safeParse(ev);
      if (r.success) result = r.data;
    }
    if (!result) throw new LLMError("unknown", "claude CLI: no result event");
    if (result.is_error || result.subtype !== "success") {
      const s = result.api_error_status ?? undefined;
      const kind =
        s === 429
          ? "rate_limit"
          : s === 529 || s === 503
            ? "overloaded"
            : s && s >= 500
              ? "server"
              : /usage limit|rate limit/i.test(result.result ?? "")
                ? "rate_limit"
                : "unknown";
      throw new LLMError(kind, `claude CLI error (${result.subtype}${s ? `, ${s}` : ""})`, s);
    }
    const text =
      result.structured_output !== undefined ? JSON.stringify(result.structured_output) : (result.result ?? "");
    const u = result.usage ?? {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    return {
      text,
      stopReason: result.structured_output !== undefined ? "end_turn" : (result.stop_reason ?? "unknown"),
      model: req.model,
      providerModel: `claude-code:${req.model}`,
      usage: {
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cachedTokens: u.cache_read_input_tokens,
        cacheWriteTokens: u.cache_creation_input_tokens,
      },
      latencyMs,
    };
  }
}
