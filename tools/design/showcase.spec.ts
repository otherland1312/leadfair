// The curated console screenshots in docs/screenshots (README, showcase): one demo workspace with a believable
// fair day, shot in light and dark at 1440 × 900. All people, companies and addresses are invented.
// Run: pnpm design:showcase (uses the console E2E environment: tests/console/env.ts and setup.ts).
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ROOT } from "../../tests/console/env.ts";
import { call, grantPass, lead, login, signedConsent, until } from "../../tests/console/helpers.ts";
import { closeOwner, confirmDoi, doiSent, owner, publishDns } from "../../tests/console/mail-helpers.ts";

const OUT = join(ROOT, "docs/screenshots");
const QUESTIONNAIRE = {
  id: "q1",
  title: "Booth conversation",
  questions: [
    {
      id: "topic",
      label: "Topic of the conversation",
      type: "single",
      options: ["New line", "Replacement", "Service"],
      intention: true,
    },
    {
      id: "interest",
      label: "What is the visitor interested in?",
      type: "multi",
      options: ["Servo drives", "Gear motors", "Retrofit", "Service contract"],
      required: true,
    },
    {
      id: "timeline",
      label: "When do they plan to buy?",
      type: "single",
      options: ["< 3 months", "3-12 months", "> 12 months"],
    },
    { id: "budget", label: "Budget approved?", type: "boolean" },
  ],
  scoreRules: [
    { question: "timeline", equals: "< 3 months", points: 40 },
    { question: "timeline", equals: "3-12 months", points: 20 },
    { question: "budget", equals: true, points: 40 },
    { question: "topic", equals: "New line", points: 10 },
    { question: "interest", includes: "Servo drives", points: 10 },
  ],
};

/** first, last, company, source, rating, contact type, minutes ago, captured by (index into STAFF), answers */
const VISITORS: [string, string, string, string, string | null, string, number, number, Record<string, unknown>][] = [
  [
    "Anna",
    "Becker",
    "Brandt Fördertechnik GmbH",
    "card",
    "A",
    "prospect",
    12,
    0,
    { topic: "New line", interest: ["Servo drives", "Retrofit"], timeline: "< 3 months", budget: true },
  ],
  [
    "Kenji",
    "Sato",
    "Daido Robotics Europe",
    "badge",
    "A",
    "customer",
    25,
    1,
    { topic: "New line", interest: ["Servo drives"], timeline: "< 3 months", budget: true },
  ],
  [
    "Marta",
    "Kowalska",
    "Pol-Logistyka Sp. z o.o.",
    "card",
    "B",
    "prospect",
    41,
    0,
    { topic: "Replacement", interest: ["Gear motors"], timeline: "3-12 months", budget: false },
  ],
  [
    "Pierre",
    "Lambert",
    "Arvel Automation SAS",
    "qr",
    "A",
    "prospect",
    58,
    2,
    { topic: "New line", interest: ["Retrofit", "Service contract"], timeline: "< 3 months", budget: true },
  ],
  [
    "Lena",
    "Hoffmann",
    "Hoffmann Fluidtechnik KG",
    "badge",
    "B",
    "customer",
    77,
    1,
    { topic: "Service", interest: ["Service contract"], timeline: "3-12 months" },
  ],
  [
    "Tomás",
    "Ortega",
    "Ortega Packaging S.L.",
    "card",
    "C",
    "prospect",
    96,
    2,
    { topic: "Replacement", interest: ["Gear motors"], timeline: "> 12 months" },
  ],
  [
    "Sofia",
    "Lindqvist",
    "Nordvik Maskin AB",
    "card",
    "B",
    "prospect",
    130,
    0,
    { topic: "New line", interest: ["Servo drives", "Gear motors"], timeline: "3-12 months", budget: false },
  ],
  [
    "David",
    "Okafor",
    "Okafor Engineering Ltd",
    "badge",
    null,
    "prospect",
    155,
    1,
    { topic: "Service", interest: ["Retrofit"] },
  ],
  [
    "Elif",
    "Yılmaz",
    "Yılmaz Makina A.Ş.",
    "card",
    "A",
    "customer",
    190,
    2,
    { topic: "New line", interest: ["Servo drives"], timeline: "< 3 months", budget: true },
  ],
  [
    "Jan",
    "de Vries",
    "Vries Intralogistiek B.V.",
    "qr",
    "C",
    "competitor",
    240,
    0,
    { topic: "Replacement", interest: ["Gear motors"], timeline: "> 12 months" },
  ],
];
/** e-mail consent per visitor (same order as VISITORS): confirmed by the DOI mail, spoken yes still waiting for
 * the visitor's click, or no consent */
const CONSENT: ("confirmed" | "pending" | "none")[] = [
  "confirmed",
  "confirmed",
  "pending",
  "confirmed",
  "pending",
  "none",
  "confirmed",
  "none",
  "pending",
  "none",
];
const STAFF = [
  ["jonas.weber@kessler.example", "Jonas Weber", "booth_staff"],
  ["nadine.kraft@kessler.example", "Nadine Kraft", "booth_staff"],
  ["tim.brenner@kessler.example", "Tim Brenner", "event_manager"],
] as const;
const OWNER_EMAIL = "maria.schulz@kessler.example";

async function seed(request: APIRequestContext) {
  const token = await login(request, OWNER_EMAIL);
  const t = await call(request, "POST", "/api/tenants", { token, body: { name: "Kessler Antriebe GmbH" } });
  expect(t.status, t.text).toBe(201);
  const tenantId = t.json.tenant.id as string;
  const ev = await call(request, "POST", "/api/events", {
    token,
    body: {
      slug: "demo-expo-2027",
      name: "Demo Expo 2027",
      startsOn: "2027-04-12",
      endsOn: "2027-04-16",
      questionnaire: QUESTIONNAIRE,
    },
  });
  expect(ev.status, ev.text).toBe(201);
  const eventId = ev.json.id as string;
  const sql = (q: string, p: unknown[] = []) => owner(tenantId, async (c) => (await c.query(q, p)).rows);
  // a paid pass and a verified sending domain, so that a spoken yes at the booth sends the confirmation mail
  const ws = { token, tenantId, eventId, ownerEmail: OWNER_EMAIL, deviceKey: "" };
  // the hosted edition sends only with a paid pass; the self-hosted edition has no billing routes
  if ((await call(request, "GET", "/api/billing", { token })).status === 200) await grantPass(request, ws);
  await sql("update tenant set created_at = now() - interval '10 days' where id = $1", [tenantId]);
  const dom = await call(request, "POST", "/api/mail/domain", { token, body: { domain: "kessler.example" } });
  expect(dom.status, dom.text).toBe(201);
  publishDns(dom.json.domain.records);
  const policy = await call(request, "PUT", "/api/mail/policy", {
    token,
    body: {
      doiTiming: "on_sync",
      doiReminderDays: 3,
      doiExpiryDays: 14,
      noticeMail: false,
      privacyUrl: "https://kessler.example/privacy",
      contactEmail: "privacy@kessler.example",
    },
  });
  expect(policy.status, policy.text).toBe(200);
  expect((await call(request, "POST", "/api/mail/domain/verify", { token })).json.active).toBe(true);
  await sql("update app_user set display_name = 'Maria Schulz' where email = $1", [OWNER_EMAIL]);
  const staff: { userId: string; token: string }[] = [];
  for (const [email, name, role] of STAFF) {
    const m = await call(request, "POST", "/api/members", { token, body: { email, role } });
    expect(m.status, m.text).toBe(201);
    await sql("update app_user set display_name = $2 where id = $1", [m.json.userId, name]);
    staff.push({ userId: m.json.userId as string, token: await login(request, email) });
  }
  const ids: string[] = [];
  for (const [n, [first, last, company, source, rating, type, minutesAgo, by, answers]] of VISITORS.entries()) {
    const id = randomUUID();
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const domain = company
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 24);
    const body = lead(eventId, {
      id,
      source,
      answers,
      capturedAt: at,
      completedAt: at,
      ...(CONSENT[n] === "none" ? {} : { consent: { ...signedConsent(), capturedAt: at } }),
      contact: {
        firstName: first,
        lastName: last,
        company,
        email: `${first
          .toLowerCase()
          .normalize("NFD")
          .replace(/[^a-z]/g, "")}@${domain}.example`,
      },
    });
    const r = await call(request, "PUT", `/api/leads/${id}`, { token: staff[by]!.token, tenant: tenantId, body });
    expect(r.status, r.text).toBe(200);
    await sql("update lead set rating = $2, contact_type = $3 where id = $1", [id, rating, type]);
    // the confirmation mail goes out on sync; the demo stands in for the visitor's click (as in the console tests)
    if (CONSENT[n] === "confirmed") await confirmDoi(ws, id);
    else if (CONSENT[n] === "pending") await doiSent(ws, id);
    ids.push(id);
  }
  // the sales lead takes the hot ones; one stays in "Needs owner"
  const own = (i: number, who: number) =>
    sql("update lead set owner_user_id = $2, owner_label = $3, owner_source = 'manual' where id = $1", [
      ids[i],
      staff[who]!.userId,
      STAFF[who]![1],
    ]);
  for (const i of [0, 1, 3, 8]) await own(i, 2);
  for (const i of [2, 4, 6]) await own(i, 0);
  await sql("update lead set owner_user_id = null, owner_label = null where id = $1", [ids[7]]);
  await until(async () => {
    const all = await Promise.all(
      ids.map(async (id) => (await call(request, "GET", `/api/leads/${id}`, { token })).json?.sync?.status),
    );
    return all.every((s) => s === "synced");
  }, 60_000);
  return { tenantId, eventId, firstLead: ids[0]! };
}

async function shoot(page: Page, name: string) {
  for (const theme of ["light", "dark"] as const) {
    await page.getByTestId("console-theme").selectOption(theme);
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(OUT, `console-${name}-${theme}.png`) });
  }
  await page.getByTestId("console-theme").selectOption("light");
}

test("curated console screenshots (light and dark)", async ({ page, request }) => {
  test.setTimeout(240_000);
  mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  const ws = await seed(request);
  await page.goto("/console/");
  await page.getByLabel(/Work e-mail/).fill(OWNER_EMAIL);
  await page.getByRole("button", { name: /^Sign in$/ }).click();
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();

  await page.goto(`/console/leads?event=${ws.eventId}`);
  await expect(page.getByRole("link", { name: "Anna Becker" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await shoot(page, "leads");

  await page.getByRole("link", { name: "Anna Becker" }).click();
  await expect(page.getByRole("heading", { name: "Anna Becker" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await shoot(page, "lead");

  await page.getByRole("link", { name: "Live analytics", exact: true }).click();
  await expect(page.getByTestId("debrief-counters")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await shoot(page, "analytics");

  await page.getByRole("link", { name: "Setup", exact: true }).click();
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(OUT, "console-setup-light.png") });
  await closeOwner();
});
