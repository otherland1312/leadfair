// @relation(TST-040, REQ-F-080, scope=file)
// Schemathesis run against /v1 (SPEC-17 test hook).
//   pnpm test:contract        (needs uv: `uvx` fetches schemathesis 4.34.4 once; TEST_DATABASE_NAME)
// Boots the real app + job worker on 127.0.0.1 against the test database (fresh workspace, an API key
// with every scope, seeded lead / webhook / export), then runs every Schemathesis phase (examples,
// coverage, fuzzing, stateful via the document's links) with all checks. Exit code = Schemathesis'.
// Env: SCHEMATHESIS_MAX_EXAMPLES (default 40), SCHEMATHESIS_SEED, SCHEMATHESIS_REPORT_DIR.
// Hooks (st_hooks.py) feed real ids and ETags into the write operations, the server counts
// every status per operation, and the run fails when a write path never (or too rarely) succeeded.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createRequire } from "node:module";
import { API_KEY_SCOPES } from "@leadfair/policy";
import { egressFetch } from "@leadfair/egress";
import { harness, logLines, TEST_EGRESS } from "../helpers/harness.ts";
import { Receiver } from "../helpers/webhooks.ts";

const VERSION = "4.34.4";
// @hono/node-server is a dependency of apps/api, not of the root workspace
type Serve = {
  serve: (o: {
    fetch: (req: Request) => Response | Promise<Response>;
    port: number;
    hostname: string;
  }) => import("node:http").Server;
};
const { serve } = createRequire(join(import.meta.dirname, "../../apps/api/package.json"))("@hono/node-server") as Serve;
// Fuzzed webhook URLs must never leave the machine: only 127.0.0.1 (the local receiver), and every
// DNS lookup fails, so a generated host name is refused before any connection.
const OFFLINE = {
  ...TEST_EGRESS,
  allowHosts: ["127.0.0.1"],
  lookup: async (host: string): Promise<{ address: string; family: number }[]> => {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host} (schemathesis: offline)`), { code: "ENOTFOUND" });
  },
};
const h = await harness({
  poolMax: 4,
  concurrency: 2,
  webhooks: { fetch: egressFetch(OFFLINE) },
  app: { v1: { egress: OFFLINE } },
}); // the Postgres server is shared: keep the footprint small
const rx = await new Receiver().start();
const ws = await h.workspace("Schemathesis");
const created = (
  await h.call("POST", "/api/api-keys", {
    token: ws.ownerToken,
    body: { name: "schemathesis", scopes: [...API_KEY_SCOPES] },
  })
).json;
const key = created.key as string;
// Seeds for the hooks (tests/contract/st_hooks.py): leads this key captured, a verified
// subscription of this key with succeeded deliveries, an export
const sub = await h.call("POST", "/v1/webhooks", { token: key, body: { url: rx.url, eventTypes: ["lead.created"] } });
if (sub.json.status !== "active") throw new Error(`seed subscription not verified: ${sub.text}`);
const sandbox = await h.call("POST", "/v1/webhooks", {
  token: key,
  body: { url: rx.url, eventTypes: ["lead.synced"] },
});
const leadIds: string[] = [];
for (let i = 0; i < 30; i++)
  leadIds.push(
    (
      await h.call("POST", "/v1/leads", {
        token: key,
        body: { eventId: ws.eventId, contact: { lastName: `Seed${i}` } },
        headers: { "idempotency-key": randomUUID() },
      })
    ).json.id,
  );
const deliveryIds = await h.until(async () => {
  const d = (await h.call("GET", `/v1/webhooks/${sub.json.id}/deliveries?limit=50`, { token: key })).json.data as {
    id: string;
    status: string;
  }[];
  return d.length >= 30 && d.every((x) => x.status === "succeeded") ? d.map((x) => x.id) : null;
}, 30_000);
await h.call("POST", "/v1/exports", { token: key, body: { format: "csv" } });

// per-operation status distribution, counted at the server (every request Schemathesis sends)
const doc = (await h.call("GET", "/v1/openapi.json")).json as {
  paths: Record<string, Record<string, { operationId: string }>>;
};
const templates = Object.entries(doc.paths).flatMap(([path, item]) =>
  Object.entries(item).map(([m, op]) => ({
    re: new RegExp(`^${path.replace(/\{\w+\}/g, "[^/]+")}$`),
    method: m.toUpperCase(),
    id: op.operationId,
    specific: path.split("{").length,
  })),
);
templates.sort((a, b) => a.specific - b.specific); // literal segments win over parameters
const tally: Record<string, Record<string, number>> = {};
const record = (method: string, pathname: string, status: string) => {
  const t = templates.find((x) => x.method === method && x.re.test(pathname));
  const k = t ? t.id : "(other)";
  (tally[k] ??= {})[status] = ((tally[k] ??= {})[status] ?? 0) + 1;
};
const server = serve({
  fetch: async (req: Request) => {
    const res = await h.app.fetch(req);
    // domain refusals are counted by problem code (409/412/422), so a run shows what blocked the happy path
    const code = [403, 409, 412, 422].includes(res.status)
      ? (
          (await res
            .clone()
            .json()
            .catch(() => null)) as { code?: string } | null
        )?.code
      : undefined;
    record(req.method, new URL(req.url).pathname, code ? `${res.status}:${code}` : String(res.status));
    return res;
  },
  port: 0,
  hostname: "127.0.0.1",
});
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const reportDir = process.env.SCHEMATHESIS_REPORT_DIR ?? join(import.meta.dirname, "../../.schemathesis");
mkdirSync(reportDir, { recursive: true });
// The config file. "Accepted" statuses for schema-valid data: domain rules beyond the schema (a
// valid UUID that names nothing: 404; a cursor of another list or a NUL character: 422; ...). 412
// counts only where If-Match is a client value; whether the happy path really ran is checked below
// from the server-side tally, not assumed.
const accepted = ["2xx", "304", "401", "403", "404", "409", "410", "422", "428", "429"];
writeFileSync(
  join(reportDir, "schemathesis.toml"),
  [
    "[checks]",
    `positive_data_acceptance.expected-statuses = ${JSON.stringify(accepted)}`,
    // an invalid body over the body cap (uploadImportPart: data near its 874 kB maximum, JSON-escaped)
    // is refused with 413 before it is parsed
    `negative_data_rejection.expected-statuses = [400, 401, 403, 404, 405, 406, 409, 413, 415, 422, 428, 429]`,
    // a missing If-Match is 428 Precondition Required (RFC 6585), not 400
    `missing_required_header.expected-statuses = [400, 428]`,
    // Stateful links: the document's explicit links (create -> get/patch/sync/consent/deliveries,
    // ETag -> If-Match) plus Location headers. Field-name dependency inference is off: it links
    // nullable ids (an export's eventId is null for an all-events export) and Schemathesis 4.34 then
    // sends the literal "None" as a path parameter, a schema-invalid request it reports as ST202.
    "[phases.stateful.inference]",
    `algorithms = ["location-headers"]`,
    "",
    ...["updateLead", "updateWebhook"].flatMap((id) => [
      "[[operations]]",
      `include-operation-id = "${id}"`,
      `checks.positive_data_acceptance.expected-statuses = ${JSON.stringify([...accepted, "412"])}`,
      "",
    ]),
  ].join("\n"),
);

const args = [
  "--from",
  `schemathesis==${VERSION}`,
  "st",
  "--config-file",
  join(reportDir, "schemathesis.toml"),
  "run",
  `${base}/v1/openapi.json`,
  "--url",
  base,
  "-H",
  `Authorization: Bearer ${key}`,
  "--checks",
  "all",
  "--phases",
  "examples,coverage,fuzzing,stateful",
  "--max-examples",
  process.env.SCHEMATHESIS_MAX_EXAMPLES ?? "40",
  "--workers",
  "4",
  "--request-timeout",
  "15",
  "--generation-database",
  "none",
  "--report",
  "junit,ndjson",
  "--report-dir",
  reportDir,
  "--no-color",
  "--suppress-health-check",
  "filter_too_much,too_slow",
  ...(process.env.SCHEMATHESIS_SEED ? ["--seed", process.env.SCHEMATHESIS_SEED] : []),
];
console.log(`schemathesis ${VERSION} against ${base} (reports in ${reportDir})`);
const hookEnv = {
  SCHEMATHESIS_HOOKS: "st_hooks",
  PYTHONPATH: import.meta.dirname,
  ST_BASE: base,
  ST_TOKEN: key,
  ST_KEY_ID: created.id as string,
  ST_EVENT_ID: ws.eventId,
  ST_LEAD_IDS: leadIds.join(","),
  ST_WEBHOOK_ID: sub.json.id,
  ST_SANDBOX_WEBHOOK_ID: sandbox.json.id,
  ST_RX_URL: rx.url,
  ST_DELIVERY_IDS: deliveryIds!.join(","),
};
const code = await new Promise<number>((resolve) => {
  // PYTHONSAFEPATH: the hooks module is found through PYTHONPATH only, never the working directory
  const p = spawn("uvx", args, {
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, PYTHONSAFEPATH: "1", ...hookEnv },
  });
  p.on("exit", (c) => resolve(c ?? 1));
  p.on("error", (e) => {
    console.error(`could not start uvx (install uv): ${e.message}`);
    resolve(127);
  });
});
// Second pass: the console routes behind /v1 with a console role (the workspace owner, MFA): every
// phase but stateful, all checks. Left out: billing (needs Stripe: 503 here) and the attachment upload (its
// 2.7 MB string limit makes the coverage phase send a bare number as the body and call it valid) and the
// sign-out (it ends or narrows the very session the pass runs with; the first pass covers its contract), and the
// CRM connection (a private-app token is checked at HubSpot: 502 without a reachable account).
const OWNER_OPS = Object.values(doc.paths)
  .flatMap((item) => Object.values(item))
  .filter(
    (o) =>
      (o as { "x-console-route"?: string })["x-console-route"] &&
      !["createCheckout", "openBillingPortal", "uploadEmailAsset", "signOut", "createIntegration"].includes(
        o.operationId,
      ),
  )
  .map((o) => o.operationId);
const ownerArgs = args.map((a) =>
  a === `Authorization: Bearer ${key}`
    ? `Authorization: Bearer ${ws.ownerToken}`
    : a === "examples,coverage,fuzzing,stateful"
      ? "examples,coverage,fuzzing"
      : a,
);
// createWorkspace gives the owner more workspaces: name the run's one
ownerArgs.push("-H", `X-Tenant-Id: ${ws.tenantId}`);
for (const id of OWNER_OPS) ownerArgs.push("--include-operation-id", id);
const ownerCode =
  code !== 0 || process.env.SCHEMATHESIS_OWNER_PASS === "0"
    ? 0
    : await new Promise<number>((resolve) => {
        console.log(`\nschemathesis owner pass: ${OWNER_OPS.length} console operations`);
        const p = spawn("uvx", ownerArgs, {
          stdio: ["ignore", "inherit", "inherit"],
          env: { ...process.env, PYTHONSAFEPATH: "1", ...hookEnv, ST_TOKEN: ws.ownerToken },
        });
        p.on("exit", (c) => resolve(c ?? 1));
        p.on("error", () => resolve(127));
      });
server.close();
await rx.stop();
await h.stop();
// server-side errors of the run (the 5xx Schemathesis reports, with their cause)
for (const l of logLines) if (l.includes('"level":"error"') && l.includes("unhandled")) console.error(l.slice(0, 800));

// The happy path must have run. Per operation: requests, 2xx share, statuses.
const rows = Object.entries(tally)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([op, st]) => {
    const n = Object.values(st).reduce((a, b) => a + b, 0);
    const ok = Object.entries(st)
      .filter(([c]) => parseInt(c, 10) < 300)
      .reduce((a, [, v]) => a + v, 0);
    // requests refused for their shape (400 validation, 401, 415, 428) are the negative cases
    const shaped = Object.entries(st)
      .filter(([c]) => ["400", "401", "415", "428"].includes(c))
      .reduce((a, [, v]) => a + v, 0);
    const valid = n - shaped;
    return { op, n, ok, valid, share: valid ? ok / valid : 0, st };
  });
console.log("\nper-operation status distribution (server side; share = 2xx / requests not refused for their shape):");
for (const r of rows)
  console.log(
    `  ${r.op.padEnd(24)} ${String(r.n).padStart(5)}  2xx ${String(r.ok).padStart(4)}/${String(r.valid).padEnd(4)} ${(100 * r.share).toFixed(0).padStart(3)} %  ${JSON.stringify(r.st)}`,
  );
writeFileSync(join(reportDir, "status-distribution.json"), JSON.stringify(rows, null, 2));
// write paths that would otherwise go unexercised need a real share; every operation needs some 2xx
// (redeliver: 409 delivery_in_progress while a redelivery of the same delivery is queued is correct)
// (createEvent: owner/admin only, the run's API key gets 403 by design)
const NEED_SHARE: Record<string, number> = {
  createLead: 0.15,
  updateLead: 0.25,
  redeliverWebhook: 0.15,
  getWebhookDelivery: 0.25,
  verifyWebhook: 0.25,
};
// (the console routes behind /v1 need console roles; the run's API key gets 403 by design. Their happy
// path runs in tests/office/v1-console.int.test.ts; tests/contract/openapi-fuzz.int.test.ts fuzzes them with the owner.)
const BRIDGED = new Set(
  Object.values(doc.paths).flatMap((item) =>
    Object.values(item)
      .filter((o) => (o as { "x-console-route"?: string })["x-console-route"])
      .map((o) => o.operationId),
  ),
);
const EXEMPT = new Set(["createEvent", "(other)", ...BRIDGED]);
const problems = rows
  .filter((r) => !EXEMPT.has(r.op) && (r.ok === 0 || r.share < (NEED_SHARE[r.op] ?? 0)))
  .map((r) => `${r.op}: ${r.ok}/${r.valid} 2xx`);
for (const op of Object.keys(NEED_SHARE)) if (!tally[op]) problems.push(`${op}: never called`);
if (problems.length) console.error(`happy paths not exercised enough: ${problems.join("; ")}`);
process.exit(code !== 0 ? code : ownerCode !== 0 ? ownerCode : problems.length ? 3 : 0);
