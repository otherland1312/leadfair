// @relation(US-301-AC1, US-219-AC5, US-312-AC1, US-302-AC1, US-311-AC1, US-332-AC2, US-334-AC1, US-336-AC2, US-405-AC1, US-315-AC1, US-344-AC2, US-421-AC2, US-416-AC2, US-337, scope=file)
// Console office (Playwright, e2e-web): the grid and the A-list (AC2), inline edit
// , Review → Low confidence with the card and Same person? (AC3), CRM error
// groups (AC3), the CRM card, AI provenance, delete
// , Needs owner, webhook replay, the console gate and the
// incident banner. Fixtures that need states the mock LLM cannot produce are written with the owner role.
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { axe, call, lead, login, putLead, shot, signIn, uid, until, watchConsole, workspace } from "./helpers.ts";
import { owner } from "./mail-helpers.ts";
import { Receiver } from "../helpers/webhooks.ts";
import { BASE } from "./env.ts";

type Ws = Awaited<ReturnType<typeof workspace>>;
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const q1 = (ws: Ws, sql: string, p: unknown[] = []) => owner(ws.tenantId, async (c) => (await c.query(sql, p)).rows);
const synced = (request: APIRequestContext, ws: Ws, id: string) =>
  until(
    async () => (await call(request, "GET", `/api/leads/${id}`, { token: ws.token })).json?.sync?.status === "synced",
    30_000,
  );

async function memberToken(request: APIRequestContext, ws: Ws, email: string, role: string, displayName?: string) {
  const m = await call(request, "POST", "/api/members", { token: ws.token, body: { email, role } });
  expect(m.status, m.text).toBe(201);
  if (displayName) await q1(ws, "update app_user set display_name = $2 where id = $1", [m.json.userId, displayName]);
  return { userId: m.json.userId as string, token: await login(request, email) };
}

// @relation(US-301-AC1, US-219-AC5, scope=range_start)
test("after the event the grid opens on the A-list: rating A, customers + prospects, sorted by rating then time; the score is a hint beside the rating", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  const past = await call(request, "POST", "/api/events", {
    token: ws.token,
    body: {
      slug: `past-${uid()}`,
      name: "Motek 2026",
      startsOn: "2026-10-05",
      endsOn: "2026-10-08",
      questionnaire: (await call(request, "GET", `/api/events/${ws.eventId}`, { token: ws.token })).json.questionnaire,
    },
  });
  expect(past.status, past.text).toBe(201);
  const ev = past.json.id as string;
  const mk = async (first: string, rating: string | null, type: string | null, minutesAgo: number) => {
    const l = await putLead(
      request,
      ws.deviceKey,
      lead(ev, {
        contact: {
          firstName: first,
          lastName: "Messe",
          email: `${first.toLowerCase()}@alist.test`,
          company: `${first} GmbH`,
        },
        capturedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      }),
    );
    await q1(ws, "update lead set rating = $2, contact_type = $3 where id = $1", [l.id, rating, type]);
    return l;
  };
  const older = await mk("Anton", "A", "customer", 30);
  const newer = await mk("Alma", "A", null, 5); // unset type = prospect
  await mk("Bodo", "B", "customer", 10);
  await mk("Agnes", "A", "competitor", 3);
  await mk("Carl", null, "prospect", 1);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto(`/console/leads?event=${ev}`);
  await expect(page.getByText(/The event is over: this is the A-list/)).toBeVisible();
  await expect(page).toHaveURL(/rating=top/); // "top level first", whatever the scale calls it
  const rows = page.getByTestId("grid-row");
  await expect(rows).toHaveCount(2);
  // rating then time: both A, the newer first
  await expect(rows.nth(0)).toContainText("Alma Messe");
  await expect(rows.nth(1)).toContainText("Anton Messe");
  await expect(rows.nth(0)).toContainText("Prospect");
  await expect(rows.nth(1)).toContainText("Customer");
  // The computed score is a muted hint beside the letter, never instead of it
  await expect(rows.nth(0).getByLabel("Rating Hot")).toBeVisible(); // a stored A is the first level of the default scale
  await expect(rows.nth(0).getByText(/^score \d+$/)).toBeVisible();
  await axe(page, "office-grid-alist");
  await shot(page, "office-01-grid-alist");
  // "Show all" leaves the A-list; the chips rebuild it in two clicks
  await page.getByRole("button", { name: "Show all leads" }).click();
  await expect(rows).toHaveCount(5);
  await page.getByRole("button", { name: "Hot", exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.getByRole("button", { name: "Customer + Prospect" }).click();
  await expect(rows).toHaveCount(2);
  void older;
  void newer;
  expect(problems).toEqual([]);
});
// @relation(US-301-AC1, US-219-AC5, scope=range_end)

// @relation(US-301-AC2, scope=range_start)
test("a conversation in the CRM shows captured-by as the person's name (never a key or e-mail), answers, notes and the card image", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const jonas = await memberToken(request, ws, `jonas.weber.${uid()}@kessler.test`, "booth_staff", "Jonas Weber");
  const id = randomUUID();
  const r = await call(request, "PUT", `/api/leads/${id}`, {
    token: jonas.token,
    tenant: ws.tenantId,
    body: lead(ws.eventId, {
      id,
      source: "card",
      cardImage: PNG,
      contact: { firstName: "Hanna", lastName: "Hoff", email: `hanna.${uid()}@hoff.test`, company: "Hoff Antriebe" },
    }),
  });
  expect(r.status, r.text).toBe(200);
  await q1(
    ws,
    "insert into note_entry (tenant_id, id, lead_id, author_principal, author_label, body, created_at, hlc, visibility) values ($1, $2, $3, $4, 'Jonas Weber', 'Wants a quote for 40 drives', now(), $5, 'team')",
    [ws.tenantId, randomUUID(), id, `user:${jonas.userId}`, `${String(Date.now()).padStart(15, "0")}.000001.e2e`],
  );
  // The morning after, the conversation is in the CRM; its card photo is still there
  await synced(request, ws, id);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto(`/console/leads/${id}`);
  await expect(page.getByRole("heading", { name: "Hanna Hoff" })).toBeVisible();
  await expect(page.getByTestId("crm-line")).toBeVisible();
  await expect(page.getByTestId("captured-by")).toHaveText("Captured by Jonas Weber");
  await expect(page.getByTestId("captured-by")).not.toContainText("@");
  await expect(page.getByText("Wants a quote for 40 drives")).toBeVisible();
  await expect(page.getByRole("img", { name: "Business card of Hanna Hoff" })).toBeVisible();
  await expect(page.getByText("What is the visitor interested in?")).toBeVisible();
  await expect(page.getByText("Drives", { exact: true })).toBeVisible();
  await axe(page, "office-lead-detail");
  await shot(page, "office-02-lead-detail");
});
// @relation(US-301-AC2, scope=range_end)

// @relation(US-312-AC1, US-205b, scope=range_start)
test("inline edit: saved on blur, audited, on the owner's phone, and corrected in the CRM (rule)", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Ede", lastName: "Edit", email: `ede.${uid()}@edit.test`, company: "Edit GmbH" },
    }),
  );
  await synced(request, ws, l.id);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const company = page.getByLabel("Company", { exact: true });
  await expect(company).toHaveValue("Edit GmbH");
  await company.fill("Edit Antriebe GmbH");
  await company.press("Tab");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const audit = await q1(ws, "select diff from audit_log where entity_id = $1 and action = 'lead.updated'", [l.id]);
  expect(audit.length).toBe(1);
  expect(audit[0].diff.fields).toEqual(["contact.company"]);
  // The phone gets it: the sync projection carries the new value with a field clock
  await until(async () => {
    const v = (
      await q1(ws, "select company, field_hlc ? 'contact.company' as clock from sync.lead_v where id = $1", [l.id])
    )[0];
    return v?.company === "Edit Antriebe GmbH" && v.clock;
  });
  // The CRM: leadfair wrote "Edit GmbH", so the correction overwrites it (guarded)
  await until(async () => {
    const crm = (await call(request, "GET", "/api/crm", { token: ws.token })).json;
    return Object.values(crm.contacts ?? {}).some((c: any) => c.company === "Edit Antriebe GmbH");
  }, 30_000);
});
// @relation(US-312-AC1, US-205b, scope=range_end)

// @relation(US-312-AC1, scope=range_start)
test("two fields fixed in one pass are both saved; a colleague's change of another field never throws the typed value away", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Quinn",
        lastName: "Quick",
        email: `q.${uid()}@quick.test`,
        company: "Quick AG",
        city: "Hannover",
      },
    }),
  );
  await synced(request, ws, l.id);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const jt = page.getByLabel("Job title", { exact: true });
  await expect(jt).toBeEditable();
  await jt.fill("Head of Purchasing");
  await jt.press("Tab");
  const ph = page.getByLabel("Phone", { exact: true });
  await ph.fill("+49 511 4711");
  await ph.press("Tab");
  await expect(page.getByText("Saved", { exact: true })).toHaveCount(2);
  await expect(page.getByText(/changed .* meanwhile/)).toHaveCount(0);
  const v1lead = async () => (await call(request, "GET", `/v1/leads/${l.id}`, { token: ws.token })).json.contact;
  await until(
    async () => (await v1lead()).phone === "+49 511 4711" && (await v1lead()).jobTitle === "Head of Purchasing",
  );
  // a colleague changes the website while this page is open; then City is edited here
  // The ETag covers the lead and its CRM state: the CRM push of the two edits above may still bump it between GET and
  // PATCH (CI hourly: 412). The colleague is an API client and does what the contract says: re-read on 412, try again
  let pr = null as Awaited<ReturnType<typeof request.fetch>> | null;
  for (let i = 0; i < 5 && pr?.status() !== 200; i++) {
    const g = await request.fetch(`${BASE}/v1/leads/${l.id}`, { headers: { authorization: `Bearer ${ws.token}` } });
    pr = await request.fetch(`${BASE}/v1/leads/${l.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${ws.token}`,
        "if-match": g.headers()["etag"]!,
        "content-type": "application/json",
      },
      data: { policy: "overwrite", contact: { website: "https://quick.example" } },
    });
    if (pr.status() !== 200) expect(pr.status(), "only a changed lead refuses the write").toBe(412);
  }
  expect(pr!.status()).toBe(200);
  const city = page.getByLabel("City", { exact: true });
  await city.fill("Langenhagen");
  await city.press("Tab");
  await expect(page.getByText("Saved", { exact: true })).toHaveCount(3);
  await expect(city).toHaveValue("Langenhagen");
  await expect(page.getByText(/changed .* meanwhile/)).toHaveCount(0);
  await until(async () => (await v1lead()).city === "Langenhagen");
  expect((await v1lead()).website).toBe("https://quick.example");
});
// @relation(US-312-AC1, scope=range_end)

// @relation(US-334-AC1, US-336-AC2, scope=range_start)
test("the CRM card: deep link, 'in CRM after n s' and the history in sentences", async ({ page, request }) => {
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Kurt",
        lastName: "Card",
        email: `kurt.${uid()}@kessler.test`,
        company: "Kessler Antriebe",
      },
    }),
  );
  await synced(request, ws, l.id);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const line = page.getByTestId("crm-line");
  await expect(line).toContainText(/in CRM after \d+ s/);
  await expect(line.getByRole("link", { name: /Open in/ })).toHaveAttribute(
    "href",
    /^https:\/\/crm\.fake\.test\/contact\//,
  );
  await expect(page.getByTestId("crm-history")).toContainText(
    /created contact, (created|linked) company Kessler Antriebe/,
  );
  await expect(page.getByTestId("crm-history")).not.toContainText(/fake-c\d/);
});
// @relation(US-334-AC1, US-336-AC2, scope=range_end)

// @relation(US-405-AC1, scope=range_start)
test("an AI-filled value shows model, provider, region, prompt version and confidence on the lead page", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      source: "card",
      contact: {
        firstName: "Ida",
        lastName: "Ki",
        email: `ida.${uid()}@ki.test`,
        company: "KI AG",
        jobTitle: "Einkauf",
      },
    }),
  );
  const prov = {
    model: "claude-haiku-4-5",
    route: "bedrock-eu-central-1",
    region: "eu-central-1",
    promptVersion: "card-v7",
    source: "fast",
    inferred: false,
    issues: [],
  };
  await q1(
    ws,
    "insert into extraction_run (tenant_id, id, lead_id, trigger, input_hash, model, route, region, prompt_version, fallback_used, authoritative, fields, needs_review, review_reasons, timings) values ($1, $2, $3, 'api', 'x', 'claude-haiku-4-5', 'bedrock-eu-central-1', 'eu-central-1', 'card-v7', false, true, $4, '{}', '{}', '{}')",
    [
      ws.tenantId,
      randomUUID(),
      l.id,
      { jobTitle: { ...prov, confidence: 0.62 }, lastName: { ...prov, confidence: 0.98 } },
    ],
  );
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const jt = page.getByTestId("ai-provenance").locator('[data-field="jobTitle"]');
  for (const s of [
    "Einkauf",
    "claude-haiku-4-5",
    "bedrock-eu-central-1",
    "eu-central-1",
    "card-v7",
    "unsure (62 %)",
    "AI value, not confirmed by a person",
  ])
    await expect(jt).toContainText(s);
  for (const s of ["Model", "Provider", "Region", "Prompt version", "Confidence"])
    await expect(jt.getByText(s, { exact: true })).toBeVisible();
});
// @relation(US-405-AC1, scope=range_end)

/** a lead held for a check of AI-read fields (what a backfill run with unsure fields leaves) */
async function heldLead(request: APIRequestContext, ws: Ws, first: string, conf: number) {
  const id = randomUUID();
  const base = lead(ws.eventId, {
    id,
    source: "card",
    cardImage: PNG,
    contact: {
      firstName: first,
      lastName: "Held",
      email: `${first.toLowerCase()}.${uid()}@held.test`,
      company: "Held AG",
      jobTitle: "Leiterin Einkauf",
    },
  });
  const { completedAt: _c, ...draft } = base;
  expect((await call(request, "PUT", `/api/leads/${id}`, { token: ws.deviceKey, body: draft })).status).toBe(200);
  const prov = {
    model: "claude-haiku-4-5",
    route: "bedrock-eu-central-1",
    region: "eu-central-1",
    promptVersion: "card-v7",
    source: "slow",
    inferred: false,
    issues: [],
  };
  await q1(
    ws,
    "insert into extraction_run (tenant_id, id, lead_id, trigger, input_hash, model, route, region, prompt_version, fallback_used, authoritative, fields, needs_review, review_reasons, timings) values ($1, $2, $3, 'backfill', 'x', 'claude-haiku-4-5', 'bedrock-eu-central-1', 'eu-central-1', 'card-v7', false, true, $4, '{jobTitle}', '{}', '{}')",
    [
      ws.tenantId,
      randomUUID(),
      id,
      {
        firstName: { ...prov, confidence: 0.97 },
        lastName: { ...prov, confidence: 0.96 },
        jobTitle: { ...prov, confidence: conf },
      },
    ],
  );
  await q1(
    ws,
    "update lead set status = 'needs_review', review_reasons = '{review:jobTitle}', completed_at = now() where id = $1",
    [id],
  );
  return id;
}

// @relation(US-302-AC1, scope=range_start)
test("Review → Low confidence: field, value, confidence and the card; keyboard approve and discard are audited", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const a = await heldLead(request, ws, "Lena", 0.51);
  const b = await heldLead(request, ws, "Mona", 0.58);
  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: /^Review/ }).click();
  await expect(page.getByRole("tab", { name: "Low confidence (2)" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("2 left")).toBeVisible();
  await expect(page.getByTestId("hold-rule")).toContainText("AI values nobody checked yet wait here");
  const row = page.locator('tr[data-field="jobTitle"]');
  await expect(row).toContainText("unsure (51 %)");
  await expect(row.getByRole("textbox")).toHaveValue("Leiterin Einkauf");
  await expect(row.getByText("check", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: /Business card of Lena Held/ })).toBeVisible();
  await axe(page, "office-review-low");
  await shot(page, "office-03-review-low");
  // E edits the first field, Enter approves and sends
  await page.locator("body").press("e");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Leiterin Einkauf DACH");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Approved. The lead goes to the CRM.")).toBeVisible();
  await expect(page.getByText("1 left")).toBeVisible();
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByText("No lead waits for a check.")).toBeVisible();
  const audit = await q1(
    ws,
    "select entity_id, action, diff from audit_log where entity_id = any($1) and action like 'lead.review_%' order by seq",
    [[a, b]],
  );
  expect(audit.map((x) => [x.entity_id, x.action])).toEqual([
    [a, "lead.review_approved"],
    [b, "lead.review_discarded"],
  ]);
  expect(audit[0].diff.corrected).toContain("jobTitle");
  await synced(request, ws, a);
});
// @relation(US-302-AC1, scope=range_end)

// @relation(US-311-AC1, US-311-AC3, scope=range_start)
test("Same person?: both records field by field with the reason in words; one suggestion per pair", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const first = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Rena", lastName: "Rasch", email: `rena.${uid()}@alpha-gmbh.test`, company: "Alpha GmbH" },
    }),
  );
  await synced(request, ws, first.id);
  const second = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, { contact: { firstName: "Rena", lastName: "Rasch", company: "Other Holding GmbH" } }),
  );
  await until(
    async () =>
      ((await call(request, "GET", "/api/office/review/same-person", { token: ws.token })).json?.items ?? []).some(
        (s: any) => s.leadId === second.id,
      ),
    30_000,
  );
  // The leadfair and the CRM suggestion for this pair are one card
  const items = (await call(request, "GET", "/api/office/review/same-person", { token: ws.token })).json.items;
  expect(items.filter((s: any) => s.leadId === second.id)).toHaveLength(1);
  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: /^Review/ }).click();
  await page.getByRole("tab", { name: /Same person\?/ }).click();
  const card = page.locator(".same-card");
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("heading", { name: "Same name, different company" })).toBeVisible();
  const rows = card.getByTestId("same-rows");
  await expect(rows.locator('tr[data-match="different"]')).toContainText(["Company"]);
  await expect(rows).toContainText("Other Holding GmbH");
  await expect(rows).toContainText("Alpha GmbH");
  await expect(card).not.toContainText(/0\.\d{3}|=exact|\+\d/);
  await expect(page.getByText("Every conversation stays; only the contact is linked.")).toBeVisible();
  await axe(page, "office-review-same");
  await shot(page, "office-04-review-same");
  await card.getByRole("button", { name: "Same person → link" }).click();
  await expect(page.getByText(/Linked\. Both conversations stay/)).toBeVisible();
  await synced(request, ws, second.id);
});
// @relation(US-311-AC1, US-311-AC3, scope=range_end)

/** three leads rejected by the CRM with the same picklist value (the state a restricted picklist leaves) */
async function picklistErrors(request: APIRequestContext, ws: Ws) {
  const integ = randomUUID();
  await q1(
    ws,
    "insert into integration (tenant_id, id, kind, auth_kind, status, name, created_by) values ($1, $2, 'hubspot', 'private_app', 'disconnected', 'HubSpot', 'e2e')",
    [ws.tenantId, integ],
  );
  await q1(ws, "insert into crm_schema_cache (tenant_id, integration_id, schema) values ($1, $2, $3)", [
    ws.tenantId,
    integ,
    {
      objects: [
        {
          name: "contacts",
          label: "Contacts",
          fields: [
            {
              name: "industry",
              label: "Industry",
              type: "picklist",
              picklist: ["Mechanical engineering", "Automotive"],
              restricted: true,
            },
          ],
        },
      ],
    },
  ]);
  const ids: string[] = [];
  for (const n of ["Ahrens", "Brinkmann", "Claasen"]) {
    const l = await putLead(
      request,
      ws.deviceKey,
      lead(ws.eventId, {
        contact: { firstName: "P", lastName: n, email: `${n.toLowerCase()}.${uid()}@pick.test`, company: `${n} AG` },
      }),
    );
    await synced(request, ws, l.id);
    await q1(
      ws,
      `insert into lead_sync (tenant_id, lead_id, target, status, reason, attempts, error_code, error_detail, integration_key, updated_at) values ($1, $2, 'crm', 'error', $3, 1, 'INVALID_OPTION', $4, $5, now())
       on conflict (tenant_id, lead_id, target) do update set status = 'error', reason = excluded.reason, error_code = excluded.error_code, error_detail = excluded.error_detail, integration_key = excluded.integration_key`,
      [
        ws.tenantId,
        l.id,
        "HubSpot rejected 'Industry'. Pick a valid value.",
        { details: [{ fields: ["industry"], message: "Industry: not a valid option: Mechanical Engineering" }] },
        integ,
      ],
    );
    ids.push(l.id);
  }
  return ids;
}

// @relation(US-332-AC2, US-332-AC3, scope=range_start)
test("CRM errors grouped by cause: 'Fix all 3 leads' fixes the batch, the counter drops; the code only under Details", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const ids = await picklistErrors(request, ws);
  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: /^CRM errors/ }).click();
  await expect(page.getByRole("heading", { name: "CRM review" })).toBeVisible();
  const group = page.locator(".fix-group");
  await expect(group.getByRole("heading", { name: /Mechanical Engineering.*\(3 leads\)/ })).toBeVisible();
  // The group names the CRM's label of the field, not its API name
  await expect(group.getByRole("heading", { name: /^Industry: "Mechanical Engineering"/ })).toBeVisible();
  await expect(group.getByTestId("suggested-value")).toHaveText("Mechanical engineering");
  await expect(page.getByTestId("counter-error")).toContainText("3");
  // O3: the code is folded away
  await expect(page.getByText("Error code INVALID_OPTION")).toBeHidden();
  await group.getByText("Details", { exact: true }).click();
  await expect(page.getByText("Error code INVALID_OPTION")).toBeVisible();
  await axe(page, "office-crm-errors");
  await shot(page, "office-05-crm-errors");
  await group.getByRole("button", { name: "Fix all 3 leads" }).click();
  await expect(page.getByText("3 leads queued again.")).toBeVisible();
  await expect(page.getByText("All leads are in the CRM.")).toBeVisible();
  await expect(page.getByTestId("counter-error")).toContainText("0");
  const audit = await q1(ws, "select diff from audit_log where action = 'lead.sync_fixed' and entity_id = any($1)", [
    ids,
  ]);
  expect(audit.map((a) => [a.diff.field, a.diff.value, a.diff.applied])).toEqual([
    ["industry", "Mechanical engineering", 3],
  ]);
});
// @relation(US-332-AC2, US-332-AC3, scope=range_end)

// @relation(US-315-AC1, scope=range_start)
test("delete selected conversations: gone from the grid, the phones and the analytics", async ({ page, request }) => {
  const ws = await workspace(request);
  const keep = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Kim", lastName: "Keep", email: `kim.${uid()}@keep.test`, company: "Keep AG" },
    }),
  );
  const t1 = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Test", lastName: "Eins", email: `t1.${uid()}@test.test`, company: "Test" },
    }),
  );
  const t2 = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Test", lastName: "Zwei", email: `t2.${uid()}@test.test`, company: "Test" },
    }),
  );
  for (const l of [keep, t1, t2]) await synced(request, ws, l.id);
  await q1(ws, "update lead set rating = 'C' where id = any($1)", [[t1.id, t2.id]]);
  expect((await call(request, "GET", "/api/dashboard/analytics", { token: ws.token })).json.total).toBe(3);
  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: "Leads", exact: true }).click();
  await expect(page.getByTestId("grid-row")).toHaveCount(3);
  // a selection hidden by a new filter is dropped, never deleted unseen
  await page.getByRole("checkbox", { name: "Select Kim Keep" }).check();
  await expect(page.getByText("1 selected")).toBeVisible();
  await page.getByRole("button", { name: "Cold", exact: true }).click();
  await expect(page.getByTestId("grid-row")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Delete selected" })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Select Test Eins" }).check();
  await page.getByRole("checkbox", { name: "Select Test Zwei" }).check();
  await page.getByRole("button", { name: "Delete selected" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete 2 leads?" });
  await expect(dialog).toBeVisible();
  // The dialog names exactly what goes
  const names = dialog.getByTestId("delete-names").locator("li");
  await expect(names).toHaveCount(2);
  await expect(dialog.getByTestId("delete-names")).toContainText("Test Eins");
  await expect(dialog.getByTestId("delete-names")).toContainText("Test Zwei");
  await expect(dialog.getByTestId("delete-cases")).toContainText(
    "2 leads are in the CRM, and leadfair created the contact",
  );
  await expect(dialog.getByText("The records in the CRM stay unchanged.")).toBeVisible();
  await axe(page, "office-delete-dialog");
  await shot(page, "office-06-delete-dialog");
  const confirm = dialog.getByRole("button", { name: "Delete 2 leads" });
  await expect(confirm).toHaveAttribute("aria-disabled", "true");
  await dialog.getByLabel("Type 2 to confirm").fill("2");
  await confirm.click();
  await expect(page.getByText("2 leads deleted.")).toBeVisible();
  await page.getByRole("button", { name: "Cold", exact: true }).click();
  await expect(page.getByTestId("grid-row")).toHaveCount(1);
  await expect(page.getByTestId("grid-row")).toContainText("Kim Keep");
  expect((await call(request, "GET", "/api/dashboard/analytics", { token: ws.token })).json.total).toBe(1);
  expect((await q1(ws, "select count(*)::int as n from sync.lead_v where id = any($1)", [[t1.id, t2.id]]))[0].n).toBe(
    0,
  );
});
// @relation(US-315-AC1, scope=range_end)

// @relation(US-344-AC2, scope=range_start)
test("unmatched conversations wait in 'Needs owner' with one-click assignment; rules read as sentences", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const mia = await memberToken(request, ws, `mia.schulz@${uid()}.kessler.test`, "event_manager");
  const r = await call(request, "PUT", "/api/routing-rules", {
    token: ws.token,
    body: {
      eventId: ws.eventId,
      rules: [{ kind: "postcode", country: null, from: "30000", to: "31999", ownerUserId: mia.userId }],
    },
  });
  expect(r.status, r.text).toBe(200);
  const cold = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Carla",
        lastName: "Cold",
        email: `carla.${uid()}@x.test`,
        company: "Kalt KG",
        zip: "20097",
        country: "DE",
      },
      capturedAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  );
  const unmatched = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Udo",
        lastName: "Ungeroutet",
        email: `udo.${uid()}@x.test`,
        company: "Nord AG",
        zip: "20095",
        country: "DE",
      },
      capturedAt: new Date(Date.now() - 3_600_000).toISOString(),
    }),
  );
  await q1(ws, "update lead set rating = $2 where id = $1", [cold.id, "C"]);
  await q1(ws, "update lead set rating = $2 where id = $1", [unmatched.id, "A"]);
  await signIn(page, ws.ownerEmail);
  const nav = page.getByRole("link", { name: /^Needs owner/ });
  await expect(nav).toContainText("2");
  await nav.click();
  await expect(page.getByTestId("rule-sentences")).toContainText("Postcode 30000–31999 → Mia Schulz");
  await expect(page.getByTestId("rule-sentences")).toContainText("Nobody matched → needs owner");
  const queue = page.getByTestId("needs-owner");
  // The A lead first although it is older; nobody is pre-picked
  await expect(queue.locator("li").first()).toContainText("Udo Ungeroutet");
  await expect(queue.locator("li").nth(1)).toContainText("Carla Cold");
  await expect(queue.getByLabel("Assign Udo Ungeroutet to")).toHaveValue("");
  await expect(queue.locator("li").first().getByRole("button", { name: "Assign" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await axe(page, "office-owners");
  await shot(page, "office-07-owners");
  await queue.getByLabel("Assign Udo Ungeroutet to").selectOption({ label: "Mia Schulz" });
  await queue.locator("li").first().getByRole("button", { name: "Assign" }).click();
  await expect(page.getByText("Udo Ungeroutet is now with Mia Schulz.")).toBeVisible();
  await expect(nav).toContainText("1"); // the nav count follows at once
  await expect(queue.locator("li")).toHaveCount(1);
  const row = (await q1(ws, "select owner_user_id, owner_source from lead where id = $1", [unmatched.id]))[0];
  expect(row).toEqual({ owner_user_id: mia.userId, owner_source: "manual" });
  // The grid uses the same definition: Carla (unrouted) has the pill
  await page.getByRole("link", { name: "Leads", exact: true }).click();
  const carla = page.getByTestId("grid-row").filter({ hasText: "Carla Cold" });
  await expect(carla.getByText("Needs owner")).toBeVisible();
  await expect(page.getByTestId("grid-row").filter({ hasText: "Udo Ungeroutet" }).getByText("Needs owner")).toHaveCount(
    0,
  );
  await page.getByRole("link", { name: /^Needs owner/ }).click();
  // a second rule, added as a sentence and saved
  await page.getByLabel("Rule", { exact: true }).selectOption("country");
  await page.getByLabel("Countries, comma-separated (DE, AT, CH)").fill("AT, CH");
  await expect(page.getByText("Reads: Country AT, CH → Mia Schulz")).toBeVisible();
  await page.getByRole("button", { name: "Add rule" }).click();
  await page.getByRole("button", { name: "Save rules" }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  await expect(page.getByTestId("rule-sentences")).toContainText("Country AT, CH → Mia Schulz");
});
// @relation(US-344-AC2, scope=range_end)

// @relation(US-344-AC2, scope=range_start)
test("the rule editor's switch 'Capturer owns unmatched leads': off by default, the fallback sentence follows it, saved per event", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const mia = await memberToken(request, ws, `mia.schulz@${uid()}.kessler.test`, "event_manager");
  expect(
    (
      await call(request, "PUT", "/api/routing-rules", {
        token: ws.token,
        body: { eventId: ws.eventId, rules: [{ kind: "country", countries: ["AT"], ownerUserId: mia.userId }] },
      })
    ).status,
  ).toBe(200);
  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: /^Needs owner/ }).click();
  const sw = page.getByLabel("Capturer owns unmatched leads");
  await expect(sw).not.toBeChecked();
  await expect(page.getByTestId("rule-fallback")).toHaveText("Nobody matched → needs owner");
  await sw.check();
  await expect(page.getByTestId("rule-fallback")).toContainText("Nobody matched → the person who captured it owns it");
  await page.getByRole("button", { name: "Save rules" }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  expect(
    (await call(request, "GET", `/api/routing/settings?event=${ws.eventId}`, { token: ws.token })).json
      .capturerOwnsUnmatched,
  ).toBe(true);
  await page.reload();
  await expect(page.getByLabel("Capturer owns unmatched leads")).toBeChecked();
  await axe(page, "wpz2-owners-capturer");
});
// @relation(US-344-AC2, scope=range_end)

// @relation(US-421-AC2, scope=range_start)
test("replay from the console: the event is delivered again, signed, with the same webhook id", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const rx = await new Receiver().start();
  try {
    const created = await call(request, "POST", "/v1/webhooks", {
      token: ws.token,
      body: { url: rx.url, eventTypes: ["lead.completed"], description: "ERP" },
    });
    expect(created.status, created.text).toBe(201);
    const secret = created.json.secret as string;
    expect(created.json.status).toBe("active");
    await putLead(
      request,
      ws.deviceKey,
      lead(ws.eventId, {
        contact: { firstName: "Ernst", lastName: "Erp", email: `ernst.${uid()}@erp.test`, company: "ERP GmbH" },
      }),
    );
    await until(async () => rx.received.length >= 1, 30_000);
    const first = rx.received[0]!;
    expect(rx.verified(secret, first)).toBe(true);
    await signIn(page, ws.ownerEmail);
    await page.getByRole("link", { name: "Webhooks", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Webhooks", exact: true })).toBeVisible();
    const table = page.getByTestId("deliveries");
    await expect(table.locator('tr[data-status="succeeded"]')).toContainText("delivered");
    await axe(page, "office-webhooks");
    await shot(page, "office-08-webhooks");
    await table.getByRole("button", { name: /^Replay lead\.completed/ }).click();
    await expect(page.getByText("Replay queued. It is sent within seconds.")).toBeVisible();
    await until(async () => rx.received.length >= 2, 30_000);
    const again = rx.received[1]!;
    expect(again.id).toBe(first.id); // same webhook-id: receivers that deduplicate ignore it
    expect(rx.verified(secret, again)).toBe(true);
    expect(again.json.type).toBe("lead.completed");
    await page.reload();
    await expect(table.getByText("replay", { exact: true })).toBeVisible();
  } finally {
    await rx.down();
  }
});
// @relation(US-421-AC2, scope=range_end)

// @relation(US-416-AC2, scope=range_start)
test("booth staff cannot open the console", async ({ page, request }) => {
  const ws = await workspace(request);
  const email = `booth.${uid()}@kessler.test`;
  await memberToken(request, ws, email, "booth_staff");
  await signIn(page, email);
  await expect(page.getByTestId("no-console")).toBeVisible();
  await expect(page.getByRole("heading", { name: "The console is for the office" })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await page.goto("/console/leads");
  await expect(page.getByTestId("no-console")).toBeVisible();
});
// @relation(US-416-AC2, scope=range_end)

// @relation(US-337, scope=range_start)
test("the console shows one incident banner with cause and start time; after recovery 'n leads sent after the outage'", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const id = (
    await q1(
      ws,
      "insert into crm_incident (tenant_id, integration_key, cause, error_code, started_at, paused_leads) values ($1, 'fake', 'unavailable', 'HTTP_503', now() - interval '6 minutes', 38) returning id",
      [ws.tenantId],
    )
  )[0].id;
  await signIn(page, ws.ownerEmail);
  const banner = page.getByTestId("incident-banner");
  await expect(banner).toHaveCount(1);
  await expect(banner).toContainText(
    /The CRM is not reachable since \d\d:\d\d\. 38 leads wait; they go out by themselves\./,
  );
  await page.getByRole("link", { name: "Leads", exact: true }).click();
  await expect(banner).toHaveCount(1);
  await q1(ws, "update crm_incident set closed_at = now(), sent_after = 38 where id = $1", [id]);
  await page.reload();
  await expect(page.getByTestId("incident-banner")).toContainText("38 leads sent after the outage.");
});
// @relation(US-337, scope=range_end)
