// @relation(US-209-AC2, US-203b, scope=file)
// "Given a card scan, the match runs on the e-mail from on-device OCR; before
// fields exist, the match is made on sync and shown as a suggestion in the list." Real capture-core on node:sqlite
// (tests/helpers/device.ts) against the real API: day 1 my conversation with Anna Becker; day 3 a card scan with no
// fields (offline, the AI reads it on the server); the server's person link gives it Anna's person; the sync
// download brings that link to the phone, and the list model offers "Same person as Anna Becker? Link".
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { CardPipeline } from "@leadfair/extraction";
import type { LLMClient, LLMRequest, LLMResponse } from "@leadfair/llm-gateway";
import { personKey } from "@leadfair/sync-core";
import { modelCardJson } from "../../packages/extraction/src/testing.ts";
import { harness, demoEvent, type Harness } from "../helpers/harness.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { simApp } from "../helpers/device.ts";
// the phone's list model (apps/mobile is outside the root tsconfig: loaded by path, typed here)
type SamePersonRow = {
  id: string;
  event_id: string;
  source: string | null;
  person_id?: string | null;
  captured_at: string;
  captured_by: string;
  deleted_at: string | null;
  first_name: string | null;
  last_name: string | null;
};
const MODEL = "../../apps/mobile/src/conversation/model.ts";
const { samePersonSuggestions } = (await import(MODEL)) as {
  samePersonSuggestions: (
    rows: readonly SamePersonRow[],
    o: { eventId: string | null; mine: (r: SamePersonRow) => boolean; decided: ReadonlySet<string> },
  ) => { leadId: string; otherId: string; name: string | null }[];
};

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const EMAIL = "anna.becker@weser-antriebe.example";
class LLM implements LLMClient {
  async complete(req: LLMRequest): Promise<LLMResponse> {
    const text = modelCardJson({
      fields: { given_name: "Anna", family_name: "Becker", company: "Weser Antriebe GmbH" },
      emails: [EMAIL],
      phones: [],
    });
    return {
      text,
      stopReason: "end_turn",
      model: req.model,
      route: "bedrock-eu-central-1",
      region: "eu",
      usage: { inputTokens: 300, outputTokens: 250, cachedTokens: 0 },
      latencyMs: 1,
      replayed: false,
      requestHash: "x",
    };
  }
}

let h: Harness;
let syncDb: SyncSource;
before(async () => {
  h = await harness({
    extractor: new CardPipeline(new LLM()),
    app: { extractRate: { perPrincipalPerMin: 1000, perTenantPerMin: 1000 }, backfillCap: 1000 },
  });
  syncDb = await openSyncSource();
});
after(async () => {
  await syncDb?.end();
  await h?.stop();
});

// @relation(US-209-AC2, scope=range_start)
describe("card scan matched on sync", () => {
  // @relation(US-209-AC2, US-203b, scope=range_start)
  test("a card scan without fields gets my earlier conversation's person on sync; the phone's list suggests 'Same person as Anna Becker?'", async () => {
    const W = await h.workspace("SamePerson");
    let now = Date.now() - 2 * 86_400_000; // day 1
    const app = await simApp(h, W.deviceKey, syncDb, { clock: { now: () => now } });
    const answers = async (id: string) => {
      await app.repo.setAnswer(id, "interest", ["Drives"]);
      await app.repo.setAnswer(id, "followup", "Call");
      assert.equal((await app.repo.complete(id, demoEvent.questionnaire)).canComplete, true);
    };
    const first = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Anna", lastName: "Becker", email: EMAIL, company: "Weser Antriebe GmbH" },
    });
    await answers(first);
    await app.uploader.drain();
    now = Date.now(); // day 3: the card, offline at the booth, no fields yet
    const card = await app.repo.create({ eventId: W.eventId, source: "card", capturedBy: "jonas", cardImage: PNG });
    await answers(card);
    // the match on the on-device OCR e-mail: the online person lookup with that key answers my conversation
    const look = await h.call("POST", "/api/sync/person-lookup", {
      token: W.deviceKey,
      body: { event: W.eventId, keys: [personKey("email", EMAIL)] },
    });
    assert.equal(look.status, 200, look.text);
    assert.ok(
      (look.json.conversations as any[]).some((c) => c.id === first),
      "the lookup with the OCR e-mail key finds my day-1 conversation",
    );
    // before the fields exist on the phone, nothing can be suggested
    const rows = async () => app.db.getAll<SamePersonRow>("SELECT * FROM leads");
    // "mine" as the app decides it: captured_by = my login's label (the server writes the label of the uploader)
    let me = "jonas";
    const suggest = async () =>
      samePersonSuggestions(await rows(), {
        eventId: W.eventId,
        mine: (r) => r.captured_by === me,
        decided: new Set(),
      });
    assert.deepEqual(await suggest(), []);
    await app.uploader.drain();
    // the server: the AI fills the card, the person link gives it Anna's person (no merge of conversations)
    const server = await h.until(async () => {
      const r = (
        await h.db.read(W.tenantId, (q) =>
          q.query("select id, person_id, captured_by, contact ->> 'email' as email from lead where id = any($1)", [
            [first, card],
          ]),
        )
      ).rows;
      const a = r.find((x) => x.id === first);
      const b = r.find((x) => x.id === card);
      return a?.person_id && b?.email === EMAIL && b.person_id === a.person_id ? { a, b } : null;
    }, 20_000);
    assert.ok(server);
    assert.notEqual(server.a.id, server.b.id, "two conversations stay");
    me = server.a.captured_by;
    // the download brings the link; the list suggests it
    await syncDb.caughtUp();
    assert.ok(await app.download());
    const s = await h
      .until(async () => {
        const x = await suggest();
        if (x.length) return x;
        await syncDb.caughtUp();
        await app.download();
        return null;
      }, 15_000)
      .catch(async (e) => {
        throw new Error(
          `${(e as Error).message.slice(0, 60)} rows=${JSON.stringify((await rows()).map((r) => [r.id === card ? "card" : r.id === first ? "first" : r.id, r.source, r.person_id, r.captured_by, r.captured_at, r.event_id === W.eventId]))}`,
        );
      });
    assert.deepEqual(s, [{ leadId: card, otherId: first, name: "Anna Becker" }]);
    // a decided suggestion (Link / Not now, local_kv samep:<id>) is not offered again
    assert.deepEqual(
      samePersonSuggestions(await rows(), {
        eventId: W.eventId,
        mine: (r) => r.captured_by === me,
        decided: new Set([card]),
      }),
      [],
    );
    app.close();
  });
  // @relation(US-209-AC2, US-203b, scope=range_end)
});
// @relation(US-209-AC2, scope=range_end)
