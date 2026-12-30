// @relation(US-112, scope=file)
// The questionnaire the builder saves: "show if" rules (depth 3), one topic question,
// required blocks completion while important only warns, the phone/server engine evaluates the rules.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { CONFORMANCE_CASES } from "../../packages/questionnaire-engine/src/index.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

const Q = CONFORMANCE_CASES[0]!.questionnaire; // depth-3 chain, topic = "interest", required + important

// @relation(US-112-AC1, scope=range_start)
test("a depth-3 rule set saves and the server evaluates it like the phone (hidden required never blocks)", async () => {
  const ws = await h.workspace("Rules");
  const put = await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
    token: ws.ownerToken,
    body: { questionnaire: Q },
  });
  assert.equal(put.status, 200, put.text);
  const ev = (await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken })).json;
  assert.deepEqual(ev.questionnaire.questions.find((q: any) => q.id === "region").showIf, [
    { question: "cloud", equals: "Cloud" },
  ]);
  // "users" is required but only visible for Software: Hardware completes without it
  const hw = h.lead(ws.eventId, { answers: { interest: "Hardware" } });
  assert.equal((await h.call("PUT", `/api/leads/${hw.id}`, { token: ws.deviceKey, body: hw })).status, 200);
  const sw = h.lead(ws.eventId, { answers: { interest: "Software" } });
  const r = await h.call("PUT", `/api/leads/${sw.id}`, { token: ws.deviceKey, body: sw });
  assert.deepEqual([r.status, r.json.missing], [422, ["users"]]);
});
// @relation(US-112-AC1, scope=range_end)

// @relation(US-112-AC4, scope=range_start)
test("required blocks completion; important only warns", async () => {
  const ws = await h.workspace("Required");
  await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, { token: ws.ownerToken, body: { questionnaire: Q } });
  const none = h.lead(ws.eventId, { answers: {} });
  assert.equal(
    (await h.call("PUT", `/api/leads/${none.id}`, { token: ws.deviceKey, body: none })).status,
    422,
    "required topic missing",
  );
  // "region" is important and visible but empty: the lead completes
  const ok = h.lead(ws.eventId, { answers: { interest: "Software", users: 12, cloud: "Cloud" } });
  assert.equal((await h.call("PUT", `/api/leads/${ok.id}`, { token: ws.deviceKey, body: ok })).status, 200);
});
// @relation(US-112-AC4, scope=range_end)

// @relation(US-112-AC3, scope=range_start)
test("int part exactly one question carries the topic flag; the conversation's topic is its answer", async () => {
  const ws = await h.workspace("Topic");
  const two = { ...Q, questions: Q.questions.map((q) => (q.id === "cloud" ? { ...q, intention: true } : q)) };
  assert.equal(
    (
      await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
        token: ws.ownerToken,
        body: { questionnaire: two },
      })
    ).status,
    400,
  );
  const multi = {
    ...Q,
    questions: Q.questions.map((q) =>
      q.id === "interest" ? { ...q, intention: undefined } : q.id === "parts" ? { ...q, intention: true } : q,
    ),
  };
  assert.equal(
    (
      await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
        token: ws.ownerToken,
        body: { questionnaire: multi },
      })
    ).status,
    400,
    "a multi-choice question cannot be the topic",
  );
  assert.equal(
    (
      await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
        token: ws.ownerToken,
        body: { questionnaire: Q },
      })
    ).status,
    200,
  );
  const l = h.lead(ws.eventId, { answers: { interest: "Service" } });
  await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  const row = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select intention from lead where tenant_id = $1 and id = $2", [ws.tenantId, l.id]),
    )
  ).rows[0];
  assert.equal(row.intention, "Service");
});
// @relation(US-112-AC3, scope=range_end)

// @relation(US-112-AC1, scope=range_start)
test("the server refuses what the builder refuses: a rule pointing down, a stale choice", async () => {
  const ws = await h.workspace("RuleCheck");
  const down = { ...Q, questions: [Q.questions[1]!, Q.questions[0]!, ...Q.questions.slice(2)] };
  const r1 = await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
    token: ws.ownerToken,
    body: { questionnaire: down },
  });
  assert.deepEqual([r1.status, r1.json.error, r1.json.problems[0].code], [422, "rule_problems", "later"]);
  const stale = {
    ...Q,
    questions: Q.questions.map((q) =>
      q.id === "users" ? { ...q, showIf: [{ question: "interest", equals: "Gone" }] } : q,
    ),
  };
  const r2 = await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
    token: ws.ownerToken,
    body: { questionnaire: stale },
  });
  assert.equal(r2.json.problems[0].code, "value_unknown");
});
// @relation(US-112-AC1, scope=range_end)

// @relation(US-112-AC1, scope=range_start)
test("the server write path evaluates every shared conformance case like the phone", async () => {
  const ws = await h.workspace("ConfServer");
  await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, { token: ws.ownerToken, body: { questionnaire: Q } });
  for (const c of CONFORMANCE_CASES) {
    const l = h.lead(ws.eventId, { answers: c.answers });
    const r = await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    if (c.missingRequired.length) assert.deepEqual([r.status, r.json.missing], [422, c.missingRequired], c.name);
    else assert.equal(r.status, 200, `${c.name}: ${r.text}`);
  }
});
// @relation(US-112-AC1, scope=range_end)
