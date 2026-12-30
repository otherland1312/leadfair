// @relation(US-249-AC6, US-249-AC7, US-210-AC2, US-229-AC4, scope=file)
// Push and key-account device-test fixture: a fresh event at booth B3 with the phone's login
// booth@demo.test and the colleague jonas.weber@demo.test; the demo CRM's accounts (Petra Kunde AG owned by Petra
// Schulz outside leadfair, Müller Hydraulik GmbH owned by Jonas Weber); the phone's own conversations of today from
// another phone of the same login (Karl Kunde of Petra Kunde AG: a key account, so the owner is e-mailed and the
// capturer's line says "notified"); a conversation of Jonas (hand-over / mention / help targets).
//   API=http://localhost:8891 node --env-file=.env apps/mobile/e2e/push/seed-push.mjs   -> KEY=VALUE lines
import { randomBytes } from "node:crypto";
import { LeadRepo, NoteRepo, TABLES, Uploader, openDevice } from "@leadfair/capture-core";
import { deviceTables } from "@leadfair/sync-core";
import { SqliteLocalDb } from "../../../../packages/capture-core/src/testing/sqlite.ts";

const API = process.env.API ?? "http://localhost:8891";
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
async function phone(token, offsetMs = 0) {
  const db = new SqliteLocalDb(":memory:", deviceTables(TABLES));
  const device = await openDevice(db, {
    clock: { now: () => Date.now() + offsetMs },
    random: (n) => new Uint8Array(randomBytes(n)),
  });
  const api = { postMutations: (batch) => call("POST", "/api/sync/mutations", { token, body: batch }) };
  return {
    repo: new LeadRepo(device),
    notes: new NoteRepo(device),
    uploader: new Uploader(device, api, { appVersion: "push-seed" }),
  };
}
const owner = await login("owner@demo.test", true);
const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
const day = (d) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
const event = await call("POST", "/api/events", {
  token: owner,
  body: {
    slug: `push-${Date.now()}`,
    name: `Push Messe ${stamp}`,
    startsOn: day(-1),
    endsOn: day(2),
    questionnaire: {
      id: "q-push",
      title: "Booth conversation",
      questions: [
        { id: "topic", label: "Topic", type: "single", options: ["Drives", "Sensors", "Service"], intention: true },
      ],
    },
  },
});
await call("PATCH", `/api/events/${event.id}`, { token: owner, body: { booth: "B3" } }).catch(() => {});
for (const email of ["booth@demo.test", "jonas.weber@demo.test"])
  await call("POST", "/api/members", { token: owner, body: { email, role: "booth_staff", eventScopes: [event.id] } });
await call("POST", "/api/dev/fake-crm/accounts", {
  token: owner,
  body: {
    accounts: [
      {
        id: "acc-petra",
        name: "Petra Kunde AG",
        domain: "petra-kunde.example",
        ownerId: "o-petra",
        lastActivityAt: new Date().toISOString(),
      },
      {
        id: "acc-mueller",
        name: "Müller Hydraulik GmbH",
        domain: "mueller-hydraulik.example",
        ownerId: "o-jonas",
        lastActivityAt: new Date().toISOString(),
      },
      // known by name only (no domain on the visitor's side): "Possible customer: Weber Pumpen AG?"
      {
        id: "acc-weber",
        name: "Weber Pumpen AG",
        domain: "weber-pumpen.example",
        ownerId: "o-petra",
        lastActivityAt: new Date().toISOString(),
      },
      ...Array.from({ length: 220 }, (_, i) => ({
        id: `acc-bulk${i}`,
        name: `Bulk ${i} GmbH`,
        domain: `bulk${i}.example`,
        ownerId: "o-petra",
        lastActivityAt: new Date(Date.now() - (i + 1) * 3_600_000).toISOString(),
      })),
    ],
    owners: [
      { id: "o-petra", name: "Petra Schulz", email: "petra.schulz@crm-owner.example" },
      { id: "o-jonas", name: "Jonas Weber", email: "jonas.weber@demo.test" },
    ],
  },
});
const jonasToken = await login("jonas.weber@demo.test");
const boothToken = await login("booth@demo.test");
const mine = await phone(boothToken, -20 * 60_000);
const key = await mine.repo.create({
  eventId: event.id,
  source: "manual",
  capturedBy: "booth@demo.test",
  contact: { firstName: "Karl", lastName: "Kunde", email: "karl.kunde@petra-kunde.example", company: "Petra Kunde AG" },
});
await mine.repo.setAnswer(key, "topic", "Drives");
// Jonas's customer at the booth with Nadine (booth@demo.test); a visitor known by company name alone
const mconv = await mine.repo.create({
  eventId: event.id,
  source: "manual",
  capturedBy: "booth@demo.test",
  contact: {
    firstName: "Klaus",
    lastName: "Becker",
    email: "k.becker@mueller-hydraulik.example",
    company: "Müller Hydraulik GmbH",
  },
});
const pconv = await mine.repo.create({
  eventId: event.id,
  source: "manual",
  capturedBy: "booth@demo.test",
  contact: { firstName: "Paul", lastName: "Name", company: "Weber Pumpen AG" },
});
await mine.uploader.drain();
// @relation(US-248, scope=range_start)
// Nadine's own number (the owner card calls it)
await call("PUT", "/api/me/profile", { token: boothToken, body: { phone: "+491705550123" } }).catch(() => {});
// @relation(US-248, scope=range_end)
const jonas = await phone(jonasToken, -30 * 60_000);
const jconv = await jonas.repo.create({
  eventId: event.id,
  source: "manual",
  capturedBy: "jonas.weber@demo.test",
  contact: {
    firstName: "Mara",
    lastName: "Neumann",
    email: "mara@neumann-pumpen.example",
    company: "Neumann Pumpen GmbH",
  },
});
await jonas.repo.setAnswer(jconv, "topic", "Service");
await jonas.uploader.drain();
const tm = await call("GET", `/api/sync/team-members?event=${event.id}`, { token: jonasToken });
const id = (email) => tm.members.find((m) => m.label === email)?.userId;
// the key-account alert of Karl's conversation is e-mailed to Petra (not a member): wait until it is delivered
for (let i = 0; i < 40; i++) {
  const v = await call("GET", `/api/accounts/lead/${key}`, { token: boothToken });
  if (v.alert === "emailed" || v.alert === "notified") break;
  await new Promise((r) => setTimeout(r, 500));
}
console.log(`EVENT=${event.name}`);
console.log(`EVENT_ID=${event.id}`);
console.log(`JONAS_TOKEN=${jonasToken}`);
console.log(`JONAS_ID=${id("jonas.weber@demo.test")}`);
console.log(`BOOTH_ID=${id("booth@demo.test")}`);
console.log(`KEYCONV=${key}`);
console.log(`JCONV=${jconv}`);
console.log(`MCONV=${mconv}`);
console.log(`PCONV=${pconv}`);
