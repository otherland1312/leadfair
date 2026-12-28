// Structured JSON logs (ADR-016): one line per event, request id + tenant id + trace id from
// AsyncLocalStorage. No PII by default: callers log ids and counts, never contact data or bodies.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { redactText } from "@leadfair/connector-sdk";

const redactLog = (line: string) => redactText(line);

export interface LogContext {
  requestId?: string;
  traceId?: string;
  tenantId?: string;
  jobId?: string;
}
export const als = new AsyncLocalStorage<LogContext>();

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type Level = keyof typeof LEVELS;
const min = () => LEVELS[(process.env.LOG_LEVEL as Level) ?? "info"] ?? 20;
let sink: (line: string) => void = (l) => process.stdout.write(l + "\n");
export const setLogSink = (s: (line: string) => void) => (sink = s);

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}) {
  if (LEVELS[level] < min()) return;
  const ctx = als.getStore() ?? {};
  // nothing that looks like a credential reaches the log
  sink(redactLog(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...ctx, ...fields })));
}

/** W3C trace id: from an incoming traceparent header, else new. */
export function traceIdFrom(traceparent: string | undefined): string {
  const m = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(traceparent ?? "");
  return m && m[1] !== "0".repeat(32) ? m[1]! : randomBytes(16).toString("hex");
}
