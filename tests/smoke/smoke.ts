// HTTP smoke test of the capture flow against a running server (AUTH_MODE=dev, seeded demo tenant).
//   pnpm smoke [baseUrl]     default http://localhost:8787
import { randomUUID } from "node:crypto";

const base = process.argv[2] ?? process.env.SMOKE_URL ?? `http://localhost:${process.env.PORT ?? 8787}`;
const owner = process.env.SEED_OWNER_EMAIL ?? "owner@demo.test";
const step = (msg: string, extra: unknown = "") => console.log(`ok  ${msg}`, extra);
async function call(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      ...headers,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

await call("GET", "/api/health");
step("health");
const { token } = await call("POST", "/api/dev/login", undefined, { email: owner, mfa: true });
const me = await call("GET", "/api/me", token);
step("owner login", me.principal);
const key = await call("POST", "/api/api-keys", token, {
  name: "smoke",
  scopes: ["tenant.read", "event.read", "lead.capture", "lead.read", "lead.export", "extract.run"],
  expiresInDays: 1,
});
step("device key issued", key.id);
const cfg = await call("GET", "/api/config", key.key);
step("config", { event: cfg.event.name, mode: cfg.mode });
const png = "data:image/png;base64,iVBORw0KGgo=";
const ex = await call("POST", "/api/extract", key.key, { image: png });
step("extract (online fast path)", { model: ex.model, provenance: ex.provenance });
const traceId = randomUUID().replaceAll("-", "");
const mk = (over: Record<string, unknown>) => ({
  id: randomUUID(),
  eventId: cfg.event.id,
  source: "manual",
  contact: {
    firstName: "Smoke",
    lastName: `Test-${Date.now()}`,
    email: `smoke-${Date.now()}@example.test`,
    company: "Smoke AG",
  },
  answers: { interest: ["Drives"], followup: "Offer", timeline: "< 3 months", budget: true },
  consent: { marketingEmail: true, capturedAt: new Date().toISOString(), noticeVersion: "smoke" },
  capturedBy: "smoke",
  capturedAt: new Date().toISOString(),
  completedAt: new Date().toISOString(),
  ...over,
});
const manual = mk({});
const card = mk({ source: "card", contact: {}, cardImage: png });
for (const l of [manual, card])
  await call("PUT", `/api/leads/${l.id}`, key.key, l, { traceparent: `00-${traceId}-00f067aa0ba902b7-01` });
await call("PUT", `/api/leads/${manual.id}`, key.key, manual);
step("2 leads PUT (+1 idempotent replay)");
const t0 = Date.now();
let leads: any[] = [];
while (Date.now() - t0 < 20_000) {
  leads = (await call("GET", "/api/leads", key.key)).filter((l: any) => l.id === manual.id || l.id === card.id);
  if (leads.length === 2 && leads.every((l) => l.sync.status === "synced")) break;
  await new Promise((r) => setTimeout(r, 250));
}
if (!leads.every((l) => l.sync.status === "synced"))
  throw new Error(`not synced: ${JSON.stringify(leads.map((l) => l.sync))}`);
step(
  `both synced to CRM in ${Date.now() - t0} ms`,
  leads.map((l) => ({ source: l.source, sync: l.sync.action, crmId: l.sync.crmId, traceId: l.traceId })),
);
const log = await call("GET", `/api/leads/${card.id}/log`, key.key);
step(
  "card lead log",
  log.map((x: any) => x.msg),
);
const csv: string = await call("GET", "/api/leads.csv", key.key);
if (!csv.includes(String(manual.contact.lastName))) throw new Error("CSV misses the lead");
step("CSV export", `${csv.split("\n").length - 1} rows`);
const crm = await call("GET", "/api/crm", token);
step("fake CRM", `${Object.keys(crm.contacts).length} contacts, ${crm.notes.length} notes`);
const v = await call("GET", "/api/audit/verify", token);
if (!v.ok) throw new Error(`audit chain broken: ${JSON.stringify(v)}`);
step("audit chain verifies", v);
await call("DELETE", `/api/api-keys/${key.id}`, token);
const revoked = await fetch(`${base}/api/config`, { headers: { authorization: `Bearer ${key.key}` } });
if (revoked.status !== 401) throw new Error("revoked key still accepted");
step("device key revoked -> 401");
console.log("SMOKE PASSED");
