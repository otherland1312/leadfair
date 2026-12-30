// Sync contract 1.2 (migration 0790): per-purpose
// consent evidence, the spoken question, the refusal and "shown, no answer" history, the
// `marketing_question` text purpose and `privacy_url` on the synced capture_notice rows.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Consent } from "@leadfair/domain";
import { CONSENT_TEXTS_TABLE, SYNC_CONTRACT_VERSION } from "@leadfair/sync-core";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice, deviceFor } from "../helpers/sync.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const at = (s: number) => new Date(Date.UTC(2026, 10, 29, 10, 0, s)).toISOString();

async function publish(ws: Ws, purpose: string, language: "de" | "en", version: string, body: string) {
  const r = await h.call("POST", "/api/consent-notices", {
    token: ws.ownerToken,
    body: { purpose, language, version, body },
  });
  assert.equal(r.status, 201, r.text);
  return r.json.id as string;
}
const records = async (ws: Ws, leadId: string) =>
  Object.fromEntries(
    (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select purpose, notice_version, notice_id, language, method, given_at, withdrawn_at, recorded_by, question_version, question_id, question_builtin from consent_record where tenant_id = $1 and lead_id = $2",
          [ws.tenantId, leadId],
        ),
      )
    ).rows.map((r) => [r.purpose, r]),
  );
const history = async (ws: Ws, leadId: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select purpose, change, method, notice_version, language, recorded_by, device_time from consent_history where tenant_id = $1 and lead_id = $2 order by id",
        [ws.tenantId, leadId],
      ),
    )
  ).rows;

/** one device upload of a consent payload for a new (or existing) conversation */
async function upload(ws: Ws, d: TestDevice, consent: Record<string, unknown>, leadId?: string) {
  const m = leadId
    ? d.edit(leadId, { consent })
    : d.create(ws.eventId, {
        contact: { lastName: "Becker", firstName: "Anna", email: "anna.becker@visitor.example" },
      });
  if (!leadId) m.patches.push({ path: "consent", value: consent, hlc: d.hlc.now(), base: null });
  const r = await d.send(h, ws.ownerToken, [m]);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.rejected ?? [], [], r.text);
  return m.id;
}

const ev = (
  given: boolean | null,
  version: string,
  language: "de" | "en",
  t: string,
  textVersionId?: string,
  question?: Record<string, unknown>,
) => ({
  given,
  method: given === null ? "visitor_screen" : "spoken",
  version,
  language,
  at: t,
  ...(textVersionId ? { textVersionId } : {}),
  ...(question ? { question } : {}),
});

describe("sync contract 1.2", () => {
  test("the contract is 1.2 and the domain schema keeps the per-purpose evidence", () => {
    assert.match(SYNC_CONTRACT_VERSION, /^1\.[2-9] /);
    const c = Consent.parse({
      marketingEmail: true,
      capturedAt: at(0),
      noticeVersion: "v2",
      purposes: { marketing_email: ev(true, "v2", "de", at(0)) },
    });
    assert.equal(c.purposes?.marketing_email?.given, true);
    assert.equal(
      Consent.safeParse({
        marketingEmail: true,
        capturedAt: at(0),
        noticeVersion: "v2",
        purposes: { marketing_email: { ...ev(true, "v2", "de", at(0)), method: "checkbox" } },
      }).success,
      false,
    );
    assert.ok(CONSENT_TEXTS_TABLE.columns.some((x) => x.name === "privacy_url"));
  });

  // @relation(US-231-AC3, scope=range_start)
  test("each purpose is recorded with its own text version, language and time", async () => {
    const ws = await h.workspace("V12purpose");
    const mDe = await publish(ws, "marketing_email", "de", "m2", "Ja, Sie dürfen mir Angebote per E-Mail senden.");
    const pEn = await publish(ws, "partner_sharing", "en", "p7", "Yes, Partner Ltd may receive my details.");
    const d = new TestDevice(deviceFor(ws.ownerToken));
    const consent = {
      marketingEmail: true,
      capturedAt: at(0),
      noticeVersion: "m2",
      language: "de",
      method: "spoken",
      textVersionId: mDe,
      partnerShare: true,
      purposes: {
        marketing_email: ev(true, "m2", "de", at(0), mDe),
        partner_sharing: { ...ev(true, "p7", "en", at(5), pEn), method: "visitor_screen" },
      },
    };
    const id = await upload(ws, d, consent);
    const r = await records(ws, id);
    assert.deepEqual(
      [
        r.marketing_email.notice_id,
        r.marketing_email.language,
        r.marketing_email.notice_version,
        r.marketing_email.method,
      ],
      [mDe, "de", "m2", "spoken"],
    );
    assert.deepEqual(
      [
        r.partner_sharing.notice_id,
        r.partner_sharing.language,
        r.partner_sharing.notice_version,
        r.partner_sharing.method,
      ],
      [pEn, "en", "p7", "visitor_screen"],
    );
    assert.equal(new Date(r.partner_sharing.given_at).toISOString(), at(5), "the partner tick keeps its own time");
  });
  // @relation(US-231-AC3, scope=range_end)

  test("a spoken answer stores the question read aloud (published or built-in)", async () => {
    const ws = await h.workspace("V12question");
    const q = await publish(ws, "marketing_question", "en", "q2", "May we e-mail you our offer?");
    const d = new TestDevice(deviceFor(ws.ownerToken));
    const a = await upload(ws, d, {
      marketingEmail: true,
      capturedAt: at(0),
      noticeVersion: "default-v1",
      language: "en",
      method: "spoken",
      purposes: {
        marketing_email: ev(true, "default-v1", "en", at(0), undefined, {
          version: "q2",
          language: "en",
          textVersionId: q,
          builtin: false,
        }),
      },
    });
    const b = await upload(ws, d, {
      marketingEmail: true,
      capturedAt: at(0),
      noticeVersion: "default-v1",
      language: "de",
      method: "spoken",
      purposes: {
        marketing_email: ev(true, "default-v1", "de", at(0), undefined, {
          version: "builtin-q1",
          language: "de",
          builtin: true,
        }),
      },
    });
    const ra = (await records(ws, a)).marketing_email;
    const rb = (await records(ws, b)).marketing_email;
    assert.deepEqual([ra.question_version, ra.question_id, ra.question_builtin], ["q2", q, false]);
    assert.deepEqual([rb.question_version, rb.question_id, rb.question_builtin], ["builtin-q1", null, true]);
    // the console lists the spoken question as its own text (default = the phone's built-in wording)
    const list = (await h.call("GET", "/api/consent-notices", { token: ws.ownerToken })).json.current;
    assert.equal(list.find((n: any) => n.purpose === "marketing_question" && n.language === "en").version, "q2");
    assert.match(
      list.find((n: any) => n.purpose === "marketing_question" && n.language === "de").body,
      /^Dürfen wir Ihnen/,
    );
  });

  // @relation(US-232-AC1, scope=range_start)
  test("a spoken No is evidence: refusal with method, version, language, recorder and time; the console reads 'No'", async () => {
    const ws = await h.workspace("V12refuse");
    const d = new TestDevice(deviceFor(ws.ownerToken));
    const id = await upload(ws, d, {
      marketingEmail: false,
      capturedAt: at(0),
      noticeVersion: "default-v1",
      language: "de",
      method: "spoken",
      purposes: {
        marketing_email: ev(false, "default-v1", "de", at(0), undefined, {
          version: "builtin-q1",
          language: "de",
          builtin: true,
        }),
      },
    });
    assert.equal((await records(ws, id)).marketing_email, undefined, "a refusal is no consent record");
    const hs = (await history(ws, id)).filter((x) => x.purpose === "marketing_email");
    assert.equal(hs.length, 1);
    assert.deepEqual(
      [hs[0].change, hs[0].method, hs[0].notice_version, hs[0].language, new Date(hs[0].device_time).toISOString()],
      ["refused", "spoken", "default-v1", "de", at(0)],
    );
    assert.ok(hs[0].recorded_by, "the recorder is the authenticated uploader");
    const detail = (await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).json;
    assert.equal(detail.emailConsent, "no");
    // the same upload again (a replay, or another field of the payload) writes no second refusal
    await upload(
      ws,
      d,
      {
        marketingEmail: false,
        capturedAt: at(0),
        noticeVersion: "default-v1",
        language: "de",
        method: "spoken",
        signature: "M0 0 L1 1",
        purposes: { marketing_email: ev(false, "default-v1", "de", at(0)) },
      },
      id,
    );
    assert.equal((await history(ws, id)).filter((x) => x.change === "refused").length, 1);
  });
  // @relation(US-232-AC1, scope=range_end)

  test("given: null = shown without an answer (history only, no record, no withdrawal)", async () => {
    const ws = await h.workspace("V12noanswer");
    const d = new TestDevice(deviceFor(ws.ownerToken));
    const id = await upload(ws, d, {
      marketingEmail: false,
      capturedAt: at(0),
      noticeVersion: "default-v1",
      language: "en",
      method: "visitor_screen",
      purposes: { marketing_email: ev(null, "default-v1", "en", at(0)) },
    });
    assert.equal((await records(ws, id)).marketing_email, undefined);
    assert.deepEqual(
      (await history(ws, id)).map((x) => x.change),
      ["shown_no_answer"],
    );
    assert.equal((await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).json.emailConsent, "no_answer");
  });

  test("a later signature or partner tick never re-asserts a withdrawn marketing yes", async () => {
    const ws = await h.workspace("V12m7");
    const d = new TestDevice(deviceFor(ws.ownerToken));
    const mk = ev(true, "default-v1", "en", at(0));
    const id = await upload(ws, d, {
      marketingEmail: true,
      capturedAt: at(0),
      noticeVersion: "default-v1",
      language: "en",
      method: "spoken",
      purposes: { marketing_email: mk },
    });
    // the visitor unsubscribes later (server side): the record is withdrawn
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update consent_record set withdrawn_at = now() where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
        [ws.tenantId, id],
      ),
    );
    assert.ok((await records(ws, id)).marketing_email.withdrawn_at);
    // the phone then adds a signature and a partner tick; its marketing entry is the old, unchanged one
    await upload(
      ws,
      d,
      {
        marketingEmail: true,
        capturedAt: at(0),
        noticeVersion: "default-v1",
        language: "en",
        method: "spoken",
        signature: "M0 0 L2 2",
        partnerShare: true,
        purposes: {
          marketing_email: mk,
          partner_sharing: { ...ev(true, "default-v1", "en", at(9)), method: "visitor_screen" },
        },
      },
      id,
    );
    const r = await records(ws, id);
    assert.ok(r.marketing_email.withdrawn_at, "the withdrawal stands");
    // a signature added to a standing answer is still recorded (the entry itself is unchanged)
    const sid = await upload(ws, d, {
      marketingEmail: true,
      capturedAt: at(0),
      noticeVersion: "default-v1",
      language: "en",
      method: "visitor_screen",
      purposes: { marketing_email: { ...mk, method: "visitor_screen" } },
    });
    await upload(
      ws,
      d,
      {
        marketingEmail: true,
        capturedAt: at(0),
        noticeVersion: "default-v1",
        language: "en",
        method: "visitor_screen",
        signature: "M0 0 L3 3",
        purposes: { marketing_email: { ...mk, method: "visitor_screen" } },
      },
      sid,
    );
    assert.equal(
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query(
            "select has_signature from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
            [ws.tenantId, sid],
          ),
        )
      ).rows[0].has_signature,
      true,
    );
    assert.equal(r.partner_sharing.withdrawn_at, null);
    // an older app's payload (no purposes) keeps the 1.1 behaviour
    const old = await upload(ws, d, {
      marketingEmail: true,
      capturedAt: at(0),
      noticeVersion: "default-v1",
      language: "en",
    });
    assert.equal((await records(ws, old)).marketing_email.method, "checkbox");
  });

  test("the synced capture_notice rows carry the workspace's privacy page, kept current", async () => {
    const ws = await h.workspace("V12privacy");
    const n = await publish(ws, "capture_notice", "de", "n2", "Wir speichern Ihre Kontaktdaten …");
    const m = await publish(ws, "marketing_email", "de", "m3", "Ja, bitte.");
    const row = async (id: string) =>
      (
        await h.owner.query("select privacy_url from sync.consent_text_v where tenant_id = $1 and id = $2", [
          ws.tenantId,
          id,
        ])
      ).rows[0]?.privacy_url;
    assert.equal(await row(n), null);
    const put = (url: string) =>
      h.call("PUT", "/api/mail/policy", {
        token: ws.ownerToken,
        body: {
          doiTiming: "on_sync",
          doiReminderDays: 3,
          doiExpiryDays: 14,
          noticeMail: false,
          privacyUrl: url,
          contactEmail: "dpo@v12.example",
        },
      });
    assert.equal((await put("https://v12.example/privacy")).status, 200);
    assert.equal(await row(n), "https://v12.example/privacy");
    assert.equal(await row(m), null, "only the notice rows carry it");
    assert.equal((await put("https://v12.example/datenschutz")).status, 200);
    assert.equal(await row(n), "https://v12.example/datenschutz");
    const later = await publish(ws, "capture_notice", "en", "n3", "We store your contact details …");
    assert.equal(await row(later), "https://v12.example/datenschutz", "a newly published notice gets it at once");
  });

  // @relation(US-116-AC1, scope=range_start)
  test("the synced event carries the badge-source camera default, kept current", async () => {
    const ws = await h.workspace("V12camera");
    const cam = async () =>
      (
        await h.owner.query("select camera_default from sync.event_v where tenant_id = $1 and id = $2", [
          ws.tenantId,
          ws.eventId,
        ])
      ).rows[0]?.camera_default ?? null;
    assert.equal(await cam(), null, "not decided yet");
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/badge-setup`, {
          token: ws.ownerToken,
          body: { kind: "id_only" },
        })
      ).status,
      200,
    );
    assert.equal(await cam(), "card", "ID-only badges: the phones open in card mode");
    assert.equal(
      (await h.call("PUT", `/api/events/${ws.eventId}/badge-setup`, { token: ws.ownerToken, body: { kind: "vcard" } }))
        .status,
      200,
    );
    assert.equal(await cam(), "badge");
  });
  // @relation(US-116-AC1, scope=range_end)
});
