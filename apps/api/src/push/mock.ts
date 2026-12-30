// @relation(US-249-AC2, scope=file)
// Mock push provider: the dev + CI default. Records every request; results can be scripted per
// call (an Error is thrown), tokens marked invalid answer like FCM UNREGISTERED. Nothing leaves the process.
import type { PushMessage, PushProvider, PushResult } from "./provider.ts";

export class MockPushProvider implements PushProvider {
  readonly name = "mock";
  readonly sent: PushMessage[] = [];
  /** results by order of calls; an Error is thrown; when empty: invalid token or sent */
  readonly script: (PushResult | Error)[] = [];
  readonly invalidTokens = new Set<string>();
  delayMs = 0;
  private n = 0;

  async send(m: PushMessage): Promise<PushResult> {
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    this.sent.push(structuredClone(m));
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    if (this.invalidTokens.has(m.token)) return { status: "invalid_token", error: "UNREGISTERED" };
    return { status: "sent", id: `mock-${++this.n}` };
  }

  clear() {
    this.sent.length = 0;
    this.script.length = 0;
    this.invalidTokens.clear();
  }
}
