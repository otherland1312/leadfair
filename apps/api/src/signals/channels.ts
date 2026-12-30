// Signal channels. The channel list the API process and the worker hand to registerSignalJobs():
// the test channel, the push and owner e-mail channels and the Teams adapter.
import {
  SIGNAL_KINDS,
  type SignalChannel,
  type SignalChannelResult,
  type SignalDelivery,
  type SignalKind,
} from "@leadfair/domain";
import type { Db } from "@leadfair/db";
import { log } from "../obs/log.ts";
import { teamsSignalChannel } from "../teams/delivery.ts";
import { OwnerMailChannel } from "../accounts/mail-channel.ts";
import type { MailProvider } from "../mail/provider.ts";
import { PushChannel } from "../push/channel.ts";
import { pushProviderFromEnv } from "../push/config.ts";
import type { PushProvider } from "../push/provider.ts";

/**
 * Test channel: records every delivery; results can be scripted per attempt (tests) or come from a function.
 * In dev (SIGNAL_TEST_CHANNEL=log, never in production) it only logs ids, so the dispatcher runs end to end
 * before any real channel exists.
 */
export class TestSignalChannel implements SignalChannel {
  readonly id: string;
  readonly kinds: readonly SignalKind[];
  readonly delivered: SignalDelivery[] = [];
  /** results by order of calls; when empty, `fallback` decides (default: sent) */
  readonly script: (SignalChannelResult | Error)[] = [];
  fallback: (d: SignalDelivery) => SignalChannelResult | Promise<SignalChannelResult> = () => ({ status: "sent" });
  private readonly logOnly: boolean;
  constructor(o: { id?: string; kinds?: readonly SignalKind[]; log?: boolean } = {}) {
    this.id = o.id ?? "test";
    this.kinds = o.kinds ?? SIGNAL_KINDS;
    this.logOnly = o.log ?? false;
  }
  async deliver(d: SignalDelivery): Promise<SignalChannelResult> {
    this.delivered.push(d);
    if (this.logOnly)
      log("info", "signal (test channel)", {
        tenantId: d.signal.tenantId,
        signalId: d.signal.id,
        kind: d.signal.kind,
        attempt: d.attempt,
      });
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    return next ?? this.fallback(d);
  }
}

export interface SignalChannelEnv {
  NODE_ENV?: string;
  SIGNAL_TEST_CHANNEL?: string;
  [k: string]: string | undefined;
}

/** what the push and owner e-mail channels need (absent: no push and no owner e-mail channel). */
export interface SignalChannelDeps {
  db: Db;
  mail: MailProvider;
  mailFrom: string;
  /** public origin of the API (the key-account e-mail's link) */
  publicUrl: string;
  hashSecret: string;
  /** default: pushProviderFromEnv(env) (mock in dev/CI, off in production without configuration) */
  push?: PushProvider;
}

/** The channels of this process. */
export function signalChannels(env: SignalChannelEnv = process.env, deps?: SignalChannelDeps): SignalChannel[] {
  const out: SignalChannel[] = [];
  if (env.SIGNAL_TEST_CHANNEL === "log") {
    if (env.NODE_ENV === "production") throw new Error("SIGNAL_TEST_CHANNEL is refused in production");
    out.push(new TestSignalChannel({ log: true }));
  }
  // @relation(US-249, US-229-AC3, scope=range_start)
  // remote push and the key-account owner e-mail
  if (deps) out.push(new PushChannel({ db: deps.db, provider: deps.push ?? pushProviderFromEnv(env) }));
  // @relation(US-249, US-229-AC3, scope=range_end)
  if (deps) out.push(new OwnerMailChannel(deps));
  // @relation(US-261, scope=range_start)
  out.push(teamsSignalChannel); // Teams cards; bound by registerTeamsJobs() in the same process
  // @relation(US-261, scope=range_end)
  return out;
}
