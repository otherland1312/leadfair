// @relation(US-202, US-203, US-208, US-219, US-230, US-117, US-235, US-235-AC2, US-210a, US-216, REQ-F-102, US-401, scope=file)
// One visitor across card capture, persons and conversations (person, conversation, owner,
// rating, note log, team view) and consent (spoken consent -> double opt-in -> marketing permission, DSAR,
// erasure). Both phones are the real capture-core (CaptureFlow, LeadRepo, NoteRepo, Uploader) on
// node:sqlite; their downloads are the sync rules evaluated on the sync database as PowerSync's source
// role. The card is the English fixture fx-01.jpg (its labelled fields are the on-device OCR result), stored
// encrypted by a test double of CardStore (AES-256-GCM files in a temp dir).
//   card -> person + conversation, owner = the capturing login, rating A
//   spoken consent with the published text version -> one DOI mail in Mailpit
//   confirm -> lead_marketing_permission() = true
//   a colleague appends a note on the team view; both phones and the team route see it
//   DSAR export holds it all; erasure removes it from the main DB, the sync DB, both phones and the
//   card files on the phone
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureFlow, NoteRepo, contactOf, type ExtractApi } from "@leadfair/capture-core";
import { SmtpProvider, type MailMessage, type MailProvider } from "../../apps/api/src/followup/mail.ts";
import { harness, type Harness } from "../helpers/harness.ts";
import { simApp, type SimApp } from "../helpers/device.ts";
import { doiLinks, formPost, readyToSend } from "../helpers/mail-ready.ts";
import { member, openContractSource, type ContractSource } from "../sync/sync-helpers.ts";

const FIXTURES = join(import.meta.dirname, "../../apps/mobile/modules/card-capture/fixtures");
const MAILPIT = process.env.MAILPIT_URL;
process.env.TRUST_PROXY = "1";

/** Records every message; delivers it to Mailpit when MAILPIT_URL is set (int: leadfair-int-mailpit-1). */
class Tee implements MailProvider {
  readonly name = MAILPIT ? "smtp" : "memory";
  sent: MailMessage[] = [];
  private smtp = MAILPIT ? new SmtpProvider({ host: "127.0.0.1", port: Number(process.env.SMTP_PORT ?? 1025) }) : null;
  async send(m: MailMessage) {
    this.sent.push(m);
    if (this.smtp) return this.smtp.send(m);
    return { providerMessageId: `mem-${this.sent.length}` };
  }
}

/** Test double of CardStore.kt: each card is an AES-256-GCM file (+ thumbnail) named by a random id. */
class CardFiles {
  readonly dir = mkdtempSync(join(tmpdir(), "lc-cards-"));
  private key = randomBytes(32);
  store(jpeg: Buffer): string {
    const id = randomUUID();
    for (const [suffix, data] of [
      ["card", jpeg],
      ["thumb", jpeg.subarray(0, 2048)],
    ] as const) {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", this.key, iv);
      const body = Buffer.concat([c.update(data), c.final()]);
      writeFileSync(join(this.dir, `${id}.${suffix}`), Buffer.concat([iv, c.getAuthTag(), body]));
    }
    return `leadfaircard://${id}`;
  }
  private path = (ref: string, suffix: string) => join(this.dir, `${ref.slice("leadfaircard://".length)}.${suffix}`);
  read(ref: string): string | null {
    const p = this.path(ref, "card");
    if (!existsSync(p)) return null;
    const raw = readFileSync(p);
    const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return `data:image/jpeg;base64,${Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("base64")}`;
  }
  release(ref: string) {
    if (existsSync(this.path(ref, "card"))) unlinkSync(this.path(ref, "card"));
  }
  delete(ref: string) {
    for (const s of ["card", "thumb"]) if (existsSync(this.path(ref, s))) unlinkSync(this.path(ref, s));
  }
  sweep(keep: string[]) {
    const ids = new Set(keep.map((r) => r.slice("leadfaircard://".length)));
    for (const f of readdirSync(this.dir)) if (!ids.has(f.split(".")[0]!)) unlinkSync(join(this.dir, f));
  }
  files = () => readdirSync(this.dir);
  plaintextLeak = (needle: Buffer) => this.files().some((f) => readFileSync(join(this.dir, f)).includes(needle));
}

const mail = new Tee();
let h: Harness;
let src: ContractSource;
let ws: Awaited<ReturnType<Harness["workspace"]>>;
let jonas: Awaited<ReturnType<typeof member>>;
let mia: Awaited<ReturnType<typeof member>>;
let phoneA: SimApp;
let phoneB: SimApp;
let flow: CaptureFlow;
const cards = new CardFiles();
const label = JSON.parse(readFileSync(join(FIXTURES, "labels.json"), "utf8")).cards.find(
  (c: { file: string }) => c.file === "cards/fx-01.jpg",
);
const jpeg = readFileSync(join(FIXTURES, "cards/fx-01.jpg"));
const email = `m.wagner-${randomUUID().slice(0, 6)}@lindner-verpackung.example`;
let leadId = "";
let textDe = "";

before(async () => {
  h = await harness({ service: { mail } });
  src = await openContractSource();
  ws = await h.workspace("Crosswp");
  await readyToSend(h, ws);
  for (const [language, body] of [
    ["de", "Ja, die Lindner-Kontakte dürfen mir Angebote per E-Mail senden. Widerruf jederzeit."],
    ["en", "Yes, you may e-mail me offers. I can withdraw at any time."],
  ] as const) {
    const r = await h.call("POST", "/api/consent-notices", {
      token: ws.ownerToken,
      body: { purpose: "marketing_email", language, version: "v2", body },
    });
    assert.equal(r.status, 201, r.text);
  }
  jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "Jonas");
  mia = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "Mia");
  phoneA = await simApp(h, jonas.token, src);
  phoneB = await simApp(h, mia.token, src);
  const api: ExtractApi = {
    async extract(body) {
      const r = await h.call("POST", "/api/extract", { token: jonas.token, body });
      if (r.status >= 400) throw Object.assign(new Error(r.text), { status: r.status });
      return r.json.status === "done" ? { status: "done", fields: r.json.fields ?? {} } : { status: "queued" };
    },
  };
  flow = new CaptureFlow({
    repo: phoneA.repo,
    api,
    online: () => true,
    readImage: async (ref) => cards.read(ref),
    releaseImage: (ref) => cards.release(ref),
    deleteImage: (ref) => cards.delete(ref),
    sweepFiles: (keep) => cards.sweep(keep),
    wipeFiles: () => cards.sweep([]),
    locale: "de-DE",
    schedule: () => {},
  });
});
after(async () => {
  phoneA?.close();
  phoneB?.close();
  await src?.end();
  await h?.stop();
  rmSync(cards.dir, { recursive: true, force: true });
});

/** As the owner role inside the tenant (RLS is forced on public tables; schema sync has no RLS for the owner). */
async function asTenant<T>(
  fn: (c: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }) => Promise<T>,
): Promise<T> {
  const c = await h.owner.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('app.tenant_id', $1, true)", [ws.tenantId]);
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}
const one = async (sql: string, params: unknown[]) =>
  (await h.db.read(ws.tenantId, (q) => q.query(sql, params))).rows[0];
const sync = async (...phones: SimApp[]) => {
  for (const p of phones) await p.uploader.drain();
  await src.caughtUp();
  for (const p of phones) assert.ok(await p.download(), "download applied (upload queue empty)");
};

describe("card -> person + conversation -> spoken consent + DOI -> team note -> DSAR -> erasure everywhere", () => {
  // @relation(US-202, US-203, US-208, US-219, scope=range_start)
  test("the fixture card becomes a person and a conversation with an owner and a rating", async () => {
    const ref = cards.store(jpeg);
    assert.equal(cards.plaintextLeak(jpeg.subarray(100, 164)), false, "the card file is encrypted at rest");
    leadId = await flow.cardCaptured({ eventId: ws.eventId, capturedBy: "Jonas", uri: ref, cropped: true });
    // on-device OCR of fx-01 (its labelled fields, as ML Kit reads them on the emulator)
    await flow.ocrArrived(leadId, [
      { text: `${label.firstName} ${label.lastName}`, h: 40 },
      { text: label.company, h: 24 },
      { text: email, h: 16 },
    ]);
    await phoneA.repo.setRating(leadId, "A");
    await phoneA.uploader.drain();
    await flow.step();
    await phoneA.uploader.drain();
    const m = (await flow.meta(leadId))!;
    assert.equal(m.image_attached, 1, "the card image went up after the text");
    assert.deepEqual(
      cards.files().filter((f) => f.endsWith(".card")),
      [],
      "the full image left the phone once attached (thumbnail stays)",
    );
    assert.equal(cards.files().length, 1);

    const lead = await one(
      "select person_id, owner_user_id, owner_label, rating, contact ->> 'lastName' as last, contact ->> 'email' as email, card_image is not null as has_card from lead where id = $1",
      [leadId],
    );
    assert.equal(lead.last, label.lastName, "server fields from the OCR text (mock extraction reads the text)");
    assert.equal(lead.email, email);
    assert.equal(lead.rating, "A");
    assert.equal(`user:${lead.owner_user_id}`, jonas.ref, "owner = the capturing login");
    assert.ok(lead.owner_label?.startsWith("jonas-"));
    assert.ok(lead.has_card, "the card image is stored on the server");
    const person = await one("select id, first_name, last_name, emails from person where id = $1", [lead.person_id]);
    assert.ok(person, "one person for the visitor");
    assert.equal(person.last_name, label.lastName);
    assert.deepEqual(person.emails, [email.toLowerCase()]);
    assert.equal(
      contactOf((await phoneA.repo.get(leadId))!).lastName,
      label.lastName,
      "the server's fields reached the phone",
    );
  });
  // @relation(US-202, US-203, US-208, US-219, scope=range_end)

  // @relation(US-230, US-117, US-235, scope=range_start)
  test("a spoken consent with the shown text version sends one DOI mail (Mailpit); confirming sets the marketing permission", async () => {
    await sync(phoneA);
    const texts = await phoneA.db.getAll<{ id: string; language: string; version: string }>(
      "select id, language, version from consent_texts where purpose = 'marketing_email'",
      [],
    );
    textDe = texts.find((x) => x.language === "de" && x.version === "v2")!.id;
    assert.ok(textDe, "the published text reached the phone (consent_texts bucket)");
    await phoneA.repo.setConsent(leadId, {
      marketingEmail: true,
      capturedAt: new Date().toISOString(),
      noticeVersion: "v2",
      language: "de",
      method: "spoken",
      textVersionId: textDe,
    });
    await phoneA.uploader.drain();
    const rec = await one(
      "select method, text_version_id, language, recorded_by, doi_status from consent_record where lead_id = $1 and purpose = 'marketing_email'",
      [leadId],
    );
    assert.deepEqual(
      [rec.method, rec.text_version_id, rec.language, rec.recorded_by],
      ["spoken", textDe, "de", jonas.ref],
    );
    assert.equal(
      (await one("select lead_marketing_permission($1, $2) as ok", [ws.tenantId, leadId])).ok,
      false,
      "no marketing before the click",
    );

    const doi = (await h.until(
      () => mail.sent.find((m) => m.to === email && /bestätigen|confirm/i.test(m.subject)) ?? null,
      20_000,
    ))!;
    assert.equal(mail.sent.filter((m) => m.to === email).length, 1, "exactly one mail");
    if (MAILPIT) {
      const found = await h.until(async () => {
        const r = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`).then((x) =>
          x.json(),
        );
        return r.messages?.[0] ?? null;
      }, 10_000);
      assert.ok(found, "the DOI mail is in Mailpit");
    }
    const { confirm } = doiLinks(doi.text);
    const res = await formPost(h, confirm!, { lang: "de" }, "198.51.100.40");
    assert.equal(res.status, 200);
    const after = await one(
      "select doi_status, doi_ip from consent_record where lead_id = $1 and purpose = 'marketing_email'",
      [leadId],
    );
    assert.deepEqual([after.doi_status, after.doi_ip], ["confirmed", "198.51.100.40"]);
    assert.equal(
      (await one("select lead_marketing_permission($1, $2) as ok", [ws.tenantId, leadId])).ok,
      true,
      "permission after the click",
    );
  });
  // @relation(US-230, US-117, US-235, scope=range_end)

  // @relation(US-210a, US-216, scope=range_start)
  test("a colleague appends a note on the team view; it reaches the capturer's phone and the team route", async () => {
    await sync(phoneB);
    const team = await phoneB.db.getAll<{ id: string; person_name: string; company: string; owner_label: string }>(
      "select id, person_name, company, owner_label from team_conversations",
      [],
    );
    const row = team.find((x) => x.id === leadId);
    assert.ok(row, "Mia sees Jonas's conversation in the team view");
    assert.equal(row!.company, label.company);
    assert.ok(row!.owner_label.startsWith("jonas-"));
    const notes = new NoteRepo(phoneB.device, { authorLabel: "Mia" });
    await notes.add(leadId, "Mia: asked for the price list of the stretch wrapper");
    await sync(phoneB, phoneA);
    const onA = await phoneA.db.getAll<{ body: string; author_user_id: string }>(
      "select body, author_user_id from note_entries where lead_id = ?",
      [leadId],
    );
    assert.deepEqual(
      onA.map((n) => n.body),
      ["Mia: asked for the price list of the stretch wrapper"],
    );
    assert.equal(`user:${onA[0]!.author_user_id}`, mia.ref, "the author comes from Mia's login");
    const view = await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: jonas.token });
    assert.equal(view.status, 200, view.text);
    assert.ok(
      view.json.notes.some(
        (n: { lead_id?: string; leadId?: string; body: string }) =>
          (n.lead_id ?? n.leadId) === leadId && /price list/.test(n.body),
      ),
    );
  });
  // @relation(US-210a, US-216, scope=range_end)

  // @relation(REQ-F-102, scope=range_start)
  test("the Art. 15 export holds the person, the conversation, the note, the consent with its DOI evidence and the DOI mail", async () => {
    const exp = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: {
        kind: "access",
        leadIds: [leadId],
        subject: { email },
        verification: { method: "email_reply", reference: "reply from the subject's address" },
      },
    });
    assert.equal(exp.status, 200, exp.text);
    const j = exp.json;
    assert.equal(j.leads.length, 1);
    assert.deepEqual(
      [j.leads[0].rating, j.leads[0].personId],
      ["A", j.persons[0].id],
      "the gut rating and the person link are part of the export",
    );
    assert.ok(j.persons.some((p: { conversations: string[] }) => p.conversations.includes(leadId)));
    assert.ok(j.noteEntries.some((n: { body: string }) => /price list/.test(n.body)));
    const c = j.consentRecords.find((x: { purpose: string }) => x.purpose === "marketing_email");
    assert.deepEqual(
      [c.method, c.text_version_id, c.doi_status, c.doi_ip],
      ["spoken", textDe, "confirmed", "198.51.100.40"],
    );
    assert.ok(j.consentHistory.some((x: { change: string }) => x.change === "doi_confirmed"));
    assert.ok(
      j.followUps.some((f: { kind: string }) => f.kind === "doi"),
      "the DOI mail is listed",
    );
    assert.ok(exp.text.includes(label.lastName) && exp.text.includes(email));
  });
  // @relation(REQ-F-102, scope=range_end)

  // @relation(US-401, REQ-F-102, scope=range_start)
  test("erasure removes the visitor from the main DB, the sync DB, both phones and the card files on the phone", async () => {
    const before = await one("select person_id from lead where id = $1", [leadId]);
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: {
        kind: "erasure",
        leadIds: [leadId],
        confirm: "LÖSCHEN",
        subject: { email },
        verification: { method: "email_reply", reference: "reply from the subject's address" },
      },
    });
    assert.equal(r.status, 200, r.text);
    // main database
    // $1 = the conversation, $2 = its person (both typed here, whichever the query uses)
    const n = async (sql: string) =>
      Number(
        (
          await asTenant((c) =>
            c.query(`select (select n from (${sql}) q) as n, $1::uuid as l, $2::uuid as p`, [leadId, before.person_id]),
          )
        ).rows[0].n,
      );
    // the presence checks are not vacuous: the same query finds the lead's tombstone
    assert.equal(await n("select count(*) as n from lead where id = $1 or id = $2"), 1);
    assert.equal(
      await n("select count(*) as n from person where id = $2"),
      0,
      "the person is gone (no other conversation)",
    );
    assert.equal(await n("select count(*) as n from person_key where person_id = $2"), 0, "its dedupe keys too");
    assert.equal(await n("select count(*) as n from note_entry where lead_id = $1"), 0, "the note log");
    assert.equal(await n("select count(*) as n from consent_record where lead_id = $1"), 0, "consent + DOI evidence");
    assert.equal(await n("select count(*) as n from consent_history where lead_id = $1"), 0);
    assert.equal(await n("select count(*) as n from email_message where lead_id = $1"), 0, "the DOI mail copy");
    assert.equal(await n("select count(*) as n from mail_ref where lead_id = $1"), 0, "mail_ref");
    assert.equal(await n("select count(*) as n from crm_consent_update where lead_id = $1"), 0);
    const tomb = (
      await asTenant((c) =>
        c.query("select contact, notes, card_image, rating, erased_at from lead where id = $1", [leadId]),
      )
    ).rows[0];
    assert.ok(
      tomb.erased_at && Object.keys(tomb.contact).length === 0 && tomb.card_image === null && tomb.notes === null,
      "a tombstone without values",
    );
    assert.equal(
      (
        await asTenant((c) =>
          c.query("select count(*)::int as n from suppression where tenant_id = $1 and reason = 'erased'", [
            ws.tenantId,
          ]),
        )
      ).rows[0].n,
      1,
      "suppression keeps only the keyed hash",
    );
    for (const t of ["lead_v", "team_conversation_v"])
      assert.equal(await n(`select count(*) as n from sync.${t} where id = $1`), 0, `sync.${t} in <db>`);
    assert.equal(await n("select count(*) as n from sync.note_entry_v where lead_id = $1"), 0);
    // sync database (what PowerSync replicates)
    await src.caughtUp();
    for (const [t, col] of [
      ["lead_v", "id"],
      ["team_conversation_v", "id"],
      ["note_entry_v", "lead_id"],
    ]) {
      assert.equal(
        Number((await src.query(`select count(*) as n from sync.${t} where ${col} = $1`, [leadId])).rows[0].n),
        0,
        `sync.${t} in <db>_sync`,
      );
    }
    // no value of the visitor in any text column of the main database
    const hits = (
      await h.owner.query(
        `select table_schema || '.' || table_name as t from information_schema.columns where table_schema in ('public', 'sync') and data_type in ('text', 'jsonb', 'ARRAY')`,
      )
    ).rows.map((x) => x.t as string);
    const needles = [`%${email}%`, "%price list of the stretch%", `%${label.lastName}%`];
    let scanned = 0;
    for (const t of [...new Set(hits)]) {
      if (t === "public.schema_migrations") continue;
      const where = t.startsWith("sync.") ? "x.tenant_id = $4 and" : "";
      const found = (
        await asTenant((c) =>
          c.query(
            `select count(*)::int as n from ${t} x where ${where} (x::text ilike $1 or x::text ilike $2 or x::text ilike $3)`,
            [...needles, ...(where ? [ws.tenantId] : [])],
          ),
        )
      ).rows[0].n;
      assert.equal(found, 0, `${t} still holds the visitor's values`);
      scanned++;
    }
    assert.ok(scanned > 40, `scanned ${scanned} tables`);
    // both phones: the conversation, the team row and the note leave with the next download
    await sync(phoneA, phoneB);
    assert.equal(await phoneA.repo.get(leadId), null, "the lead left Jonas's phone");
    assert.equal(
      (await phoneB.db.getAll("select id from team_conversations where id = ?", [leadId])).length,
      0,
      "and Mia's team view",
    );
    for (const p of [phoneA, phoneB])
      assert.equal(
        (await p.db.getAll("select id from note_entries where lead_id = ?", [leadId])).length,
        0,
        "the note",
      );
    // the encrypted card file (thumbnail) on the phone goes with the capture bookkeeping
    assert.equal(cards.files().length, 1, "the thumbnail is still there before the sweep");
    await flow.sweep();
    assert.deepEqual(cards.files(), [], "no card file left on the phone");
    assert.equal(await flow.meta(leadId), null, "no capture bookkeeping left");
  });
  // @relation(US-401, REQ-F-102, scope=range_end)
});
