// E2E helpers: API seeding (dev login, workspace, API key, leads), UI sign-in, axe scan, screenshots.
import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { BASE, ROOT, WEBHOOK_SECRET } from "./env.ts";
import { signWebhook } from "../../apps/api/src/billing/stripe.ts";

const require = createRequire(import.meta.url);
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
/** E2E screenshots: run output, git-ignored (the curated README set is docs/screenshots, from pnpm design:showcase) */
export const SHOTS = join(ROOT, "tools/design/out/console-e2e");
mkdirSync(SHOTS, { recursive: true });

export const uid = () => randomUUID().slice(0, 8);

export async function call(
  request: APIRequestContext,
  method: string,
  path: string,
  o: { token?: string; tenant?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.tenant) headers["x-tenant-id"] = o.tenant;
  const r = await request.fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(o.body !== undefined ? { data: o.body } : {}),
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status(), json, text };
}

export async function login(request: APIRequestContext, email: string) {
  return (await call(request, "POST", "/api/dev/login", { body: { email, mfa: true } })).json.token as string;
}

export const QUESTIONNAIRE = {
  id: "q1",
  title: "B2B",
  questions: [
    {
      id: "interest",
      label: "What is the visitor interested in?",
      type: "multi",
      options: ["Drives", "Sensors", "Service"],
      required: true,
    },
    {
      id: "timeline",
      label: "When do they plan to buy?",
      type: "single",
      options: ["< 3 months", "3-12 months", "> 12 months"],
    },
    { id: "budget", label: "Budget available?", type: "boolean" },
  ],
  scoreRules: [
    { question: "timeline", equals: "< 3 months", points: 40 },
    { question: "budget", equals: true, points: 40 },
  ],
};

/** A seeded workspace: owner, one event with dates and questionnaire, a device API key. */
export async function workspace(request: APIRequestContext, name = `Seed ${uid()}`) {
  const ownerEmail = `owner-${uid()}@e2e.test`;
  const token = await login(request, ownerEmail);
  const t = await call(request, "POST", "/api/tenants", { token, body: { name } });
  expect(t.status, t.text).toBe(201);
  const tenantId = t.json.tenant.id as string;
  const ev = await call(request, "POST", "/api/events", {
    token,
    body: {
      slug: `hm-${uid()}`,
      name: "Hannover Messe 2027",
      startsOn: "2027-04-12",
      endsOn: "2027-04-16",
      questionnaire: QUESTIONNAIRE,
    },
  });
  expect(ev.status, ev.text).toBe(201);
  const key = await call(request, "POST", "/api/api-keys", {
    token,
    body: {
      name: "device",
      scopes: ["tenant.read", "event.read", "lead.capture", "lead.read", "lead.export", "extract.run"],
    },
  });
  return { token, tenantId, ownerEmail, eventId: ev.json.id as string, deviceKey: key.json.key as string };
}

/** an event pass bought through Checkout (stripe-mock) and activated by a signed webhook */
export async function grantPass(request: APIRequestContext, ws: Awaited<ReturnType<typeof workspace>>) {
  const co = await call(request, "POST", "/api/billing/checkout", {
    token: ws.token,
    body: { plan: "event_s", eventId: ws.eventId },
  });
  expect(co.status, co.text).toBe(201);
  const lic = (await call(request, "GET", "/api/billing", { token: ws.token })).json.licences.find(
    (l: any) => l.id === co.json.licenceId,
  );
  const raw = JSON.stringify({
    id: `evt_e2e_${uid().replace(/-/g, "")}`,
    type: "checkout.session.completed",
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: lic.checkoutSessionId,
        object: "checkout.session",
        amount_total: lic.amountCents,
        currency: lic.currency,
        payment_status: "paid",
        payment_intent: `pi_e2e${uid().replace(/-/g, "")}`,
        metadata: { tenant_id: ws.tenantId, licence_id: lic.id },
      },
    },
  });
  const r = await request.fetch(`${BASE}/api/billing/webhook`, {
    method: "POST",
    headers: { "stripe-signature": signWebhook(raw, WEBHOOK_SECRET), "content-type": "application/json" },
    data: raw,
  });
  expect((await r.json()).outcome).toBe("activated");
}

/** booth consent with the visitor's signature */
export const signedConsent = () => ({
  marketingEmail: true,
  capturedAt: new Date().toISOString(),
  noticeVersion: "default-v1",
  language: "en",
  signature: "M0 0 L10 10",
});

export function lead(eventId: string, over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    eventId,
    source: "card",
    contact: {
      firstName: "Anna",
      lastName: "Becker",
      email: `anna.${uid()}@kessler.test`,
      company: "Kessler Antriebe GmbH",
    },
    answers: { interest: ["Drives"], timeline: "< 3 months", budget: true },
    capturedBy: "booth-1",
    capturedAt: now,
    completedAt: now,
    ...over,
  };
}

export async function putLead(request: APIRequestContext, key: string, l: ReturnType<typeof lead>) {
  const r = await call(request, "PUT", `/api/leads/${l.id}`, { token: key, body: l });
  expect(r.status, r.text).toBe(200);
  return l;
}

export async function until<T>(fn: () => Promise<T>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** CSP violations or uncaught errors in the page fail the test. */
export function watchConsole(page: Page) {
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && /Content Security Policy|Refused to/.test(m.text())) problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  return problems;
}

export async function signIn(page: Page, email: string, opts: { tenantId?: string } = {}) {
  await page.goto("/console/");
  await page.getByLabel(/Work e-mail|Geschäftliche E-Mail/).fill(email);
  await page.getByRole("button", { name: /^(Sign in|Anmelden)$/ }).click();
  if (opts.tenantId) {
    // a single membership selects itself; with several, open the seeded one
    await page.waitForLoadState("networkidle");
  }
}

// @relation(TST-063, REQ-NF-022, scope=range_start)
/** axe-core on the current page, WCAG 2.x A/AA rules; 0 critical and 0 serious. */
export async function axe(page: Page, label: string) {
  await page.evaluate(AXE);
  const res = await page.evaluate(async () => {
    // @ts-expect-error axe is injected above
    const r = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return r.violations.map((v: any) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 3).map((n: any) => n.target.join(" ")),
    }));
  });
  const bad = res.filter((v: any) => v.impact === "critical" || v.impact === "serious");
  axeLog.push({
    screen: label,
    violations: res.length,
    criticalOrSerious: bad.length,
    ids: res.map((v: any) => `${v.id}:${v.impact}`),
  });
  // cumulative evidence across spec files (setup.ts resets the file)
  const prev = existsSync(AXE_FILE) ? (JSON.parse(readFileSync(AXE_FILE, "utf8")) as unknown[]) : [];
  writeFileSync(AXE_FILE, JSON.stringify([...prev, axeLog[axeLog.length - 1]], null, 2) + "\n");
  expect(bad, `${label}: ${JSON.stringify(bad, null, 1)}`).toEqual([]);
}
// @relation(TST-063, REQ-NF-022, scope=range_end)
export const AXE_FILE = join(ROOT, "test-results/console-axe.json");
export const axeLog: { screen: string; violations: number; criticalOrSerious: number; ids: string[] }[] = [];

export async function shot(page: Page, name: string) {
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}
