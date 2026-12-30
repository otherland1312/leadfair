// @relation(US-116, US-113, US-114, US-118, US-117-AC3, scope=file)
// Console setup: badge source, connect now or later, mapping fixes,
// test lead with CRM link, consent-text checklist item + one e-mail.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";
import { badgeRuntime } from "../../apps/api/src/sync/badge.ts";
import { sweepTenant } from "../../apps/api/src/badge-setup/checklist.ts";

const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail } });
});
after(() => h?.stop());
type Ws = Awaited<ReturnType<Harness["workspace"]>>;

const VCARD =
  "BEGIN:VCARD\nVERSION:3.0\nN:Becker;Anna\nFN:Anna Becker\nORG:Kessler Antriebe\nTITLE:Einkauf\nEMAIL:anna.becker@kessler.example\nEND:VCARD";
const test_ = (ws: Ws, payload: string) =>
  h.call("POST", `/api/events/${ws.eventId}/badge-setup/test`, { token: ws.ownerToken, body: { payload } });

/** A pretix API answering from a list of positions; `down` makes it answer 503. */
function pretixStub(positions: Record<string, unknown>) {
  const s = { down: false, calls: [] as { url: string; auth: string | undefined }[] };
  badgeRuntime.fetch = async (url, init) => {
    s.calls.push({ url, auth: init?.headers?.authorization });
    if (s.down) return { status: 503, json: async () => ({}) };
    const id = new URL(url).searchParams.get("pseudonymization_id") ?? "";
    const hit = positions[id];
    return { status: 200, json: async () => ({ results: hit ? [hit] : [] }) };
  };
  return s;
}

// @relation(US-116, scope=range_start)
describe("what a badge scan gives us at this fair", () => {
  let ws: Ws;
  before(async () => {
    ws = await h.workspace("Badges");
  });
  after(() => {
    delete badgeRuntime.fetch;
    delete badgeRuntime.retryBaseMs;
  });

  // @relation(US-116-AC1, scope=range_start)
  test("a pasted sample decodes to vCard values, MeCard values or 'ID only'", async () => {
    const v = await test_(ws, VCARD);
    assert.equal(v.status, 200, v.text);
    assert.equal(v.json.result, "vcard");
    assert.deepEqual(
      [v.json.fields.firstName, v.json.fields.lastName, v.json.fields.company, v.json.fields.jobTitle],
      ["Anna", "Becker", "Kessler Antriebe", "Einkauf"],
    );
    assert.deepEqual(v.json.suggestion, { kind: "vcard", cameraDefault: "badge" });
    const m = await test_(ws, "MECARD:N:Weber,Jonas;ORG:Weber Robotik;EMAIL:jonas@weber.example;;");
    assert.equal(m.json.result, "vcard");
    assert.equal(m.json.fields.lastName, "Weber");
    const id = await test_(ws, "HM27-0042-7781");
    assert.deepEqual([id.json.result, id.json.id], ["id_only", "HM27-0042-7781"]);
    assert.deepEqual(id.json.suggestion, { kind: "id_only", cameraDefault: "card" });
    assert.equal((await test_(ws, "")).json.result, "empty");
    // nothing about a sample is stored on its own
    assert.equal(
      (await h.call("GET", `/api/events/${ws.eventId}/badge-setup`, { token: ws.ownerToken })).json.source,
      null,
    );
  });
  // @relation(US-116-AC1, scope=range_end)

  // @relation(US-116-AC2, scope=range_start)
  test("choosing 'ID only' switches the event's camera default to card mode", async () => {
    const put = await h.call("PUT", `/api/events/${ws.eventId}/badge-setup`, {
      token: ws.ownerToken,
      body: { kind: "id_only" },
    });
    assert.deepEqual([put.status, put.json.cameraDefault], [200, "card"]);
    const g = (await h.call("GET", `/api/events/${ws.eventId}/badge-setup`, { token: ws.ownerToken })).json;
    assert.deepEqual([g.source.kind, g.cameraDefault], ["id_only", "card"]);
    const v = await h.call("PUT", `/api/events/${ws.eventId}/badge-setup`, {
      token: ws.ownerToken,
      body: { kind: "vcard", sample: { firstName: "Anna", lastName: "Becker", company: "Kessler", junk: "x" } },
    });
    assert.equal(v.json.cameraDefault, "badge");
    assert.deepEqual(
      (await h.call("GET", `/api/events/${ws.eventId}/badge-setup`, { token: ws.ownerToken })).json.source.sample,
      { firstName: "Anna", lastName: "Becker", company: "Kessler" },
      "only contact values are kept",
    );
    // booth staff cannot change the setup
    assert.equal(
      (await h.call("PUT", `/api/events/${ws.eventId}/badge-setup`, { token: ws.deviceKey, body: { kind: "none" } }))
        .status,
      403,
    );
  });
  // @relation(US-116-AC2, scope=range_end)

  // @relation(US-116-AC3, scope=range_start)
  test("pretix: a sample badge resolves to fields; a failed lookup is queued and resolved later without a rescan", async () => {
    const stub = pretixStub({
      "PSN-77": {
        order: "ABC12",
        positionid: 1,
        attendee_name_parts: { given_name: "Lena", family_name: "Fischer" },
        attendee_email: "lena@fischer.example",
        company: "Fischer Werkzeug",
      },
    });
    const cfg = {
      baseUrl: "https://pretix.example",
      organizer: "messe",
      event: "hm27",
      lookup: "pseudonymization_id",
      token: "pretix-secret-token-1",
    };
    // the token is a credential: admin + MFA only; an event manager cannot set it
    const emEmail = `em-${randomUUID().slice(0, 6)}@badges.test`;
    await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email: emEmail, role: "event_manager" } });
    const em = await h.login(emEmail);
    assert.equal(
      (await h.call("PUT", `/api/events/${ws.eventId}/badge-setup/pretix`, { token: em, body: cfg })).status,
      403,
    );
    const put = await h.call("PUT", `/api/events/${ws.eventId}/badge-setup/pretix`, {
      token: ws.ownerToken,
      body: cfg,
    });
    assert.equal(put.status, 200, put.text);
    const g = await h.call("GET", `/api/events/${ws.eventId}/badge-setup`, { token: ws.ownerToken });
    assert.equal(g.json.provider.provider, "pretix");
    assert.ok(!g.text.includes("pretix-secret-token-1"), "the token never comes back");
    const s = await test_(ws, "PSN-77");
    assert.equal(s.json.result, "lookup", s.text);
    assert.deepEqual(
      [s.json.fields.firstName, s.json.fields.lastName, s.json.fields.company],
      ["Lena", "Fischer", "Fischer Werkzeug"],
    );
    assert.equal(stub.calls.at(-1)!.auth, "Token pretix-secret-token-1");
    assert.equal((await test_(ws, "PSN-00")).json.result, "lookup_not_found");
    // pretix down while staff scan: the scan is queued, then resolved on its own, no rescan
    stub.down = true;
    assert.equal((await test_(ws, "PSN-77")).json.result, "lookup_failed");
    badgeRuntime.retryBaseMs = 150;
    const d = new TestDevice();
    const m = d.create(ws.eventId, { source: "badge", rawQr: "PSN-77" });
    await d.send(h, ws.deviceKey, [m]);
    await h.until(async () =>
      ((await h.call("GET", `/api/badge-scans?event=${ws.eventId}`, { token: ws.ownerToken })).json as any[]).find(
        (x) => x.leadId === m.id && x.attempts >= 1,
      ),
    );
    stub.down = false;
    await h.until(
      async () =>
        ((await h.call("GET", `/api/badge-scans?event=${ws.eventId}`, { token: ws.ownerToken })).json as any[]).find(
          (x) => x.leadId === m.id,
        )?.status === "resolved",
      20_000,
    );
    const lead = (
      (await h.call("GET", `/api/leads?eventId=${ws.eventId}`, { token: ws.ownerToken })).json as any[]
    ).find((l) => l.id === m.id);
    assert.deepEqual([lead.contact.firstName, lead.contact.lastName], ["Lena", "Fischer"]);
    // a token is required when none is stored for that server
    const other = await h.call("PUT", `/api/events/${ws.eventId}/badge-setup/pretix`, {
      token: ws.ownerToken,
      body: { ...cfg, baseUrl: "https://other-pretix.example", token: undefined },
    });
    assert.equal(other.status, 422);
  });
  // @relation(US-116-AC3, scope=range_end)
});
// @relation(US-116, scope=range_end)

// @relation(US-113, US-114, US-118, scope=range_start)
describe("CRM: connect now or later, mapping fixes, test lead", () => {
  // @relation(US-113-AC1, scope=range_start)
  test("connecting loads the field list within 30 s and the setup step shows 'Connected to <portal>'", async () => {
    const ws = await h.workspace("Connect");
    const conn = await h.connectHubSpot(ws);
    assert.ok(conn.done.discoveryMs < 30_000);
    const t0 = Date.now();
    const schema = await h.call("GET", `/api/integrations/${conn.integrationId}/schema`, { token: ws.ownerToken });
    assert.equal(schema.status, 200);
    assert.ok(Date.now() - t0 < 30_000);
    assert.ok(schema.json.objects.find((o: any) => o.name === "contacts").fields.length > 3);
    const setup = (await h.call("GET", `/api/events/${ws.eventId}/setup`, { token: ws.ownerToken })).json;
    const crm = setup.steps.find((s: any) => s.key === "crm");
    assert.equal(crm.done, true);
    assert.equal(crm.summary.kind, "hubspot");
    assert.ok(crm.summary.name, "the portal name for 'Connected to <portal>'");
  });
  // @relation(US-113-AC1, scope=range_end)

  // @relation(US-114-AC1, scope=range_start)
  test("a type mismatch and a missing required CRM field are listed per row with a fix; activation stays blocked; one-click picklist fix", async () => {
    const ws = await h.workspace("Mapfix");
    const conn = await h.connectSalesforce(ws);
    const id = conn.integrationId;
    const base = (await h.call("GET", `/api/integrations/${id}/templates`, { token: ws.ownerToken })).json.find(
      (t: any) => t.mode === "lead",
    ).doc;
    const person = base.objects[0];
    const broken = {
      ...base,
      objects: [
        {
          ...person,
          fields: [
            ...person.fields.filter((f: any) => f.target !== "Company" && f.target !== "Rating"),
            { target: "NumberOfEmployees", source: "answers.budget" },
            {
              target: "Rating",
              source: "answers.timeline",
              transforms: [
                { op: "map", values: { "< 3 months": "Hot", "3-12 months": "Warm", "> 12 months": "Colder" } },
              ],
            },
          ],
        },
      ],
    };
    const draft = await h.call("POST", `/api/integrations/${id}/mappings`, {
      token: ws.ownerToken,
      body: { doc: broken },
    });
    const chk = await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/check`, {
      token: ws.ownerToken,
    });
    assert.equal(chk.status, 200, chk.text);
    assert.equal(chk.json.canActivate, false);
    const row = (code: string) => chk.json.issues.find((i: any) => i.code === code);
    assert.equal(
      row("type_mismatch").fix.en,
      'Salesforce expects another kind of value in Lead.NumberOfEmployees than the answer to "Budget confirmed?" gives. Map the answer to "Budget confirmed?" to another Salesforce field, or map a question of the right kind to Lead.NumberOfEmployees.',
    );
    assert.match(row("type_mismatch").fix.de, /erwartet in Lead\.NumberOfEmployees eine andere Art von Wert/);
    assert.match(
      row("required_unmapped").fix.en,
      /Salesforce requires Lead\.Company for every new record\. Map a question or a fixed value/,
    );
    for (const i of chk.json.issues) assert.ok(i.fix.en && i.fix.de, `${i.code} has a fix`);
    assert.equal(
      (
        await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/activate`, {
          token: ws.ownerToken,
        })
      ).status,
      422,
      "activation is blocked until the dry-run passes",
    );
    // "Colder" has no sure match (no guessing across vocabularies): the admin picks the value
    const pk = row("picklist_value");
    assert.equal(pk.fix.oneClick, undefined);
    assert.deepEqual([pk.fix.translate.bad, pk.fix.translate.suggested], [["Colder"], {}]);
    const none = await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/fix`, {
      token: ws.ownerToken,
      body: { object: "Lead", field: "Rating" },
    });
    assert.deepEqual([none.status, none.json.missing], [422, ["Colder"]]);
    const fixed = await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/fix`, {
      token: ws.ownerToken,
      body: { object: "Lead", field: "Rating", values: { Colder: "Cold" } },
    });
    assert.equal(fixed.status, 200, fixed.text);
    assert.ok(fixed.json.version > draft.json.version);
    assert.ok(!fixed.json.issues.some((i: any) => i.code === "picklist_value"), "the picklist problem is gone");
    assert.ok(
      fixed.json.issues.some((i: any) => i.code === "required_unmapped"),
      "the others stay",
    );
    // booth logins cannot read or fix mappings
    assert.equal(
      (await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/check`, { token: ws.deviceKey }))
        .status,
      403,
    );
  });
  // @relation(US-114-AC1, scope=range_end)

  // @relation(US-114-AC1, scope=range_start)
  test("several bad values: every one needs a translation; no answer is dropped silently", async () => {
    const ws = await h.workspace("Mapmulti");
    const conn = await h.connectSalesforce(ws);
    const id = conn.integrationId;
    const base = (await h.call("GET", `/api/integrations/${id}/templates`, { token: ws.ownerToken })).json.find(
      (t: any) => t.mode === "lead",
    ).doc;
    // the default mapping maps lead.rating -> Lead.Rating in the Lead template: drop it, this case maps an answer there
    const person = { ...base.objects[0], fields: base.objects[0].fields.filter((f: any) => f.target !== "Rating") };
    const doc = {
      ...base,
      objects: [{ ...person, fields: [...person.fields, { target: "Rating", source: "answers.timeline" }] }],
    };
    const draft = await h.call("POST", `/api/integrations/${id}/mappings`, { token: ws.ownerToken, body: { doc } });
    const chk = (
      await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/check`, { token: ws.ownerToken })
    ).json;
    const pk = chk.issues.find((i: any) => i.code === "picklist_value");
    assert.equal(pk.fix.oneClick, undefined, "no one-click fix with several bad values");
    const bad: string[] = pk.fix.translate.bad;
    assert.ok(bad.length >= 3);
    const partial = await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/fix`, {
      token: ws.ownerToken,
      body: { object: "Lead", field: "Rating", values: { [bad[0]!]: "Hot" } },
    });
    assert.equal(partial.status, 422);
    assert.deepEqual(partial.json.missing, bad.slice(1), "the values without a translation are named");
    const all = Object.fromEntries(bad.map((b, i) => [b, ["Hot", "Warm", "Cold"][i % 3]!]));
    const ok = await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/fix`, {
      token: ws.ownerToken,
      body: { object: "Lead", field: "Rating", values: all },
    });
    assert.equal(ok.status, 200, ok.text);
    assert.ok(
      !ok.json.issues.some((i: any) => i.code === "picklist_value" || i.code === "values_untranslated"),
      JSON.stringify(ok.json.issues.map((i: any) => i.code)),
    );
    // a translation that leaves an answer out is reported, never green (the dry-run stays red)
    const gap = {
      ...base,
      objects: [
        {
          ...person,
          fields: [
            ...person.fields,
            { target: "Rating", source: "answers.timeline", transforms: [{ op: "map", values: { [bad[0]!]: "Hot" } }] },
          ],
        },
      ],
    };
    const g = await h.call("POST", `/api/integrations/${id}/mappings`, { token: ws.ownerToken, body: { doc: gap } });
    const gc = (
      await h.call("POST", `/api/integrations/${id}/mappings/${g.json.version}/check`, { token: ws.ownerToken })
    ).json;
    assert.equal(gc.canActivate, false);
    assert.ok(gc.issues.some((i: any) => i.code === "values_untranslated" && i.fix.en.includes(bad[1]!)));
  });
  // @relation(US-114-AC1, scope=range_end)

  // @relation(US-118-AC1, scope=range_start)
  test("the test lead shows 'in the CRM' with a link to the record", async () => {
    const ws = await h.workspace("Testlead");
    const conn = await h.connectHubSpot(ws);
    assert.equal(
      (await h.call("GET", `/api/events/${ws.eventId}/setup/test-lead`, { token: ws.ownerToken })).json.state,
      "none",
    );
    const sent = await h.call("POST", `/api/events/${ws.eventId}/setup/test-lead`, { token: ws.ownerToken });
    assert.equal(sent.status, 201, sent.text);
    const t = await h.until(async () => {
      const r = (await h.call("GET", `/api/events/${ws.eventId}/setup/test-lead`, { token: ws.ownerToken })).json;
      return r.state === "in_crm" ? r : null;
    });
    assert.equal(t.crm, "hubspot");
    assert.match(t.recordUrl, /^https:\/\/app\.hubspot\.com\/contacts\/4242\/record\/0-1\/[\w-]+$/);
    assert.ok(conn.sim.list("contacts").some((c: any) => c.id === t.crmId || JSON.stringify(c).includes(t.crmId)));
  });
  // @relation(US-118-AC1, scope=range_end)

  // @relation(US-118-AC1, scope=range_start)
  test("without a CRM the test lead is stored and waits for the CSV export", async () => {
    const ws = await h.workspace("Csvlead");
    await h.call("POST", `/api/events/${ws.eventId}/setup/skip-crm`, { token: ws.ownerToken, body: { skipped: true } });
    await h.call("POST", `/api/events/${ws.eventId}/setup/test-lead`, { token: ws.ownerToken });
    assert.equal(
      (await h.call("GET", `/api/events/${ws.eventId}/setup/test-lead`, { token: ws.ownerToken })).json.state,
      "stored_for_csv",
    );
  });
  // @relation(US-118-AC1, scope=range_end)
});
// @relation(US-113, US-114, US-118, scope=range_end)

// @relation(US-117-AC3, scope=range_start)
describe("consent text missing <= 72 h before the event", () => {
  // dates in the event's time zone (Europe/Berlin), where the checklist counts days
  const soon = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
  const publish = (ws: Ws, purpose: string, language: string) =>
    h.call("POST", "/api/consent-notices", {
      token: ws.ownerToken,
      body: { purpose, language, version: `v-${randomUUID().slice(0, 6)}`, body: `Text ${purpose} ${language}` },
    });

  // @relation(US-117-AC3, scope=range_start)
  test("a blocking checklist item and exactly one e-mail to the event manager", async () => {
    const ws = await h.workspace("Consentcheck");
    const emEmail = `em-${randomUUID().slice(0, 6)}@consentcheck.test`;
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: emEmail, role: "event_manager", eventScopes: [ws.eventId] },
    });
    await h.call("PATCH", `/api/events/${ws.eventId}`, {
      token: ws.ownerToken,
      body: { startsOn: soon(5), endsOn: soon(7), languages: ["en", "de"] },
    });
    for (const p of ["marketing_email", "capture_notice"]) assert.equal((await publish(ws, p, "en")).status, 201);
    // 5 days ahead: a to-do, not blocking, no mail
    let c = (await h.call("GET", `/api/events/${ws.eventId}/setup/checklist`, { token: ws.ownerToken })).json;
    const item = () => c.items.find((i: any) => i.key === "consent_text");
    assert.deepEqual(
      [item().state, item().missing],
      ["todo", [{ language: "de", purposes: ["marketing_email", "capture_notice"] }]],
    );
    // 2 days ahead: blocking, and one e-mail to the event manager
    await h.call("PATCH", `/api/events/${ws.eventId}`, {
      token: ws.ownerToken,
      body: { startsOn: soon(2), endsOn: soon(4) },
    });
    c = (await h.call("GET", `/api/events/${ws.eventId}/setup/checklist`, { token: ws.ownerToken })).json;
    assert.equal(item().state, "blocking");
    assert.equal(c.blocking, 1);
    await h.until(() => mail.sent.some((m) => m.to === emEmail));
    // again: the checklist and the hourly sweep never send a second one
    await h.call("GET", `/api/events/${ws.eventId}/setup/checklist`, { token: ws.ownerToken });
    await sweepTenant(
      { db: h.db, jobs: h.jobs, mail, mailFrom: "x@leadfair.test", consoleUrl: "http://localhost/console" },
      ws.tenantId,
    );
    await new Promise((r) => setTimeout(r, 500));
    const mine = mail.sent.filter((m) => m.messageId.includes(ws.eventId));
    assert.equal(mine.length, 1, "exactly one e-mail");
    assert.equal(mine[0]!.to, emEmail, "to the event manager, not the owner");
    assert.match(
      mine[0]!.text,
      /German \/ Deutsch: consent text \(Einwilligung\), notice text \(Datenschutzhinweise\)/,
    );
    c = (await h.call("GET", `/api/events/${ws.eventId}/setup/checklist`, { token: ws.ownerToken })).json;
    assert.equal(item().notice.recipients, 1);
    // published: done
    for (const p of ["marketing_email", "capture_notice"]) await publish(ws, p, "de");
    c = (await h.call("GET", `/api/events/${ws.eventId}/setup/checklist`, { token: ws.ownerToken })).json;
    assert.equal(item().state, "done");
  });
  // @relation(US-117-AC3, scope=range_end)

  // @relation(US-117-AC3, scope=range_start)
  test("the hourly sweep sends the notice without anyone opening the console", async () => {
    const ws = await h.workspace("Consentsweep");
    await h.call("PATCH", `/api/events/${ws.eventId}`, {
      token: ws.ownerToken,
      body: { startsOn: soon(1), endsOn: soon(2), languages: ["en"] },
    });
    const r = await sweepTenant(
      { db: h.db, jobs: h.jobs, mail, mailFrom: "x@leadfair.test", consoleUrl: "http://localhost/console" },
      ws.tenantId,
    );
    assert.equal(r.sent, 1);
    assert.ok(
      mail.sent.some((m) => m.to === ws.ownerEmail && m.messageId.includes(ws.eventId)),
      "no event manager: the owner gets it",
    );
  });
  // @relation(US-117-AC3, scope=range_end)
});
// @relation(US-117-AC3, scope=range_end)

// @relation(US-116, scope=range_start)
describe("provider sample tests are rate limited", () => {
  // @relation(US-116-AC3, scope=range_start)
  test("an event manager cannot harvest attendees through the sample test", async () => {
    const ws = await h.workspace("Harvest");
    await h.call("PUT", `/api/events/${ws.eventId}/badge-provider`, {
      token: ws.ownerToken,
      body: { provider: { provider: "fake" } },
    });
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await test_(ws, `LC-${1000 + i}`)).status);
    assert.deepEqual(codes.slice(0, 10), Array(10).fill(200));
    assert.equal(codes[11], 429);
    assert.equal((await test_(ws, VCARD)).status, 200, "decoding a vCard needs no lookup and is not limited");
  });
  // @relation(US-116-AC3, scope=range_end)
});
// @relation(US-116, scope=range_end)
