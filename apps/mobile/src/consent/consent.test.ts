// @relation(REQ-F-100, REQ-F-101, US-117, US-230, US-231, US-233, US-223, scope=file)
// Consent logic (platform-free parts of the staff step and the visitor screen): which published text
// is shown, what a tap stores, what the device uploads, the notice QR. The screens themselves are covered
// by the Maestro flows in e2e/consent (e2e-device); the server record by tests/mail/consent-method.int.test.ts (int).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Consent } from "@leadfair/domain";
import { consentOf, crudToMutation, LeadRepo, openDevice, type Mutation } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../../../packages/capture-core/src/testing/sqlite.ts";
import { DEFAULT_NOTICES, DEFAULT_NOTICE_VERSION } from "../../../api/src/privacy/notices.ts";
import {
  BUILTIN_QUESTIONS,
  BUILTIN_QUESTION_VERSION,
  DEFAULT_TEXTS,
  DEFAULT_TEXT_VERSION,
  offersPartnerSharing,
  pinned,
  privacyLink,
  shownQuestion,
  shownText,
  visitorLangOf,
  type ConsentTextRow,
} from "./texts.ts";
import {
  answerMethod,
  answerOf,
  marketingPatch,
  partnerPatch,
  perPurposeOnServer,
  setVisitorLanguage,
  shownNoAnswerPatch,
  shownWithoutAnswer,
  signaturePatch,
  staffTap,
  visitorTicked,
  type ConsentRecord,
} from "./record.ts";
import { encodeQr, qrUrl, QR_MAX_BYTES, urlHost } from "./qr.ts";
import { appendPoint, SIGNATURE_MAX } from "./signature.ts";

const ROOT = join(import.meta.dirname, "../../../..");
const NOW = Date.parse("2026-11-28T10:00:00Z");
const V1_DE = "0193a6c0-0000-7000-8000-00000000d101";
const V2_DE = "0193a6c0-0000-7000-8000-00000000d102";
const V2_EN = "0193a6c0-0000-7000-8000-00000000e102";
const V3_DE = "0193a6c0-0000-7000-8000-00000000d103";
const Q_DE = "0193a6c0-0000-7000-8000-00000000f1de";
const row = (
  id: string,
  purpose: string,
  language: string,
  version: string,
  body: string,
  valid_from: string,
  extra: Partial<ConsentTextRow> = {},
): ConsentTextRow => ({ id, tenant_id: "t", purpose, language, version, body, valid_from, ...extra });
const TEXTS: ConsentTextRow[] = [
  row(V1_DE, "marketing_email", "de", "v1", "Alt: E-Mails ok.", "2026-10-01T00:00:00Z"),
  row(
    V2_DE,
    "marketing_email",
    "de",
    "v2",
    "Ja, Kessler darf mir Angebote und gelegentlich News per E-Mail schicken. Widerruf jederzeit.",
    "2026-11-01T00:00:00Z",
  ),
  row(
    V2_EN,
    "marketing_email",
    "en",
    "v2",
    "Yes, Kessler may e-mail me the offer and occasional news. I can withdraw at any time.",
    "2026-11-01T00:00:00Z",
  ),
  // published, but valid only from next year: not shown yet
  row(V3_DE, "marketing_email", "de", "v3", "Zukunft.", "2027-01-01T00:00:00Z"),
  row(
    "0193a6c0-0000-7000-8000-00000000c1de",
    "capture_notice",
    "de",
    "n2",
    "Aufsicht: https://www.lfd.niedersachsen.de. Wir speichern Ihre Kontaktdaten. Datenschutzhinweise: https://kessler.example/datenschutz.",
    "2026-11-01T00:00:00Z",
  ),
];
const at = new Date(NOW);
const de = shownText(TEXTS, "marketing_email", "de", NOW);
const en = shownText(TEXTS, "marketing_email", "en", NOW);
const qDe = shownQuestion(TEXTS, "de", NOW);
const parse = (x: unknown) => JSON.parse(JSON.stringify(x)) as ConsentRecord;
const merge = (...ps: object[]) => parse(Object.assign({ marketingEmail: false }, ...ps));

// @relation(US-117, scope=range_start)
describe("the phone shows the published text", () => {
  // @relation(US-117-AC1, scope=range_start)
  test("given published v2 (DE, EN), the staff prompt and the visitor screen get v2 word for word, with its id", () => {
    assert.deepEqual(de, {
      purpose: "marketing_email",
      language: "de",
      version: "v2",
      body: TEXTS[1]!.body,
      textVersionId: V2_DE,
      published: true,
    });
    assert.deepEqual(en, {
      purpose: "marketing_email",
      language: "en",
      version: "v2",
      body: TEXTS[2]!.body,
      textVersionId: V2_EN,
      published: true,
    });
    assert.equal(shownText(TEXTS, "marketing_email", "de", Date.parse("2027-01-02T00:00:00Z")).version, "v3");
  });
  // @relation(US-117-AC1, scope=range_end)

  // @relation(US-117, scope=range_start)
  test("without a published text the built-in draft is shown, marked as draft, identical to the server's draft", () => {
    const n = shownText(TEXTS, "capture_notice", "en", NOW);
    assert.equal(n.published, false);
    assert.equal(n.textVersionId, undefined);
    assert.equal(n.version, DEFAULT_TEXT_VERSION);
    assert.equal(DEFAULT_TEXT_VERSION, DEFAULT_NOTICE_VERSION);
    const { marketing_question, ...serverTexts } = DEFAULT_NOTICES;
    assert.deepEqual(DEFAULT_TEXTS, serverTexts, "phone and DOI mail cite the same draft wording");
    assert.deepEqual(
      marketing_question,
      BUILTIN_QUESTIONS,
      "contract 1.2: the server's default question is the phone's built-in one",
    );
  });
  // @relation(US-117, scope=range_end)

  test("visitor language tags map onto the text languages; others fall back to the staff language", () => {
    assert.equal(visitorLangOf("de-AT", "en"), "de");
    assert.equal(visitorLangOf("EN", "de"), "en");
    assert.equal(visitorLangOf("pt-BR", "de"), "de");
    assert.equal(visitorLangOf(null, "en"), "en");
  });

  // @relation(US-230-AC1, scope=range_start)
  test("staff read a short question: the published one when synced, else the built-in question per language", () => {
    assert.equal(qDe.published, false);
    assert.equal(qDe.version, BUILTIN_QUESTION_VERSION);
    assert.match(qDe.body, /^Dürfen wir Ihnen .*\?/);
    assert.ok(qDe.body.split(/\s+/).length <= 16, "said in <= 5 s");
    assert.match(shownQuestion(TEXTS, "en", NOW).body, /^May we e-mail you .*\?/);
    const pub = shownQuestion(
      [...TEXTS, row(Q_DE, "marketing_question", "de", "q2", "Dürfen wir Ihnen News mailen?", "2026-11-01T00:00:00Z")],
      "de",
      NOW,
    );
    assert.deepEqual(
      [pub.published, pub.version, pub.textVersionId, pub.body],
      [true, "q2", Q_DE, "Dürfen wir Ihnen News mailen?"],
    );
  });
  // @relation(US-230-AC1, scope=range_end)

  // @relation(US-231, scope=range_start)
  test("partner sharing only in a language with a published partner text, and only once the contract stores per-purpose evidence", () => {
    const withDe = [
      ...TEXTS,
      row(
        "0193a6c0-0000-7000-8000-00000000aa01",
        "partner_sharing",
        "de",
        "p1",
        "Partner Müller GmbH darf …",
        "2026-11-01T00:00:00Z",
      ),
    ];
    assert.equal(offersPartnerSharing(withDe, "de", true, NOW), true);
    assert.equal(offersPartnerSharing(withDe, "en", true, NOW), false, "never the draft that names no partner");
    assert.equal(offersPartnerSharing(withDe, "de", false, NOW), false, "not before the contract amendment");
    assert.equal(perPurposeOnServer(), true, "contract 1.2 stores per-purpose consent");
    assert.equal(perPurposeOnServer({ shape: { purposes: {} } }), true);
  });
  // @relation(US-231, scope=range_end)

  test("the staff quote does not change while being read aloud; an update is offered, a draft is replaced at once", () => {
    const v3 = shownText(TEXTS, "marketing_email", "de", Date.parse("2027-01-02T00:00:00Z"));
    assert.deepEqual(pinned(de, v3), { shown: de, updated: true });
    assert.deepEqual(pinned(de, de), { shown: de, updated: false });
    const draft = shownText([], "marketing_email", "de", NOW);
    assert.deepEqual(pinned(draft, de), { shown: de, updated: false });
    assert.deepEqual(pinned(undefined, de), { shown: de, updated: false });
  });
});
// @relation(US-117, scope=range_end)

// @relation(US-230, US-231, scope=range_start)
describe("what a tap stores", () => {
  // @relation(US-230-AC2, scope=range_start)
  test("a spoken yes stores answer, wording version + id, language, time, method spoken and the question read; no recorder", () => {
    const p = marketingPatch(true, "spoken", de, at, null, qDe);
    assert.equal(p.marketingEmail, true);
    assert.equal(p.method, "spoken");
    assert.equal(p.noticeVersion, "v2");
    assert.equal(p.language, "de");
    assert.equal(p.textVersionId, V2_DE);
    assert.deepEqual(p.purposes?.marketing_email, {
      given: true,
      method: "spoken",
      version: "v2",
      language: "de",
      textVersionId: V2_DE,
      at: "2026-11-28T10:00:00.000Z",
      question: { version: BUILTIN_QUESTION_VERSION, language: "de", builtin: true },
    });
    assert.ok(!("recordedBy" in p) && !("capturedBy" in p), "the server takes the authenticated uploader");
    assert.equal(answerOf(parse(p)), "yes");
    assert.equal(answerOf(parse(marketingPatch(false, "spoken", de, at, null, qDe))), "no");
    assert.equal(answerOf(null), null);
  });
  // @relation(US-230-AC2, scope=range_end)

  test("contract 1.2 servers keep the per-purpose evidence of the upload payload (legacy fields valid)", () => {
    const p = merge(marketingPatch(true, "spoken", de, at, null, qDe));
    const r = Consent.safeParse(p);
    assert.ok(r.success);
    assert.deepEqual(r.data.purposes?.marketing_email, p.purposes?.marketing_email);
    assert.equal(r.data.textVersionId, V2_DE);
  });

  // @relation(US-117-AC2, scope=range_start)
  test("the stored language and version are those of the text shown at the tick, never a stale language", () => {
    assert.equal(marketingPatch(true, "visitor_screen", de, at).language, "de");
    const draft = shownText([], "marketing_email", "en", NOW);
    const m = merge(marketingPatch(true, "spoken", de, at), marketingPatch(true, "spoken", draft, at));
    assert.equal(m.textVersionId, undefined);
    assert.equal(m.noticeVersion, DEFAULT_TEXT_VERSION);
    assert.equal(m.language, "en");
  });
  // @relation(US-117-AC2, scope=range_end)

  test("partner evidence is its own entry: partner text, language, time and method visitor_screen; a later marketing tick or withdrawal does not rewrite it", () => {
    const partnerEn = { ...en, purpose: "partner_sharing" as const, version: "p7", textVersionId: undefined };
    const t1 = new Date(NOW + 60_000);
    const t2 = new Date(NOW + 120_000);
    const a = merge(partnerPatch(true, null, partnerEn, at));
    assert.equal(a.method, "visitor_screen", "no stray method");
    const b = merge(a, marketingPatch(true, "visitor_screen", de, t1, a));
    const cW = merge(b, marketingPatch(false, "visitor_screen", de, t2, b));
    for (const r of [b, cW])
      assert.deepEqual(r.purposes?.partner_sharing, {
        given: true,
        method: "visitor_screen",
        version: "p7",
        language: "en",
        at: at.toISOString(),
      });
    assert.equal(cW.purposes?.marketing_email?.given, false);
    // spoken No, then a partner tick: the partner entry says visitor_screen, the marketing answer stays spoken no
    const s = merge(marketingPatch(false, "spoken", de, at, null, qDe));
    const s2 = merge(s, partnerPatch(true, s, partnerEn, t1));
    assert.equal(s2.purposes?.partner_sharing?.method, "visitor_screen");
    assert.deepEqual([answerOf(s2), answerMethod(s2)], ["no", "spoken"]);
  });

  // @relation(US-231-AC3, scope=range_start)
  test("a later partner tick or signature keeps the legacy language, version and time of a standing marketing yes", () => {
    const cur = merge(marketingPatch(true, "visitor_screen", de, at));
    const later = new Date(NOW + 60_000);
    const partnerEn = { ...en, purpose: "partner_sharing" as const, version: "p1" };
    const m = merge(cur, partnerPatch(true, cur, partnerEn, later), signaturePatch("M1 1 L2 2", cur, en, later));
    assert.deepEqual([m.language, m.noticeVersion, m.textVersionId, m.capturedAt], ["de", "v2", V2_DE, cur.capturedAt]);
    assert.equal(m.purposes?.marketing_email?.at, at.toISOString());
  });
  // @relation(US-231-AC3, scope=range_end)

  // @relation(US-230-AC4, scope=range_start)
  test("a signature is optional extra evidence: drawing or clearing it never changes the answer", () => {
    const cur = merge(marketingPatch(true, "spoken", de, at, null, qDe));
    assert.equal(answerOf(merge(cur, signaturePatch("", cur, de, at))), "yes");
    assert.equal(answerOf(merge(signaturePatch("M0 0", null, de, at))), null);
  });
  // @relation(US-230-AC4, scope=range_end)

  // @relation(US-231-AC1, scope=range_start)
  test("after a spoken yes the visitor box is not ticked; only the visitor's own tick ticks it", () => {
    const spoken = merge(marketingPatch(true, "spoken", de, at, null, qDe));
    assert.equal(visitorTicked(spoken, "marketingEmail"), false);
    const own = merge(spoken, marketingPatch(true, "visitor_screen", de, at, spoken));
    assert.equal(visitorTicked(own, "marketingEmail"), true);
    assert.equal(answerMethod(own), "visitor_screen", "the visitor's tick confirms the spoken yes");
    // legacy row (contract 1.1 echo, no purposes)
    assert.equal(
      visitorTicked(
        parse({ marketingEmail: true, method: "spoken", capturedAt: "x", noticeVersion: "v2" }),
        "marketingEmail",
      ),
      false,
    );
    assert.equal(
      visitorTicked(
        parse({ marketingEmail: true, method: "visitor_screen", capturedAt: "x", noticeVersion: "v2" }),
        "marketingEmail",
      ),
      true,
    );
  });
  // @relation(US-231-AC1, scope=range_end)

  test("giving back without an answer records 'shown, no answer', which is not a no and changes no standing answer", () => {
    const p = shownNoAnswerPatch(null, de, at)!;
    const r = merge(p);
    assert.equal(answerOf(r), null);
    assert.equal(shownWithoutAnswer(r), true);
    assert.equal(r.marketingEmail, false, "legacy flag stays off: no consent, no withdrawal on the server");
    assert.equal(r.method, undefined);
    assert.deepEqual(r.purposes?.marketing_email, {
      given: null,
      method: "visitor_screen",
      version: "v2",
      language: "de",
      textVersionId: V2_DE,
      at: at.toISOString(),
    });
    assert.equal(shownNoAnswerPatch(merge(marketingPatch(true, "spoken", de, at, null, qDe)), de, at), null);
  });

  test("a staff tap never rewrites a standing answer and needs a confirmation to change the visitor's own answer", () => {
    const own = merge(marketingPatch(true, "visitor_screen", de, at));
    assert.equal(staffTap(own, true, qDe), "skip");
    assert.equal(staffTap(own, false, qDe), "confirm");
    const spoken = merge(marketingPatch(true, "spoken", de, at, null, qDe));
    assert.equal(staffTap(spoken, true, qDe), "skip");
    assert.equal(staffTap(spoken, false, qDe), "write");
    assert.equal(
      staffTap(spoken, true, shownQuestion(TEXTS, "en", NOW)),
      "write",
      "asked again in English: the record follows what was said",
    );
    assert.equal(staffTap(null, true, qDe), "write");
  });
});
// @relation(US-230, US-231, scope=range_end)

// @relation(US-230-AC2, US-231-AC3, US-117-AC2, scope=range_start)
describe("device upload", () => {
  const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
  async function phone() {
    const db = new SqliteLocalDb();
    const device = await openDevice(db, {
      clock: { now: () => NOW },
      random: (n: number) => new Uint8Array(randomBytes(n)),
    });
    return { db, repo: new LeadRepo(device) };
  }
  const queued = async (db: SqliteLocalDb): Promise<Mutation[]> =>
    ((await db.getCrudBatch(100))?.crud ?? []).map(crudToMutation).filter((m): m is Mutation => m !== null);

  // @relation(US-230-AC2, US-231-AC3, scope=range_start)
  test("a spoken DE yes (with per-purpose evidence) and the visitor language reach the upload queue", async () => {
    const p = await phone();
    const id = await p.repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "jonas",
      contact: { lastName: "Muster", email: "m@kessler.example" },
    });
    await p.repo.patchConsent(id, marketingPatch(true, "spoken", de, at, null, qDe));
    await setVisitorLanguage(p.repo, id, "de");
    const lead = (await p.repo.get(id))!;
    assert.equal(lead.visitor_language, "de");
    const c = consentOf(lead) as ConsentRecord;
    assert.deepEqual(
      [c.marketingEmail, c.method, c.language, c.textVersionId, c.purposes?.marketing_email?.question?.version],
      [true, "spoken", "de", V2_DE, BUILTIN_QUESTION_VERSION],
    );
    const muts = JSON.stringify(await queued(p.db));
    assert.match(muts, new RegExp(V2_DE));
    assert.match(muts, /purposes/);
    assert.match(muts, /visitorLanguage/);
    await setVisitorLanguage(p.repo, id, "en");
    const after = (await p.repo.get(id))!;
    assert.equal(after.visitor_language, "en");
    assert.equal(consentOf(after)!.language, "de");
  });
  // @relation(US-230-AC2, US-231-AC3, scope=range_end)

  test("the visitor language goes through LeadRepo.setVisitorLanguage, which refuses a discarded lead", async () => {
    const p = await phone();
    const id = await p.repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "jonas",
      contact: { lastName: "Muster" },
    });
    await p.repo.discard(id);
    await assert.rejects(setVisitorLanguage(p.repo, id, "de"));
    let called = "";
    const fake = { setVisitorLanguage: async (_: string, l: string) => void (called = l) } as unknown as LeadRepo;
    await setVisitorLanguage(fake, id, "en");
    assert.equal(called, "en");
  });

  // @relation(US-230-AC4, scope=range_start)
  test("Complete with all required answers is not blocked by a missing signature or answer", async () => {
    const p = await phone();
    const id = await p.repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "jonas",
      contact: { lastName: "Muster" },
    });
    const q = {
      id: "q",
      title: "",
      scoreRules: [],
      questions: [{ id: "interest", label: "Interest", type: "single", options: ["A"], required: true }],
    };
    assert.equal(
      (await p.repo.complete(id, q as never)).canComplete,
      false,
      "the check is live: a missing required answer blocks",
    );
    await p.repo.setAnswer(id, "interest", "A");
    await p.repo.patchConsent(id, shownNoAnswerPatch(null, de, at)!);
    assert.equal((await p.repo.complete(id, q as never)).canComplete, true);
    const r = (await p.repo.get(id))!;
    assert.ok(r.completed_at);
    assert.equal(consentOf(r)?.signature, undefined);
  });
  // @relation(US-230-AC4, scope=range_end)
});
// @relation(US-230-AC2, US-231-AC3, US-117-AC2, scope=range_end)

// @relation(US-233-AC1, scope=range_start)
describe("notice QR", () => {
  const ref = createRequire(join(ROOT, "eval/package.json"))("qrcode") as {
    create(
      t: string,
      o: object,
    ): { version: number; maskPattern: number; modules: { size: number; get(r: number, c: number): number } };
  };

  // @relation(US-233-AC1, scope=range_start)
  test("the QR matrix equals the reference encoder for every mask and version 1-10", () => {
    const urls = [
      "https://a.de",
      "https://kessler.example/datenschutz",
      `https://example.com/${"p".repeat(90)}`,
      "x".repeat(QR_MAX_BYTES),
    ];
    const versions = new Set<number>();
    for (const u of urls) {
      for (let mask = 0; mask < 8; mask++) {
        const mine = encodeQr(u, { mask });
        const r = ref.create(u, { errorCorrectionLevel: "M", version: mine.version, maskPattern: mask });
        assert.equal(r.modules.size, mine.size);
        for (let y = 0; y < mine.size; y++)
          for (let x = 0; x < mine.size; x++)
            assert.equal(
              mine.dark(x, y),
              r.modules.get(y, x) === 1,
              `${u.slice(0, 20)} v${mine.version} m${mask} (${x},${y})`,
            );
      }
      versions.add(encodeQr(u).version);
    }
    assert.ok(versions.has(1) && versions.has(10));
    assert.throws(() => encodeQr("x".repeat(QR_MAX_BYTES + 1)));
  });
  // @relation(US-233-AC1, scope=range_end)

  // @relation(US-233-AC1, scope=range_start)
  test("the QR links only the declared privacy page: the row's privacy_url, else a link the notice labels as such", () => {
    const n = shownText(TEXTS, "capture_notice", "de", NOW);
    assert.equal(privacyLink(n), "https://kessler.example/datenschutz", "not the first link (the authority)");
    assert.equal(
      privacyLink({ ...n, body: "Siehe https://kessler.example/datenschutz" }),
      null,
      "an unlabelled link gives no QR",
    );
    assert.equal(privacyLink({ ...n, body: "Privacy notice: HTTPS://x.example/p_(de)." }), "HTTPS://x.example/p_(de)");
    assert.equal(privacyLink({ ...n, body: "(Privacy policy: https://x.example/p)" }), "https://x.example/p");
    assert.equal(privacyLink(shownText([], "capture_notice", "en", NOW)), null, "the draft names no page");
    const declared = shownText(
      [
        row(
          "0193a6c0-0000-7000-8000-00000000c2de",
          "capture_notice",
          "de",
          "n3",
          "Kein Link im Text.",
          "2026-11-01T00:00:00Z",
          { privacy_url: "https://kessler.example/ds" },
        ),
      ],
      "capture_notice",
      "de",
      NOW,
    );
    assert.equal(privacyLink(declared), "https://kessler.example/ds");
  });
  // @relation(US-233-AC1, scope=range_end)

  test("non-ASCII URLs are percent-encoded for any scanner; the host is shown under the QR", () => {
    assert.equal(qrUrl("https://müller.example/datenschutz-ü"), "https://m%C3%BCller.example/datenschutz-%C3%BC");
    assert.equal(qrUrl("x".repeat(QR_MAX_BYTES + 1)), null);
    assert.equal(urlHost("https://kessler.example/datenschutz?x=1"), "kessler.example");
  });
});
// @relation(US-233-AC1, scope=range_end)

// @relation(US-231-AC4, scope=range_start)
describe("visitor signature", () => {
  test("strokes are added to the stored signature, never replacing it; the cap stops further points", () => {
    const stored = "M1.0 1.0 L2.0 2.0";
    const next = appendPoint(stored, "M", 10, 10)!;
    assert.ok(next.startsWith(stored) && next.endsWith("M10.0 10.0"));
    assert.equal(appendPoint("x".repeat(SIGNATURE_MAX), "L", 1, 1), null);
  });
  test("the field keeps a stroke against the scroll view, saves on a take-over, shows the stored value, debounces", () => {
    const src = readFileSync(join(import.meta.dirname, "SignatureField.tsx"), "utf8");
    assert.match(src, /onPanResponderTerminationRequest: \(\) => false/);
    assert.match(src, /onPanResponderTerminate: scheduleSave/);
    assert.match(src, /onChange\.current = p\.onChange/);
    assert.match(src, /useEffect\(\(\) => \{\s*if \(!drawing\.current/);
    assert.match(src, /SAVE_DEBOUNCE_MS/);
  });
});
// @relation(US-231-AC4, scope=range_end)

// @relation(US-223, scope=range_start)
describe("the visitor screen renders nothing internal (source guard; e2e asserts the testIDs)", () => {
  const src = readFileSync(join(import.meta.dirname, "../../app/visitor/consent.tsx"), "utf8");
  // @relation(US-223-AC1, scope=range_start)
  test("no score, rating, type, step counter or staff-language text on the visitor screen", () => {
    for (const forbidden of [
      "displayScore",
      "RatingSegment",
      "TypeChip",
      "StatusPill",
      "lead.step",
      "lead.score",
      "Screen }",
      "lead.rating",
      "contactType",
      "setRating",
    ])
      assert.ok(!src.includes(forbidden), forbidden);
    assert.ok(!/\btr\(/.test(src));
    assert.match(src, /<VisitorFrame /);
  });
  // @relation(US-223-AC1, scope=range_end)
  // @relation(US-231-AC2, scope=range_start)
  test("the privacy notice control is not inside a consent box and only opens the sheet", () => {
    const boxFn = src.slice(src.indexOf("const box = "), src.indexOf("const spokenLine"));
    assert.ok(boxFn.length > 100 && !boxFn.includes("visitor-notice") && !boxFn.includes("setNoticeOpen"));
    const m = /testID="visitor-notice"[^>]*onPress=\{([^}]*)\}/.exec(src);
    assert.equal(m?.[1]?.trim(), "() => setNoticeOpen(true)");
  });
  // @relation(US-231-AC2, scope=range_end)
});
// @relation(US-223, scope=range_end)

describe("staff hint survives the contract 1.1 echo", () => {
  // @relation(US-231, scope=range_start)
  test("a lead given back without an answer keeps the neutral staff state for the session", async () => {
    const { markShownNoAnswer, wasShownNoAnswer } = await import("./session.ts");
    assert.equal(wasShownNoAnswer("lead-x"), false);
    markShownNoAnswer("lead-x");
    assert.equal(wasShownNoAnswer("lead-x"), true);
    const src = readFileSync(join(import.meta.dirname, "../../app/visitor/consent.tsx"), "utf8");
    assert.match(src, /markShownNoAnswer\(id\);\s*guard\(repo\.patchConsent\(id, p\)\)/);
  });
  // @relation(US-231, scope=range_end)
});
