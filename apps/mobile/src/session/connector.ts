// @relation(US-242, US-242-AC2, scope=file)
// PowerSync backend connector of the signed-in person (moved out of session.tsx for unit tests).
// - fetchCredentials: the sync token. A 401 means the server no longer knows this session (signed out elsewhere,
//   expired, a new backend): the session ends once (`onAuthLost`: "Signed out — sign in again", unsent leads held
//   for this person) and no further token is asked for with it. Other failures back off (2 s doubling, at
//   most 1 min) instead of PowerSync's fixed 5 s loop; with no network at all there is nothing to back off from;
//   when the network comes back (`wake`, NetInfo in session.tsx) a running backoff ends at once.
// - uploadData: the per-person queue; a 401 on an upload ends the session the same way.
import { DeviceWiped, HttpError, UploadDeferred, syncClock, type Device } from "@leadfair/capture-core";
import { Unreachable, abortableSleep, type SessionApi } from "./client.ts";

/** Credentials as PowerSync takes them (structural, so this module needs no React Native import). */
export interface Credentials {
  endpoint: string;
  token: string;
  expiresAt?: Date;
}

/**
 * Dev convenience: a sync endpoint on "localhost" means the API's host (an emulator reaches the
 * development machine as 10.0.2.2, a phone by its LAN address). Production endpoints are untouched.
 */
export function reachableEndpoint(endpoint: string, apiBase: string): string {
  // string based: React Native's URL implementation has no hostname setter
  const host = /^https?:\/\/([^/:]+)/.exec(apiBase)?.[1];
  return host ? endpoint.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1)(?=[:/]|$)/, `$1${host}`) : endpoint;
}

/** Wait before the next sync-token attempt after `failures` failures in a row (0 = none). */
export function credentialDelay(failures: number, e: unknown): number {
  if (e instanceof Unreachable && e.offline) return 0;
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, failures - 1));
}

const isAuthLoss = (e: unknown) =>
  (e instanceof HttpError && e.status === 401) ||
  (e instanceof UploadDeferred && e.cause instanceof HttpError && e.cause.status === 401);

export interface ConnectorDeps {
  api: SessionApi;
  device: Device;
  router: { uploadOnce(): Promise<unknown | null> };
  onWipe: () => void;
  afterUpload: () => void;
  onAuthLost: () => void;
  /** injected in tests */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class SyncConnector {
  readonly stop = new AbortController();
  private readonly d: ConnectorDeps;
  private failures = 0;
  private lost = false;
  private nap: AbortController | null = null;
  constructor(d: ConnectorDeps) {
    this.d = d;
  }

  /** The network came back: end a running backoff at once and start counting again. */
  wake() {
    this.failures = 0;
    this.nap?.abort();
  }

  /** a backoff sleep that a sign-out (stop) or wake() cuts short */
  private async rest(ms: number) {
    const nap = new AbortController();
    this.nap = nap;
    const end = () => nap.abort();
    this.stop.signal.addEventListener("abort", end);
    try {
      await (this.d.sleep ?? abortableSleep)(ms, nap.signal);
    } finally {
      this.stop.signal.removeEventListener("abort", end);
      if (this.nap === nap) this.nap = null;
    }
  }

  private authLost() {
    this.lost = true;
    this.d.onAuthLost();
  }

  async fetchCredentials(): Promise<Credentials | null> {
    if (this.lost || this.stop.signal.aborted) return null;
    const { api, device } = this.d;
    const sent = device.clock.now();
    try {
      const r = await api.get<{ token: string; endpoint: string; expiresAt: string; serverTime: number }>(
        `/api/sync/token?device=${device.id}`,
      );
      this.failures = 0;
      await syncClock(device, r.serverTime, sent, device.clock.now());
      return { endpoint: reachableEndpoint(r.endpoint, api.base), token: r.token, expiresAt: new Date(r.expiresAt) };
    } catch (e) {
      if (e instanceof HttpError && e.status === 410) {
        this.d.onWipe();
        return null;
      }
      if (isAuthLoss(e)) {
        this.authLost();
        return null;
      }
      this.failures++;
      const ms = credentialDelay(this.failures, e);
      if (ms > 0) await this.rest(ms);
      throw e;
    }
  }

  async uploadData(): Promise<void> {
    for (;;) {
      if (this.stop.signal.aborted || this.lost) return;
      try {
        // @relation(US-242-AC2, scope=range_start)
        // The router sends a signed-out person's part of the queue as that person
        if (!(await this.d.router.uploadOnce())) {
          this.d.afterUpload();
          return;
        }
        // @relation(US-242-AC2, scope=range_end)
      } catch (e) {
        // @relation(REQ-F-039, scope=range_start)
        // The server refused this device as wiped
        if (e instanceof DeviceWiped) {
          this.d.onWipe();
          return;
        }
        // @relation(REQ-F-039, scope=range_end)
        // The session is gone; the queue stays and is held for this person by the sign-out
        if (isAuthLoss(e)) {
          this.authLost();
          return;
        }
        // keep the queue; wait the jittered backoff (a sign-out cuts it short), then let PowerSync retry
        if (e instanceof UploadDeferred) await this.rest(Math.min(e.delayMs, 60_000));
        if (this.stop.signal.aborted) return;
        throw e;
      }
    }
  }
}
