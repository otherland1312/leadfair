// @relation(US-208, US-209, US-210a, US-216, scope=file)
// Conversation device-test fixture: a fresh event with a topic question flagged
// `intention`, two booth logins (the phone: booth@demo.test; the colleague: jonas.weber@demo.test) and the
// colleague's conversations captured on a SECOND, simulated phone (the real capture-core: LeadRepo + NoteRepo
// + Uploader over HTTP to the API: a seeded second device). The phone's own
// earlier conversations (day 1 of the fair) come from a third simulated phone of the same login, so they reach
// the emulator through its own_leads bucket like conversations from another phone of mine.
// Visitors are the fixture build's badge fixtures (modules/card-capture/fixtures/labels.json): code-01 Anna Becker,
// code-02 Jonas Krause, code-03 Lea Sauer, code-06 Paul Vogel, code-07 Emma Roth.
//   node --env-file=.env apps/mobile/e2e/conversation/seed.mjs   -> prints KEY=VALUE lines for Maestro
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { LeadRepo, NoteRepo, TABLES, Uploader, openDevice } from "@leadfair/capture-core";
import { deviceTables } from "@leadfair/sync-core";
import { SqliteLocalDb } from "../../../../packages/capture-core/src/testing/sqlite.ts";

const API = process.env.API ?? "http://localhost:8891";
const HERE = import.meta.dirname;
const labels = JSON.parse(readFileSync(join(HERE, "../../modules/card-capture/fixtures/labels.json"), "utf8"));
const code = (file) => labels.codes.find((c) => c.file === `codes/${file}.jpg`);

async function call(method, path, o = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const login = async (email, mfa = false) => (await call("POST", "/api/dev/login", { body: { email, mfa } })).token;

async function phone(token, clockOffsetMs = 0) {
  const db = new SqliteLocalDb(":memory:", deviceTables(TABLES));
  const device = await openDevice(db, {
    clock: { now: () => Date.now() + clockOffsetMs },
    random: (n) => new Uint8Array(randomBytes(n)),
  });
  const api = { postMutations: (batch) => call("POST", "/api/sync/mutations", { token, body: batch }) };
  return {
    repo: new LeadRepo(device),
    notes: new NoteRepo(device),
    uploader: new Uploader(device, api, { appVersion: "wp5a-seed" }),
    db,
  };
}

/** vCard / MeCard fixture -> contact fields (the same fields QuickScan stores). */
function contactOf(c) {
  const [first, last] = c.name.split(" ");
  const email = /EMAIL:([^;\n]+)/.exec(c.payload)?.[1];
  const org = /ORG:([^;\n]+)/.exec(c.payload)?.[1];
  return { firstName: first, lastName: last, email, company: org };
}

const owner = await login("owner@demo.test", true);
const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
const today = new Date();
const day = (d) => new Date(today.getTime() + d * 86_400_000).toISOString().slice(0, 10);
const event = await call("POST", "/api/events", {
  token: owner,
  body: {
    slug: `wp5a-${Date.now()}`,
    name: `Conversation Messe ${stamp}`,
    startsOn: day(-1),
    endsOn: day(2),
    questionnaire: {
      id: "q-wp5a",
      title: "Booth conversation",
      questions: [
        { id: "topic", label: "Topic", type: "single", options: ["Drives", "Sensors", "Service"], intention: true },
        { id: "followup", label: "Follow-up wanted", type: "single", options: ["Call", "Offer", "None"] },
      ],
    },
  },
});
for (const email of ["booth@demo.test", "jonas.weber@demo.test"])
  await call("POST", "/api/members", { token: owner, body: { email, role: "booth_staff", eventScopes: [event.id] } });
const jonasToken = await login("jonas.weber@demo.test");
const boothToken = await login("booth@demo.test");

// "earlier today" must stay today on the device (its local day; the emulator runs in the host's zone or UTC): near
// midnight (the nightly CI runs 01:00-06:00) "2 h ago" would be yesterday and the Team tab rightly hides it. So the
// offset is capped at the time since the later of both midnights (minus a minute, never into the future).
const sinceMidnight = (() => {
  const now = new Date();
  const local = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const utc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return now.getTime() - Math.max(local, utc);
})();
const earlierToday = (ms) => -Math.max(0, Math.min(ms, sinceMidnight - 60_000));

// the colleague's phone: four conversations of today, each with a topic; two with a note
const jonas = await phone(jonasToken, earlierToday(2 * 3600_000));
const colleague = [
  ["code-01", "Drives", "Asked for servo drives on the packaging line. Wants a call on Thursday."],
  ["code-03", "Service", "Service contract runs out in March."],
  ["code-06", "Sensors", null],
  ["code-02", "Service", null],
  ["code-14", "Drives", null], // Felix Brandt: a rating set before "Add" is kept
];
const ids = {};
for (const [file, topic, note] of colleague) {
  const c = code(file);
  const id = await jonas.repo.create({
    eventId: event.id,
    source: "qr",
    capturedBy: "jonas.weber@demo.test",
    contact: contactOf(c),
  });
  await jonas.repo.setAnswer(id, "topic", topic);
  if (note) await jonas.notes.add(id, note);
  ids[file] = id;
}
await jonas.uploader.drain();

// my own earlier conversations (yesterday, from another phone of the same login): rescanned on the emulator
const mine = await phone(boothToken, -26 * 3600_000);
for (const [file, topic] of [
  ["code-02", "Sensors"],
  ["code-07", "Drives"],
]) {
  const c = code(file);
  const id = await mine.repo.create({
    eventId: event.id,
    source: "badge",
    capturedBy: "booth@demo.test",
    contact: contactOf(c),
    rawQr: c.payload.trim(),
  });
  await mine.repo.setAnswer(id, "topic", topic);
  ids[`mine-${file}`] = id;
}
// weak matches: my own earlier conversations that must NOT match other visitors: a role address
// (Erika Beispiel's QR also says info@acme.example) and another person under Noah Lang's e-mail (code-10)
for (const [contact, topic] of [
  [{ firstName: "Max", lastName: "Muster", email: "info@acme.example", company: "Acme GmbH" }, "Sensors"],
  [
    {
      firstName: "Otto",
      lastName: "Fremd",
      email: /EMAIL:([^;\n]+)/.exec(code("code-10").payload)[1],
      company: "Fremd KG",
    },
    "Service",
  ],
]) {
  const id = await mine.repo.create({ eventId: event.id, source: "qr", capturedBy: "booth@demo.test", contact });
  await mine.repo.setAnswer(id, "topic", topic);
}
await mine.uploader.drain();

// @relation(US-209-AC2, scope=range_start)
// Flow us209-samep, SAMEP=1: a card scan of Jonas Krause from another phone of mine, today. Its fields
// stand for what the AI read on the server after the scan; the server links it to my yesterday's conversation
// (same e-mail, compatible names: one person), so the list on the emulator offers "Same person as …? Link".
if (process.env.SAMEP === "1") {
  const other = await phone(boothToken, earlierToday(3600_000));
  const c = code("code-02");
  const id = await other.repo.create({
    eventId: event.id,
    source: "card",
    capturedBy: "booth@demo.test",
    contact: contactOf(c),
    cardImage: "data:image/png;base64,iVBORw0KGgo=",
  });
  await other.repo.setAnswer(id, "topic", "Service");
  await other.uploader.drain();
  ids["samep-card"] = id;
}
// @relation(US-209-AC2, scope=range_end)

console.log(`EVENT=${event.name}`);
console.log(`EVENT_ID=${event.id}`);
for (const [k, v] of Object.entries(ids)) console.log(`${k.replace(/-/g, "_").toUpperCase()}=${v}`);
