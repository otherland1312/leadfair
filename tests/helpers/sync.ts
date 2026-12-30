// Helpers for sync write-path tests: build mutation batches the way the device does.
import { createHash, randomUUID } from "node:crypto";
import { HlcSource, uuidv7, type Clock, type Mutation } from "@leadfair/sync-core";
import type { Harness } from "./harness.ts";

// The token route needs a secret; tests use their own when the environment has none (CI).
process.env.POWERSYNC_JWT_SECRET ??= Buffer.from("test-only-powersync-secret-".padEnd(48, "x")).toString("base64url");

export class TestDevice {
  readonly id: string;
  readonly hlc: HlcSource;
  constructor(id = `d${randomUUID().replace(/-/g, "").slice(0, 15)}`, clock?: Clock) {
    this.id = id;
    this.hlc = new HlcSource(id, clock);
  }

  /** A create mutation with every create field set (what the app's first write produces). */
  create(
    eventId: string,
    o: {
      id?: string;
      source?: string;
      contact?: Record<string, string>;
      rawQr?: string;
      answers?: Record<string, unknown>;
      completed?: boolean;
      capturedAt?: string;
    } = {},
  ): Mutation {
    const id = o.id ?? uuidv7();
    const patches: Mutation["patches"] = [
      { path: "eventId", value: eventId, hlc: this.hlc.now(), base: null },
      { path: "source", value: o.source ?? "manual", hlc: this.hlc.now(), base: null },
      { path: "capturedAt", value: o.capturedAt ?? new Date().toISOString(), hlc: this.hlc.now(), base: null },
      { path: "capturedBy", value: "booth", hlc: this.hlc.now(), base: null },
      { path: "status", value: "draft", hlc: this.hlc.now(), base: null },
    ];
    for (const [k, v] of Object.entries(o.contact ?? {}))
      patches.push({ path: `contact.${k}`, value: v, hlc: this.hlc.now(), base: null });
    for (const [k, v] of Object.entries(o.answers ?? {}))
      patches.push({ path: `answers.${k}`, value: v, hlc: this.hlc.now(), base: null });
    if (o.rawQr) patches.push({ path: "rawQr", value: o.rawQr, hlc: this.hlc.now(), base: null });
    if (o.completed)
      patches.push({ path: "completedAt", value: new Date().toISOString(), hlc: this.hlc.now(), base: null });
    return { mutation_id: uuidv7(), entity: "lead", id, patches };
  }

  edit(leadId: string, fields: Record<string, unknown>, base: Record<string, string | null> = {}): Mutation {
    return {
      mutation_id: uuidv7(),
      entity: "lead",
      id: leadId,
      patches: Object.entries(fields).map(([path, value]) => ({
        path,
        value,
        hlc: this.hlc.now(),
        base: base[path] ?? null,
      })),
    };
  }

  async send(h: Harness, token: string, mutations: Mutation[]) {
    const r = await h.call("POST", "/api/sync/mutations", {
      token,
      body: { device_id: this.id, app_version: "test", client_time: Date.now(), mutations },
    });
    if (r.status === 200 && r.json?.hlc) this.hlc.receive(r.json.hlc);
    return r;
  }
}

// @relation(REQ-F-039, scope=range_start)
/** A stable device id per login, so token requests satisfy the device binding. */
export const deviceFor = (token: string) => `t${createHash("sha256").update(token).digest("hex").slice(0, 15)}`;
// @relation(REQ-F-039, scope=range_end)

/** GET /api/sync/token for one login (its own device id). */
export const syncTokenFor = (h: Harness, token: string) =>
  h.call("GET", `/api/sync/token?device=${deviceFor(token)}`, { token });
