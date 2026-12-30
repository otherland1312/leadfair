// Edge cases of the organiser import: the person-matching rules, German headers + lossy mappings,
// re-import of name-only rows, undo vs. staff work, Excel numbers and dates, erasure + Art. 15 of
// duplicate rows.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";
import { zip } from "../../apps/api/src/export.ts";
import { PART_BYTES } from "../../apps/api/src/import/routes.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());
type Ws = Awaited<ReturnType<Harness["workspace"]>>;

async function upload(ws: Ws, file: Buffer, name = "export.csv") {
  const start = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
    token: ws.ownerToken,
    body: { fileName: name, bytes: file.length, parts: Math.ceil(file.length / PART_BYTES), organiser: "Messe Leads" },
  });
  assert.equal(start.status, 201, start.text);
  assert.equal(
    (
      await h.call("PUT", `/api/imports/${start.json.id}/parts/0`, {
        token: ws.ownerToken,
        body: { data: file.toString("base64") },
      })
    ).status,
    200,
  );
  return (await h.call("GET", `/api/imports/${start.json.id}`, { token: ws.ownerToken })).json;
}
const csv = (head: string, ...rows: string[]) => Buffer.from([head, ...rows].join("\r\n"), "utf8");
const run = (ws: Ws, id: string, what: "dry-run" | "import", body: Record<string, unknown>) =>
  h.call("POST", `/api/imports/${id}/${what}`, { token: ws.ownerToken, body: { organiser: "Messe Leads", ...body } });
const leadsOf = async (ws: Ws) =>
  (await h.call("GET", `/api/leads?eventId=${ws.eventId}`, { token: ws.ownerToken })).json as any[];
const capture = async (ws: Ws, contact: Record<string, string>, over: Record<string, unknown> = {}) => {
  const l = h.lead(ws.eventId, { contact, ...over });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  return l.id as string;
};

// @relation(US-316-AC1, scope=range_start)
describe("the import follows the person-matching rules", () => {
  // @relation(US-316-AC1, scope=range_start)
  test("a role address (info@) never matches or dedupes; different badge IDs are never duplicates", async () => {
    const ws = await h.workspace("RoleAddr");
    const anna = await capture(ws, {
      firstName: "Anna",
      lastName: "Becker",
      email: "info@kessler.example",
      company: "Kessler",
    });
    const job = await upload(
      ws,
      csv(
        "Badge;Vorname;Nachname;E-Mail;Position",
        "100235;Klaus;Weiß;info@kessler.example;Lagerleiter",
        "100236;Jürgen;Müller;info@kessler.example;Einkauf",
      ),
    );
    const r = await run(ws, job.id, "dry-run", {
      mapping: { badgeId: "Badge", firstName: "Vorname", lastName: "Nachname", email: "E-Mail", jobTitle: "Position" },
      options: { createUnmatched: true },
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(
      [r.json.summary.matched, r.json.summary.created, r.json.summary.duplicate],
      [0, 2, 0],
      "info@ is no key; 100235 and 100236 are two visitors",
    );
    await run(ws, job.id, "import", {
      mapping: { badgeId: "Badge", firstName: "Vorname", lastName: "Nachname", email: "E-Mail", jobTitle: "Position" },
      options: { createUnmatched: true },
    });
    const a = (await leadsOf(ws)).find((l) => l.id === anna);
    assert.equal(a.contact.jobTitle, undefined, "Anna's conversation never gets Klaus's job title");
  });
  // @relation(US-316-AC1, scope=range_end)

  // @relation(US-316-AC1, scope=range_start)
  test("a personal e-mail with a contradicting name is not a match (person name rule)", async () => {
    const ws = await h.workspace("NameRule");
    await capture(ws, { firstName: "Anna", lastName: "Becker", email: "a.becker@kessler.example" });
    const job = await upload(
      ws,
      csv("Vorname;Nachname;E-Mail", "Klaus;Weiß;a.becker@kessler.example", "A.;Becker;a.becker@kessler.example"),
    );
    const r = await run(ws, job.id, "dry-run", {
      mapping: { firstName: "Vorname", lastName: "Nachname", email: "E-Mail" },
      options: { createUnmatched: true },
    });
    assert.deepEqual(r.json.summary.matched, 1, '"A. Becker" is compatible, "Klaus Weiß" is not');
    assert.equal(r.json.summary.matchedByEmail, 1);
    assert.equal(r.json.summary.created, 1);
  });
  // @relation(US-316-AC1, scope=range_end)

  // @relation(US-316-AC1, scope=range_start)
  test("a scanned badge whose names contradict gets its own conversation and a same-person suggestion", async () => {
    const ws = await h.workspace("BadgeConflict");
    const d = new TestDevice();
    const m = d.create(ws.eventId, {
      source: "badge",
      rawQr: "100777",
      contact: { firstName: "Anna", lastName: "Becker" },
    });
    await d.send(h, ws.deviceKey, [m]);
    const job = await upload(ws, csv("Badge;Vorname;Nachname", "100777;Klaus;Weiß"));
    const mapping = { badgeId: "Badge", firstName: "Vorname", lastName: "Nachname" };
    const r = await run(ws, job.id, "dry-run", { mapping });
    assert.deepEqual(
      [r.json.summary.created, r.json.summary.nameConflicts],
      [1, 1],
      "created even with the option off: our team scanned it",
    );
    assert.match(r.json.rows[0].reason, /^name_conflict:Anna Becker/);
    await run(ws, job.id, "import", { mapping });
    const sug = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select count(*)::int as n from person_suggestion where tenant_id = $1", [ws.tenantId]),
      )
    ).rows[0].n;
    assert.ok(sug >= 1, "the person-matching trigger filed the duplicate-review suggestion");
    assert.equal((await leadsOf(ws)).find((l) => l.id === m.id).contact.firstName, "Anna");
  });
  // @relation(US-316-AC1, scope=range_end)
});
// @relation(US-316-AC1, scope=range_end)

// @relation(US-316-AC3, scope=range_start)
describe("German exports and lossy mappings", () => {
  // @relation(US-316-AC3, scope=range_start)
  test("'Vorname;Name' maps Name to the surname; a missing surname is warned and not remembered by default", async () => {
    const ws = await h.workspace("Vorname");
    const job = await upload(
      ws,
      csv(
        "Exhibitor export HM 2027",
        "Anrede;Vorname;Name;Firma;Telefon geschäftlich",
        "Frau;Jördis;Bäcker;Kessler AG;+49 511 1",
      ),
    );
    assert.deepEqual(job.mapping, {
      lastName: "Name",
      firstName: "Vorname",
      salutation: "Anrede",
      company: "Firma",
      phone: "Telefon geschäftlich",
    });
    const lossy = await run(ws, job.id, "dry-run", {
      mapping: { firstName: "Vorname", company: "Firma" },
      options: { createUnmatched: true },
    });
    assert.equal(lossy.status, 422, "first name alone is no identity");
    const noLast = await run(ws, job.id, "dry-run", {
      mapping: { firstName: "Vorname", fullName: "Anrede", company: "Firma" },
      options: { createUnmatched: true },
    });
    assert.equal(noLast.json.lossy, true);
    assert.ok(noLast.json.warnings.some((w: any) => w.code === "rows_without_last_name" && w.lossy));
    // an import without the remember flag leaves no remembered mapping
    await run(ws, job.id, "import", { mapping: job.mapping, options: { createUnmatched: true } });
    assert.deepEqual((await h.call("GET", "/api/import-mappings", { token: ws.ownerToken })).json.remembered, []);
    assert.equal((await leadsOf(ws))[0].contact.lastName, "Bäcker");
  });
  // @relation(US-316-AC3, scope=range_end)
});
// @relation(US-316-AC3, scope=range_end)

describe("re-import and undo", () => {
  // @relation(US-316-AC1, scope=range_start)
  test("a re-import of name-only rows creates nothing new", async () => {
    const ws = await h.workspace("Reimport");
    const file = csv("Vorname;Nachname;Firma", "Ole;Berg;Berg AG", "Pia;Lund;Lund KG");
    const opts = {
      mapping: { firstName: "Vorname", lastName: "Nachname", company: "Firma" },
      options: { createUnmatched: true },
    };
    await run(ws, (await upload(ws, file)).id, "import", opts);
    const second = await upload(
      ws,
      Buffer.from(["Firma;Nachname;Vorname", "Berg AG;Berg;Ole", "Lund KG;Lund;Pia"].join("\r\n")),
      "again.csv",
    );
    const r = await run(ws, second.id, "import", {
      ...opts,
      mapping: { firstName: "Vorname", lastName: "Nachname", company: "Firma" },
    });
    assert.deepEqual([r.json.summary.created, r.json.summary.matched], [0, 2], "same rows in another column order");
    assert.equal((await leadsOf(ws)).length, 2);
  });
  // @relation(US-316-AC1, scope=range_end)

  // @relation(US-316, scope=range_start)
  test("undo keeps a conversation staff worked on after the import", async () => {
    const ws = await h.workspace("UndoKeep");
    const job = await upload(
      ws,
      csv("Vorname;Nachname;E-Mail", "Eva;Lang;eva@lang.example", "Tom;Kurz;tom@kurz.example"),
    );
    await run(ws, job.id, "import", {
      mapping: { firstName: "Vorname", lastName: "Nachname", email: "E-Mail" },
      options: { createUnmatched: true },
    });
    const eva = (await leadsOf(ws)).find((l) => l.contact.lastName === "Lang");
    // a colleague answers the questions and adds a note
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "t" } }, (tx) =>
      tx.q(
        'update lead set answers = \'{"interest": ["Drives"]}\', version = version + 1 where tenant_id = $1 and id = $2',
        [ws.tenantId, eva.id],
      ),
    );
    const u = await h.call("POST", `/api/imports/${job.id}/undo`, { token: ws.ownerToken });
    assert.equal(u.status, 200, u.text);
    assert.deepEqual([u.json.removed, u.json.kept.map((k: any) => k.reason)], [1, ["changed_since"]]);
    const left = await leadsOf(ws);
    assert.deepEqual(
      left.map((l) => l.contact.lastName),
      ["Lang"],
      "Eva stays, Tom is gone",
    );
  });
  // @relation(US-316, scope=range_end)
});

describe("Excel numbers and dates", () => {
  // @relation(US-316-AC1, scope=range_start)
  test("long IDs keep their digits, zero-padded postcodes and date cells come out as written", async () => {
    const ws = await h.workspace("Excel");
    const d = new TestDevice();
    const m = d.create(ws.eventId, { source: "badge", rawQr: "100234000000000000" });
    await d.send(h, ws.deviceKey, [m]);
    const shared = `<sst><si><t>Badge</t></si><si><t>Nachname</t></si><si><t>PLZ</t></si><si><t>Scan-Datum</t></si><si><t>Bäcker</t></si></sst>`;
    const styles = `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="00000"/><numFmt numFmtId="165" formatCode="dd.mm.yyyy hh:mm"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>`;
    const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row><row r="2"><c r="A2"><v>1.0023400000000001E+17</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" s="1"><v>1067</v></c><c r="D2" s="2"><v>46489.4270833333</v></c></row></sheetData></worksheet>`;
    const file = zip([
      ["xl/sharedStrings.xml", Buffer.from(shared)],
      ["xl/styles.xml", Buffer.from(styles)],
      ["xl/worksheets/sheet1.xml", Buffer.from(sheet)],
    ]);
    const job = await upload(ws, file, "export.xlsx");
    assert.deepEqual(job.preview[0].cells, ["100234000000000000", "Bäcker", "01067", "2027-04-12 10:15"]);
    const r = await run(ws, job.id, "import", {
      mapping: { badgeId: "Badge", lastName: "Nachname", zip: "PLZ", scannedAt: "Scan-Datum" },
    });
    assert.equal(r.json.summary.matched, 1, "the badge scan is found");
    const lead = (await leadsOf(ws)).find((l) => l.id === m.id);
    assert.deepEqual([lead.contact.lastName, lead.contact.zip], ["Bäcker", "01067"]);
  });
  // @relation(US-316-AC1, scope=range_end)
});

describe("erasure and Art. 15 cover duplicate rows", () => {
  // @relation(US-316, scope=range_start)
  test("the subject's duplicate rows (badge only, full-name cell) are exported and erased", async () => {
    const ws = await h.workspace("EraseDup");
    const d = new TestDevice();
    const m = d.create(ws.eventId, {
      source: "badge",
      rawQr: "100235",
      contact: { firstName: "Jördis", lastName: "Bäcker" },
    });
    await d.send(h, ws.deviceKey, [m]);
    const job = await upload(
      ws,
      csv(
        "Badge;Vorname;Nachname;Firma",
        "100235;Jördis;Bäcker;Kessler",
        "100235;;;Kessler Dup",
        ";Jördis;Bäcker;Nur Name",
      ),
    );
    await run(ws, job.id, "import", {
      mapping: { badgeId: "Badge", firstName: "Vorname", lastName: "Nachname", company: "Firma" },
    });
    const verification = { method: "email_reply", reference: "reply from the subject" };
    const x = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: {
        kind: "access",
        leadIds: [m.id],
        confirmedUnmatched: [m.id],
        subject: { email: "j.baecker@kessler.example" },
        verification,
      },
    });
    assert.equal(x.status, 200, x.text);
    assert.deepEqual(
      x.json.organiserImports.map((r: any) => r.row).sort(),
      [2, 3, 4],
      "linked, duplicate and name-only rows",
    );
    const e = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: {
        kind: "erasure",
        leadIds: [m.id],
        confirmedUnmatched: [m.id],
        confirm: "ERASE",
        subject: { email: "j.baecker@kessler.example" },
        verification,
      },
    });
    assert.equal(e.status, 200, e.text);
    const left = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select n from import_row where tenant_id = $1 and job_id = $2", [ws.tenantId, job.id]),
      )
    ).rows;
    assert.deepEqual(left, [], "no row of the subject is left");
    void randomUUID;
  });
  // @relation(US-316, scope=range_end)
});
