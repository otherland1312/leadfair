// @relation(US-352, scope=file)
// console: the event manager's management report. The fixture event with the hand calculation
// (tests/reports/fixture.ts) is seeded through the capture API plus SQL; the owner enters the fair cost on the report
// page (lines -> total = sum), the page shows the figures, and the downloaded PDF (German by default, English on
// request) shows the same figures, the customer logo and 'via leadfair'. File lives here because the console
// Playwright config only collects tests/console.
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { encodePng } from "../../apps/api/src/branding/png.ts";
import { pdfTextRuns } from "../../apps/api/src/reports/pdf.ts";
import { applyFixture, createFixture, FIXTURE_DATES, HAND } from "../reports/fixture.ts";
import { BASE } from "./env.ts";
import { owner } from "./mail-helpers.ts";
import {
  axe,
  call,
  lead,
  putLead,
  QUESTIONNAIRE,
  shot,
  signIn,
  uid,
  until,
  watchConsole,
  workspace,
} from "./helpers.ts";

const nb = (s: string) => s.replace(/[  ]/g, " ");
const runs = (buf: Buffer) => pdfTextRuns(buf).map(nb);

async function seeded(request: Parameters<typeof workspace>[0]) {
  const ws = await workspace(request, `Report ${uid()}`);
  const sql = (s: string, p: unknown[] = []) => owner(ws.tenantId, (c) => c.query(s, p));
  await sql("update event set starts_on = $2, ends_on = $3 where id = $1", [
    ws.eventId,
    FIXTURE_DATES.startsOn,
    FIXTURE_DATES.endsOn,
  ]);
  await sql(
    "insert into integration (tenant_id, kind, auth_kind, status, name, created_by) values ($1, 'hubspot', 'oauth', 'active', 'HubSpot', 'user:fixture')",
    [ws.tenantId],
  );
  const ids = await createFixture(ws.eventId, async (l) => {
    const r = await call(request, "PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    expect(r.status, r.text).toBe(200);
  });
  // the dev server pushes to its demo CRM in the background: let that settle, then set the fixture states
  await until(
    async () =>
      (await sql("select count(*)::int as n from lead_sync where lead_id = any($1) and status = 'pending'", [ids]))
        .rows[0].n === 0,
    20_000,
  ).catch(() => null);
  await applyFixture(ids, sql);
  // stable: the API returns the hand-calculated figures (re-apply once if a late job touched a row)
  const ok = async () => {
    const f = (await call(request, "GET", `/api/events/${ws.eventId}/report`, { token: ws.token, tenant: ws.tenantId }))
      .json.figures;
    return (
      f.conversations === HAND.conversations &&
      f.quality.crm.n === HAND.quality.crm[0] &&
      f.quality.doi.n === HAND.quality.doi[0]
    );
  };
  if (!(await ok())) await applyFixture(ids, sql);
  expect(await ok()).toBe(true);
  return ws;
}

async function download(page: Page, testId: string) {
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByTestId(testId).click()]);
  return { name: d.suggestedFilename(), buf: readFileSync((await d.path())!) };
}

// @relation(US-352-AC2, scope=range_start)
test("the event manager enters the fair cost on the report page: lines, total = their sum, audited; cost per lead follows", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await seeded(request);
  await signIn(page, ws.ownerEmail, { tenantId: ws.tenantId });
  await page.getByRole("link", { name: "Report" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Fair report" })).toBeVisible();
  // before any cost: the counts, no cost per lead
  await expect(page.getByTestId("kpi-leads")).toHaveText(HAND.en.leads);
  await expect(page.getByTestId("kpi-per-lead")).toHaveText("—");
  await page.getByTestId("cost-edit").click();
  await page.getByTestId("cost-split").check();
  await page.getByTestId("cost-standSpace").fill("8000");
  await page.getByTestId("cost-standBuild").fill("9.500");
  await page.getByTestId("cost-travel").fill("2750,50");
  await page.getByTestId("cost-staff").fill("1800");
  await page.getByTestId("cost-other").fill("949.50");
  await expect(page.getByTestId("cost-sum")).toHaveText(`Total (sum of the lines): ${HAND.en.total}`);
  await page.getByTestId("cost-save").click();
  await expect(page.getByText("Cost saved.")).toBeVisible();
  await expect(page.getByTestId("cost-total")).toHaveText(HAND.en.total);
  await expect(page.getByTestId("kpi-per-lead")).toHaveText(HAND.en.perLead);
  await expect(page.getByTestId("kpi-per-top")).toHaveText(HAND.en.perTop);
  const audit = (
    await call(request, "GET", `/api/audit?entity=event&entityId=${ws.eventId}`, {
      token: ws.token,
      tenant: ws.tenantId,
    })
  ).json.filter((a: any) => a.action === "event.cost_set");
  expect(audit.length).toBe(1);
  expect(audit[0].diff.after.totalCents).toBe(HAND.totalCents);
  // a wrong amount explains itself and changes nothing
  await page.getByTestId("cost-edit").click();
  await page.getByTestId("cost-staff").fill("abc");
  await page.getByTestId("cost-save").click();
  await expect(page.getByText("Enter an amount in euros, at most two decimals.", { exact: true })).toBeVisible();
  await expect(page.getByTestId("cost-error")).toHaveText("Staff: enter an amount in euros, at most two decimals.");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("cost-total")).toHaveText(HAND.en.total);
  await axe(page, "report");
  expect(problems).toEqual([]);
});
// @relation(US-352-AC2, scope=range_end)

// @relation(US-352-AC5, US-352-AC1, scope=range_start)
test("the page and the PDF show the same hand-calculated figures; German PDF by default, English on request; logo + 'via leadfair'", async ({
  page,
  request,
}) => {
  const ws = await seeded(request);
  const put = await call(request, "PUT", `/api/events/${ws.eventId}/report/cost`, {
    token: ws.token,
    tenant: ws.tenantId,
    body: { lines: { standSpace: 8000, standBuild: 9500, travel: 2750.5, staff: 1800, other: 949.5 } },
  });
  expect(put.status, put.text).toBe(200);
  const w = 400,
    hgt = 120;
  const rgba = new Uint8Array(w * hgt * 4);
  for (let i = 0; i < w * hgt; i++) rgba.set([26, 37, 71, 255], i * 4);
  const logo = await call(request, "POST", "/api/branding/logo", {
    token: ws.token,
    tenant: ws.tenantId,
    body: {
      light: { contentType: "image/png", dataBase64: encodePng({ width: w, height: hgt, rgba }).toString("base64") },
    },
  });
  expect(logo.status, logo.text).toBe(201);

  await signIn(page, ws.ownerEmail, { tenantId: ws.tenantId });
  await page.getByRole("link", { name: "Report" }).click();
  await expect(page.getByTestId("kpi-per-lead")).toHaveText(HAND.en.perLead);
  // the page (English UI)
  const pageEn = {
    leads: await page.getByTestId("kpi-leads").innerText(),
    top: await page.getByTestId("kpi-top").innerText(),
    perLead: await page.getByTestId("kpi-per-lead").innerText(),
    perTop: await page.getByTestId("kpi-per-top").innerText(),
    total: await page.getByTestId("cost-total").innerText(),
  };
  expect(pageEn).toEqual({
    leads: HAND.en.leads,
    top: HAND.en.top,
    perLead: HAND.en.perLead,
    perTop: HAND.en.perTop,
    total: HAND.en.total,
  });
  for (const [k, v] of Object.entries({
    email: HAND.en.email,
    doi: HAND.en.doi,
    intention: HAND.en.intention,
    promise: HAND.en.promise,
    crm: HAND.en.crm,
  }))
    await expect(page.getByTestId(`q-${k}`)).toContainText(v);
  await expect(page.getByTestId("report-promises")).toContainText("3 open · 3 done");
  await expect(page.getByTestId("report-conversations")).toHaveText(String(HAND.conversations));
  const top = await page.getByTestId("report-top").locator("li").allInnerTexts();
  expect(top.map((x) => x.split(" · ")[1])).toEqual([...HAND.topCompanies]);
  await expect(page.getByTestId("report-team-only")).toBeVisible();
  await shot(page, "us352-report-en");

  // English PDF: the same strings as the page
  const en = await download(page, "report-pdf-en");
  expect(en.name).toMatch(/^fair-report-.*\.pdf$/);
  const t = runs(en.buf);
  for (const v of [
    pageEn.leads,
    pageEn.top,
    pageEn.perLead,
    pageEn.perTop,
    pageEn.total,
    HAND.en.email,
    HAND.en.doi,
    HAND.en.intention,
    HAND.en.promise,
    HAND.en.crm,
    "Top leads (Hot)",
    "Fair report",
    "via leadfair",
    "3 open  ·  3 done",
  ])
    expect(t, v).toContain(v);
  for (const c of HAND.topCompanies)
    expect(
      t.some((r) => r.endsWith(`· ${c}`)),
      c,
    ).toBe(true);
  expect(en.buf.toString("latin1")).toMatch(/\/XObject << \/Logo \d+ 0 R >>/);

  // German UI and the German PDF (the default)
  await page.getByLabel("Language").selectOption("de");
  await expect(page.getByRole("heading", { level: 1, name: "Messebericht" })).toBeVisible();
  const pageDe = {
    perLead: nb(await page.getByTestId("kpi-per-lead").innerText()),
    perTop: nb(await page.getByTestId("kpi-per-top").innerText()),
    total: nb(await page.getByTestId("cost-total").innerText()),
  };
  expect(pageDe).toEqual({ perLead: HAND.de.perLead, perTop: HAND.de.perTop, total: HAND.de.total });
  await expect(page.getByTestId("q-email")).toContainText("91");
  await shot(page, "us352-report-de");
  const de = await download(page, "report-pdf-de");
  expect(de.name).toMatch(/^messebericht-.*\.pdf$/);
  const d = runs(de.buf);
  for (const v of [
    pageDe.perLead,
    pageDe.perTop,
    pageDe.total,
    HAND.de.email,
    HAND.de.doi,
    HAND.de.intention,
    HAND.de.promise,
    HAND.de.crm,
    "Messebericht",
    "Top-Leads (Heiß)",
    "via leadfair",
    "Anna Albers · Albers GmbH",
    "Jonas Jäger · Jäger Söhne",
    "3 offen  ·  3 erledigt",
  ])
    expect(d, v).toContain(v);
  // the default language without ?lang= is German
  const def = await request.fetch(`/api/events/${ws.eventId}/report.pdf`, {
    headers: { authorization: `Bearer ${ws.token}`, "x-tenant-id": ws.tenantId },
  });
  expect(runs(Buffer.from(await def.body()))).toContain("Messebericht");
});
// @relation(US-352-AC5, US-352-AC1, scope=range_end)

// @relation(US-352-AC2, scope=range_start)
// ---------------- cost form, print, comparison and access ----------------
test("cost form: Cancel discards, a wrong line is marked and the sum says '—', 0 is refused, Remove asks first", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request, `Report ${uid()}`);
  expect(
    (
      await call(request, "PUT", `/api/events/${ws.eventId}/report/cost`, {
        token: ws.token,
        tenant: ws.tenantId,
        body: { lines: { standSpace: 10000, travel: 3180.4 } },
      })
    ).status,
  ).toBe(200);
  await signIn(page, ws.ownerEmail, { tenantId: ws.tenantId });
  await page.getByRole("link", { name: "Report" }).click();
  await expect(page.getByTestId("cost-total")).toHaveText("€13,180.40");
  // edit, uncheck the split, Cancel -> reopening shows the saved state; Save then saves only what is shown
  await page.getByTestId("cost-edit").click();
  await page.getByTestId("cost-travel").fill("4120,40");
  await page.getByTestId("cost-split").uncheck();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByTestId("cost-edit").click();
  await expect(page.getByTestId("cost-split")).toBeChecked();
  await expect(page.getByTestId("cost-travel")).toHaveValue("3180.40");
  await page.getByTestId("cost-staff").fill("100");
  await page.getByTestId("cost-save").click();
  await expect(page.getByTestId("cost-total")).toHaveText("€13,280.40");
  // an invalid line is marked, the sum is '—', the error names the field, no stale success toast
  await page.getByTestId("cost-edit").click();
  await page.getByTestId("cost-travel").fill("3180.40 + 940");
  await expect(page.getByTestId("cost-sum")).toHaveText("Total (sum of the lines): —");
  await page.getByTestId("cost-save").click();
  await expect(page.getByTestId("cost-travel")).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByTestId("cost-error")).toHaveText(
    "Travel and hotel: enter an amount in euros, at most two decimals.",
  );
  await expect(page.getByText("Cost saved.")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  // 0 is not a cost
  await page.getByTestId("cost-edit").click();
  await page.getByTestId("cost-split").uncheck();
  await page.getByTestId("cost-total-input").fill("0");
  await page.getByTestId("cost-save").click();
  await expect(page.getByTestId("cost-error")).toHaveText(
    "A cost of 0 € is not a fair cost. Enter the amount, or remove the cost.",
  );
  await expect(page.getByTestId("cost-total-input")).toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("cost-total")).toHaveText("€13,280.40");
  // Remove asks once before it deletes
  await page.getByTestId("cost-edit").click();
  await page.getByTestId("cost-remove").click();
  await expect(page.getByTestId("cost-remove-confirm")).toBeVisible();
  await expect(page.getByTestId("cost-total")).toHaveText("€13,280.40");
  await page.getByTestId("cost-remove-confirm").click();
  await expect(page.getByText("Cost removed.")).toBeVisible();
  await expect(page.getByTestId("cost-summary")).toHaveCount(0);
  await axe(page, "report-cost-form");
  expect(problems).toEqual([]);
});
// @relation(US-352-AC2, scope=range_end)

// @relation(US-352, scope=range_start)
test("Print opens the one-page PDF; the previous fair as comparison; readable file name; 390 px rows on one line", async ({
  page,
  request,
}) => {
  const ws = await workspace(request, `Report ${uid()}`);
  const sql = (s: string, p: unknown[] = []) => owner(ws.tenantId, (c) => c.query(s, p));
  await sql("update event set name = 'SPS 2026 Nürnberg' where id = $1", [ws.eventId]);
  for (let i = 0; i < 3; i++)
    await putLead(
      request,
      ws.deviceKey,
      lead(ws.eventId, {
        contact: { firstName: `Visitor${i}`, lastName: "Łukasiewicz", company: `Firma ${i}`, email: `v${i}@x.example` },
      }),
    );
  await sql("update lead set rating = 'hot', contact_type = 'prospect' where event_id = $1", [ws.eventId]);
  expect(
    (
      await call(request, "PUT", `/api/events/${ws.eventId}/report/cost`, {
        token: ws.token,
        tenant: ws.tenantId,
        body: { total: 3000 },
      })
    ).status,
  ).toBe(200);
  const prev = await call(request, "POST", "/api/events", {
    token: ws.token,
    tenant: ws.tenantId,
    body: {
      slug: `prev-${uid()}`,
      name: "Motek 2025",
      startsOn: "2025-10-06",
      endsOn: "2025-10-09",
      questionnaire: QUESTIONNAIRE,
    },
  });
  expect(prev.status, prev.text).toBe(201);
  for (let i = 0; i < 2; i++)
    await putLead(
      request,
      ws.deviceKey,
      lead(prev.json.id, { contact: { firstName: `Old${i}`, lastName: "Lead", company: `Alt ${i}` } }),
    );
  await sql("update lead set rating = 'hot', contact_type = 'prospect' where event_id = $1", [prev.json.id]);
  expect(
    (
      await call(request, "PUT", `/api/events/${prev.json.id}/report/cost`, {
        token: ws.token,
        tenant: ws.tenantId,
        body: { total: 4000 },
      })
    ).status,
  ).toBe(200);

  await signIn(page, ws.ownerEmail, { tenantId: ws.tenantId });
  await page.getByRole("link", { name: "Report" }).click();
  await page.getByRole("combobox", { name: "Event", exact: true }).selectOption({ label: "SPS 2026 Nürnberg" });
  await expect(page.getByTestId("kpi-per-lead")).toHaveText("€1,000.00");
  await expect(page.getByTestId("kpi-per-lead-vs")).toHaveText("-€1,000.00 vs Motek 2025");
  await expect(page.getByTestId("report-compare")).toContainText(
    "Compared with Motek 2025: cost per lead €2,000.00, per top lead €2,000.00",
  );
  // readable file name
  const de = await download(page, "report-pdf-de");
  expect(de.name).toBe("messebericht-sps-2026-nuernberg.pdf");
  expect(runs(de.buf)).toContain("Visitor0 Łukasiewicz · Firma 0");
  // Print opens the server PDF (one page) in a new tab for the browser's print dialog
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.getByTestId("report-print").click()]);
  // headless Chromium has no PDF viewer: the tab either shows the blob URL or hands the PDF over as a download
  const pdfInTab = await Promise.race([
    popup.waitForURL(/^blob:/, { timeout: 15_000 }).then(() => "url"),
    popup.waitForEvent("download", { timeout: 15_000 }).then(() => "download"),
  ]);
  expect(["url", "download"]).toContain(pdfInTab);
  await popup.close();
  // at 390 px the share column stays on one line and the bar column is hidden
  await page.setViewportSize({ width: 390, height: 844 });
  const cell = page.getByTestId("q-email").locator("td.num").first();
  const textLines = await cell.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    return new Set(Array.from(r.getClientRects()).map((x) => Math.round(x.top))).size;
  });
  expect(textLines, "'3 of 3' on one line").toBe(1);
  await expect(page.getByTestId("q-email").locator(".bar-cell")).toBeHidden();
  const wide = await page.evaluate(() =>
    Array.from(document.querySelectorAll("main *"))
      .filter(
        (e) =>
          e.getBoundingClientRect().right > 391 &&
          !Array.from(e.children).some((c) => c.getBoundingClientRect().right > 391),
      )
      .map(
        (e) =>
          `${e.tagName}.${e.className}[${e.getAttribute("data-testid") ?? ""}] ${Math.round(e.getBoundingClientRect().right)}`,
      )
      .slice(0, 8),
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth), wide.join(" | ")).toBeLessThanOrEqual(390);
});
// @relation(US-352, scope=range_end)

// @relation(US-352, scope=range_start)
test("the read-only head of sales opens the report from the navigation (team figures, no cost); a role without access gets no dead buttons", async ({
  page,
  request,
  browser,
}) => {
  const ws = await workspace(request, `Report ${uid()}`);
  await putLead(request, ws.deviceKey, lead(ws.eventId));
  const add = async (role: string) => {
    const email = `${role}-${uid()}@e2e.test`;
    const r = await call(request, "POST", "/api/members", {
      token: ws.token,
      tenant: ws.tenantId,
      body: { email, role },
    });
    expect([200, 201], r.text).toContain(r.status);
    return email;
  };
  const viewer = await add("viewer");
  const reviewer = await add("reviewer");
  await signIn(page, viewer, { tenantId: ws.tenantId });
  await page.getByRole("link", { name: "Report" }).click();
  await expect(page.getByTestId("kpi-leads")).toHaveText("1");
  await expect(page.getByText("Only owners, admins and event managers see the fair cost.")).toBeVisible();
  await expect(page.getByTestId("cost-edit")).toHaveCount(0);
  await expect(page.getByTestId("report-pdf-de")).toBeVisible();
  const ctx = await browser.newContext({ baseURL: BASE, locale: "en-GB", viewport: { width: 1280, height: 860 } });
  const p2 = await ctx.newPage();
  await signIn(p2, reviewer, { tenantId: ws.tenantId });
  await expect(p2.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(p2.getByRole("link", { name: "Report" })).toHaveCount(0);
  await p2.goto("/console/report");
  await expect(p2.getByText("You do not have permission for this.", { exact: false })).toBeVisible();
  await expect(p2.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(p2.getByTestId("report-pdf-de")).toHaveCount(0);
  await expect(p2.getByTestId("report-print")).toHaveCount(0);
  await ctx.close();
});
// @relation(US-352, scope=range_end)
