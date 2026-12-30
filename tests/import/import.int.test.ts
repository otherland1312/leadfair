// @relation(US-316, scope=file)
// Import of the organiser's lead export. Rows that match a captured
// conversation (badge ID, else e-mail) fill its empty fields; other rows create conversations whose
// persons come from the person dedupe; per-row result; mapping remembered per organiser; undo.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";
import { PART_BYTES } from "../../apps/api/src/import/routes.ts";
import { importRuntime } from "../../apps/api/src/import/plan.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());
type Ws = Awaited<ReturnType<Harness["workspace"]>>;

const HEAD = "Besucher-ID;Vorname;Nachname;Firma;Position;E-Mail";
const csvOf = (...rows: string[]) => Buffer.from([HEAD, ...rows].join("\r\n") + "\r\n", "utf8");

async function upload(ws: Ws, file: Buffer, o: { name?: string; organiser?: string; eventId?: string } = {}) {
  const parts = Math.ceil(file.length / PART_BYTES);
  const start = await h.call("POST", `/api/events/${o.eventId ?? ws.eventId}/imports`, {
    token: ws.ownerToken,
    body: {
      fileName: o.name ?? "leadsuccess-export.csv",
      bytes: file.length,
      parts,
      ...(o.organiser ? { organiser: o.organiser } : {}),
    },
  });
  assert.equal(start.status, 201, start.text);
  for (let n = 0; n < parts; n++) {
    const r = await h.call("PUT", `/api/imports/${start.json.id}/parts/${n}`, {
      token: ws.ownerToken,
      body: { data: file.subarray(n * PART_BYTES, (n + 1) * PART_BYTES).toString("base64") },
    });
    assert.equal(r.status, 200, r.text);
  }
  const job = await h.call("GET", `/api/imports/${start.json.id}`, { token: ws.ownerToken });
  return job.json;
}
const leadsOf = async (ws: Ws) =>
  (await h.call("GET", `/api/leads?eventId=${ws.eventId}`, { token: ws.ownerToken })).json as any[];
const personOf = async (ws: Ws, id: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select person_id from lead where tenant_id = $1 and id = $2", [ws.tenantId, id]),
    )
  ).rows[0]?.person_id;

// @relation(US-316, scope=range_start)
describe("organiser export import", () => {
  let ws: Ws;
  let scanned: string; // ID-only badge scan, no names
  let typed: string; // badge scan where staff typed the last name
  let byMail: string; // a conversation known by e-mail
  let jobId: string;
  const MAPPING = {
    badgeId: "Besucher-ID",
    firstName: "Vorname",
    lastName: "Nachname",
    company: "Firma",
    jobTitle: "Position",
    email: "E-Mail",
  };
  const FILE = csvOf(
    "LS-1001;Anna;Becker;Kessler Antriebe GmbH;Einkauf;anna.becker@kessler.example", // matches the ID-only scan
    "LS-1002;Jonas;Weber;Weber Robotik;CTO;", // matches the scan with a typed last name
    ";Mia;Schulz;Schulz AG;;mia@schulz.example", // matches by e-mail
    'LS-2001;Lena;Fischer;=HYPERLINK("http://x");Einkauf;lena@fischer.example', // not scanned -> created
    "LS-1001;Anna;Becker;Kessler Antriebe GmbH;;", // same badge again -> duplicate
    ";;;Nur Firma GmbH;;", // nothing to match or create -> error
    "LS-2002;Paul;Klein;Klein KG;;kein-mail", // created; the invalid e-mail is left out
  );

  before(async () => {
    ws = await h.workspace("Importer");
    const d = new TestDevice();
    const a = d.create(ws.eventId, {
      source: "badge",
      rawQr: "LS-1001",
      completed: true,
      answers: { interest: ["Drives"], followup: "Call" },
    });
    const b = d.create(ws.eventId, {
      source: "badge",
      rawQr: "LS-1002",
      contact: { lastName: "Weber", company: "Typed Robotik GmbH" },
      completed: true,
      answers: { interest: ["Drives"], followup: "Call" },
    });
    assert.equal((await d.send(h, ws.deviceKey, [a, b])).status, 200);
    scanned = a.id;
    typed = b.id;
    const m = h.lead(ws.eventId, { contact: { lastName: "Schulz", email: "mia@schulz.example" } });
    assert.equal((await h.call("PUT", `/api/leads/${m.id}`, { token: ws.deviceKey, body: m })).status, 200);
    byMail = m.id;
    // ID-only scans have no name: the CRM refuses them (error queue) until the export fills them in
    await h.until(async () => (await leadsOf(ws)).filter((l) => l.sync.status !== "pending").length === 3);
  });

  // @relation(US-316-AC3, scope=range_start)
  test("the upload is parsed; headers, 5 preview rows and a guessed mapping come back", async () => {
    const job = await upload(ws, FILE);
    jobId = job.id;
    assert.equal(job.status, "parsed");
    assert.equal(job.rowCount, 7);
    assert.deepEqual(job.headers, HEAD.split(";"));
    assert.equal(job.preview.length, 5);
    assert.equal(job.organiser, "LeadSuccess (convey)", "recognised from the file name");
    assert.deepEqual(job.mapping, MAPPING);
  });
  // @relation(US-316-AC3, scope=range_end)

  // @relation(US-316-AC2, scope=range_start)
  test("the dry-run reports matched / created / duplicate / error per row and writes nothing", async () => {
    const r = await h.call("POST", `/api/imports/${jobId}/dry-run`, {
      token: ws.ownerToken,
      body: { organiser: "LeadSuccess (convey)", mapping: MAPPING, options: { createUnmatched: true } },
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.summary, {
      rows: 7,
      matched: 3,
      created: 2,
      duplicate: 1,
      error: 1,
      skipped: 0,
      filled: 3,
      matchedByEmail: 1,
      withoutAnswers: 0,
      nameConflicts: 0,
    });
    assert.deepEqual(
      r.json.rows.map((x: any) => [x.n, x.outcome, x.reason]),
      [
        [4, "matched", "by_email"],
        [6, "duplicate", "same_badge_as_row:2"],
        [7, "error", "no_identity"],
      ],
    );
    assert.deepEqual(
      r.json.warnings.map((w: any) => [w.code, w.n]),
      [["without_answers", 2]],
      "the questionnaire has required questions",
    );
    assert.equal((await leadsOf(ws)).length, 3, "a dry-run writes nothing");
  });
  // @relation(US-316-AC2, scope=range_end)

  // @relation(US-316-AC1, scope=range_start)
  test("badge-ID rows fill the captured conversation (complement only); others create conversations tagged organiser export", async () => {
    const r = await h.call("POST", `/api/imports/${jobId}/import`, {
      token: ws.ownerToken,
      body: {
        organiser: "LeadSuccess (convey)",
        mapping: { ...MAPPING },
        options: { createUnmatched: true },
        remember: true,
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.summary, {
      rows: 7,
      matched: 3,
      created: 2,
      duplicate: 1,
      error: 1,
      skipped: 0,
      filled: 3,
      matchedByEmail: 1,
      withoutAnswers: 2,
      nameConflicts: 0,
      truncated: false,
    });
    const leads = await leadsOf(ws);
    const a = leads.find((l) => l.id === scanned);
    assert.deepEqual(
      [a.contact.firstName, a.contact.lastName, a.contact.company, a.contact.email],
      ["Anna", "Becker", "Kessler Antriebe GmbH", "anna.becker@kessler.example"],
    );
    const b = leads.find((l) => l.id === typed);
    assert.equal(b.contact.company, "Typed Robotik GmbH", "a value staff typed wins over the export");
    assert.equal(b.contact.firstName, "Jonas");
    assert.equal(
      leads.find((l) => l.id === byMail).contact.company,
      "Schulz AG",
      "matched by e-mail, empty company filled",
    );
    const made = leads.filter((l) => String(l.capturedBy).startsWith("Organiser export · LeadSuccess"));
    assert.equal(made.length, 2);
    const lena = made.find((l) => l.contact.lastName === "Fischer");
    assert.deepEqual([lena.source, lena.rawQr], ["badge", "LS-2001"]);
    assert.equal(
      made.find((l) => l.contact.lastName === "Klein").contact.email,
      undefined,
      "an invalid e-mail is left out",
    );
    // a later booth scan of the same badge is the same person
    const d = new TestDevice();
    const again = d.create(ws.eventId, { source: "badge", rawQr: "LS-2001" });
    await d.send(h, ws.deviceKey, [again]);
    assert.equal(await personOf(ws, again.id), await personOf(ws, lena.id));
    // minimum lead: complete without answers (marked organiser export); the CRM push waits for the undo window
    assert.ok(lena.completedAt, "complete although the required questions have no answers");
    assert.equal((leads.find((l) => l.id === lena.id) as any).sync.status, "pending");
    assert.ok(![...h.fakeCrm(ws.tenantId).contacts.values()].some((c: any) => JSON.stringify(c).includes("Fischer")));
    // the filled scan goes to the CRM again with the names (complement)
    await h.until(() =>
      [...h.fakeCrm(ws.tenantId).contacts.values()].some((c: any) => JSON.stringify(c).includes("Kessler Antriebe")),
    );
  });
  // @relation(US-316-AC1, scope=range_end)

  // @relation(US-316-AC2, scope=range_start)
  test("the per-row result (table and formula-safe CSV)", async () => {
    const rows = (await h.call("GET", `/api/imports/${jobId}/rows`, { token: ws.ownerToken })).json;
    assert.deepEqual(
      rows.map((r: any) => [r.n, r.outcome]),
      [
        [2, "matched"],
        [3, "matched"],
        [4, "matched"],
        [5, "created"],
        [6, "duplicate"],
        [7, "error"],
        [8, "created"],
      ],
    );
    assert.equal(rows[0].name, "Anna Becker");
    assert.equal(rows[7 - 2].reason, "no_identity");
    assert.equal(rows[6].reason, "bad_email|without_answers");
    assert.equal(rows[3].reason, "without_answers");
    assert.equal(rows[2].reason, "by_email");
    const csv = await h.call("GET", `/api/imports/${jobId}/result.csv`, { token: ws.ownerToken });
    assert.equal(csv.status, 200);
    assert.match(
      csv.text,
      /"5","created","Imported without answers to the required questions \(organiser export\)\.","",/,
    );
    assert.match(
      csv.text,
      /"8","created","The e-mail is not a valid address and was left out\. Imported without answers/,
    );
    const de = await h.call("GET", `/api/imports/${jobId}/result.csv?lang=de`, { token: ws.ownerToken });
    assert.match(de.text, /^\ufeff"Row";"Result";/, "German Excel gets semicolons");
    assert.match(csv.text, /"'=HYPERLINK\(""http:\/\/x""\)"/, "a formula cell is neutralised");
    assert.match(csv.text, /Same badge ID as row 2\./);
  });
  // @relation(US-316-AC2, scope=range_end)

  // @relation(US-316-AC3, scope=range_start)
  test("the mapping is remembered per organiser; a re-import creates no duplicates", async () => {
    const job = await upload(ws, FILE, { name: "export-2.csv", organiser: "LeadSuccess (convey)" });
    assert.deepEqual(job.mapping, MAPPING);
    assert.equal(job.summary.remembered, true);
    const r = await h.call("POST", `/api/imports/${job.id}/dry-run`, {
      token: ws.ownerToken,
      body: { organiser: "LeadSuccess (convey)", mapping: MAPPING },
    });
    assert.equal(r.json.summary.created, 0, "the visitors created by the first import are matched now");
    assert.equal(r.json.summary.matched, 5);
    const maps = (await h.call("GET", "/api/import-mappings", { token: ws.ownerToken })).json;
    assert.deepEqual(
      maps.remembered.map((m: any) => [m.key, m.organiser]),
      [["leadsuccess-convey", "LeadSuccess (convey)"]],
    );
  });
  // @relation(US-316-AC3, scope=range_end)

  // @relation(US-316, scope=range_start)
  test("undo removes created conversations and restores filled ones", async () => {
    const before = (await leadsOf(ws)).length;
    const u = await h.call("POST", `/api/imports/${jobId}/undo`, { token: ws.ownerToken });
    assert.equal(u.status, 200, u.text);
    assert.deepEqual([u.json.removed, u.json.restored], [2, 3]);
    const leads = await leadsOf(ws);
    assert.equal(leads.length, before - 2);
    assert.equal(leads.find((l) => l.id === scanned).contact.firstName, undefined);
    assert.equal(leads.find((l) => l.id === typed).contact.company, "Typed Robotik GmbH");
    assert.equal(leads.find((l) => l.id === typed).contact.firstName, undefined, "the filled first name is taken back");
    assert.equal((await h.call("POST", `/api/imports/${jobId}/undo`, { token: ws.ownerToken })).status, 409);
  });
  // @relation(US-316, scope=range_end)
});
// @relation(US-316, scope=range_end)

// @relation(US-316, scope=range_start)
describe("undo window, permissions and options", () => {
  // @relation(US-316-AC1, scope=range_start)
  test("after the undo window the created conversations go to the CRM; undo is refused", async () => {
    const ws = await h.workspace("ImportWindow");
    // no required questions: created conversations are complete and go to the CRM after the window
    const ev = await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: {
        slug: "open",
        name: "Open questions",
        questionnaire: {
          id: "q",
          title: "q",
          questions: [{ id: "t", label: "Topic", type: "single", options: ["A", "B"] }],
        },
      },
    });
    importRuntime.undoWindowMs = 300;
    try {
      const job = await upload(ws, csvOf("LS-9;Eva;Lang;Lang GmbH;;eva@lang.example"), { eventId: ev.json.id });
      const r = await h.call("POST", `/api/imports/${job.id}/import`, {
        token: ws.ownerToken,
        body: {
          organiser: "Scan2Lead",
          mapping: {
            badgeId: "Besucher-ID",
            firstName: "Vorname",
            lastName: "Nachname",
            company: "Firma",
            email: "E-Mail",
          },
          options: { createUnmatched: true },
        },
      });
      assert.equal(r.json.summary.created, 1);
      await h.until(
        () =>
          [...h.fakeCrm(ws.tenantId).contacts.values()].some((c: any) =>
            JSON.stringify(c).includes("eva@lang.example"),
          ),
        20_000,
      );
      const u = await h.call("POST", `/api/imports/${job.id}/undo`, { token: ws.ownerToken });
      assert.equal(u.status, 409);
      assert.equal(u.json.error, "undo_expired");
    } finally {
      importRuntime.undoWindowMs = 15 * 60_000;
    }
  });
  // @relation(US-316-AC1, scope=range_end)

  // @relation(US-316, scope=range_start)
  test("by default unscanned visitors are skipped, not created (Art. 25)", async () => {
    const ws = await h.workspace("ImportSkip");
    const job = await upload(ws, csvOf("LS-77;Ole;Berg;Berg AG;;"));
    const r = await h.call("POST", `/api/imports/${job.id}/dry-run`, {
      token: ws.ownerToken,
      body: { organiser: "Other", mapping: { badgeId: "Besucher-ID", lastName: "Nachname" } },
    });
    assert.equal(r.json.summary.skipped, 1);
    assert.equal(r.json.summary.created, 0);
  });
  // @relation(US-316, scope=range_end)

  // @relation(US-316, scope=range_start)
  test("S: booth logins cannot import; another workspace cannot see the job; a mapping must name file columns", async () => {
    const ws = await h.workspace("ImportAuth");
    const other = await h.workspace("ImportOther");
    const job = await upload(ws, csvOf("LS-1;A;B;C;;"));
    assert.equal(
      (
        await h.call("POST", `/api/events/${ws.eventId}/imports`, {
          token: ws.deviceKey,
          body: { fileName: "x.csv", bytes: 10, parts: 1 },
        })
      ).status,
      403,
    );
    assert.equal((await h.call("GET", `/api/imports/${job.id}`, { token: other.ownerToken })).status, 404);
    const staff = await h.login(`staff-${Date.now()}@importauth.test`);
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: `staff-${Date.now()}@importauth.test`, role: "booth_staff" },
    });
    void staff;
    const bad = await h.call("POST", `/api/imports/${job.id}/dry-run`, {
      token: ws.ownerToken,
      body: { organiser: "X", mapping: { badgeId: "Nope" } },
    });
    assert.equal(bad.status, 400);
    const none = await h.call("POST", `/api/imports/${job.id}/dry-run`, {
      token: ws.ownerToken,
      body: { organiser: "X", mapping: { company: "Firma" } },
    });
    assert.equal(none.status, 422);
  });
  // @relation(US-316, scope=range_end)

  // @relation(US-316, scope=range_start)
  test("S: a broken or oversized file fails with a reason; part sizes are enforced", async () => {
    const ws = await h.workspace("ImportBad");
    const job = await upload(ws, Buffer.from("PK\u0003\u0004garbage-not-a-zip"), { name: "x.xlsx" });
    assert.deepEqual([job.status, job.error], ["failed", "bad_xlsx"]);
    const big = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
      token: ws.ownerToken,
      body: { fileName: "x.csv", bytes: 11 * 1024 * 1024, parts: 18 },
    });
    assert.equal(big.status, 400);
    const s = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
      token: ws.ownerToken,
      body: { fileName: "x.csv", bytes: PART_BYTES + 10, parts: 2 },
    });
    const short = await h.call("PUT", `/api/imports/${s.json.id}/parts/0`, {
      token: ws.ownerToken,
      body: { data: Buffer.from("abc").toString("base64") },
    });
    assert.equal(short.status, 400, "a non-final part must be full size");
  });
  // @relation(US-316, scope=range_end)
});
// @relation(US-316, scope=range_end)
