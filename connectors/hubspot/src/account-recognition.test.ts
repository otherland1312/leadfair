// @relation(US-210, scope=file)
// On the HubSpot simulator: account recognition reads companies by domain and name token,
// lists the top accounts for the phone's offline cache (owner filter or a key-account field, most recent activity
// first, paged) and resolves owners (CRM users) to display name + e-mail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConnectorError, StaticToken } from "@leadfair/connector-sdk";
import { HubSpotConnector } from "./index.ts";
import { HubSpotSimulator } from "./simulator.ts";

const noSleep = { now: () => Date.now(), sleep: async () => {} };
function setup() {
  const sim = new HubSpotSimulator();
  const connector = new HubSpotConnector({
    tokens: new StaticToken(sim.registerToken("pat-acc")),
    fetch: sim.fetch,
    clock: noSleep,
  });
  sim.owners.push(
    { id: "501", email: "jonas.weber@vendor.test", firstName: "Jonas", lastName: "Weber" },
    { id: "502", email: "m.schulz@vendor.test", firstName: "Maria", lastName: "Schulz" },
    { id: "503", email: "noname@vendor.test" },
  );
  return { sim, connector };
}

// @relation(US-210-AC4, scope=range_start)
test("HubSpot findAccounts: domain hit, name-token hit, no hit, extra fields, owner and last activity", async () => {
  const { sim, connector } = setup();
  const a = sim.seed("companies", {
    name: "Müller Hydraulik GmbH",
    domain: "Mueller-Hydraulik.example",
    hubspot_owner_id: "501",
    notes_last_updated: "2026-11-20T10:00:00.000Z",
    type: "KEY_ACCOUNT",
  });
  const b = sim.seed("companies", { name: "Kessler Antriebe AG", domain: "kessler.example" });
  const byDomain = await connector.findAccounts({ domain: "mueller-hydraulik.example", fields: ["type"] });
  assert.equal(byDomain.length, 1);
  assert.deepEqual(byDomain[0], {
    id: a,
    object: "companies",
    name: "Müller Hydraulik GmbH",
    domain: "mueller-hydraulik.example",
    ownerId: "501",
    lastActivityAt: "2026-11-20T10:00:00.000Z",
    city: null,
    postcode: null,
    fields: { type: "KEY_ACCOUNT" },
  });
  const byName = await connector.findAccounts({ name: "Kessler Antriebe" });
  assert.deepEqual(
    byName.map((x) => [x.id, x.ownerId, x.domain]),
    [[b, null, "kessler.example"]],
  );
  assert.ok(byName[0]!.lastActivityAt, "falls back to hs_lastmodifieddate");
  assert.deepEqual(await connector.findAccounts({ domain: "nobody.example", name: "Nobody" }), []);
  assert.deepEqual(await connector.findAccounts({}), [], "nothing to search by: no request");
  const both = await connector.findAccounts({ domain: "kessler.example", name: "Müller" });
  assert.deepEqual(both.map((x) => x.id).sort(), [a, b].sort(), "domain OR name token");
  // the folded spelling is searched too: "Mueller Hydraulik" typed finds "Müller Hydraulik" stored as "Mueller…" and v.v.
  const m = sim.seed("companies", {
    name: "Mueller Pumpen GmbH",
    domain: "mueller-pumpen.example",
    city: "Hannover",
    zip: "30159",
  });
  const um = await connector.findAccounts({ name: "Müller Pumpen" });
  assert.ok(
    um.some((x) => x.id === m),
    "Müller finds Mueller",
  );
  assert.deepEqual([um.find((x) => x.id === m)!.city, um.find((x) => x.id === m)!.postcode], ["Hannover", "30159"]);
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC4, scope=range_start)
test("HubSpot getOwners: names and e-mails by id; unknown ids left out; missing owners scope is a 403", async () => {
  const { sim, connector } = setup();
  for (let i = 0; i < 600; i++)
    sim.owners.push({ id: String(10_000 + i), email: `u${i}@vendor.test`, firstName: "U", lastName: String(i) });
  const owners = await connector.getOwners(["502", "501", "999", "503", "10599"]);
  assert.deepEqual(
    owners,
    [
      { id: "502", name: "Maria Schulz", email: "m.schulz@vendor.test" },
      { id: "501", name: "Jonas Weber", email: "jonas.weber@vendor.test" },
      { id: "503", name: null, email: "noname@vendor.test" },
      { id: "10599", name: "U 599", email: "u599@vendor.test" },
    ],
    "second page of owners read too",
  );
  assert.deepEqual(await connector.getOwners([]), []);

  const s2 = setup();
  s2.sim.grantedScopes.delete("crm.objects.owners.read");
  await assert.rejects(
    s2.connector.getOwners(["501"]),
    (e: unknown) => e instanceof ConnectorError && e.status === 403,
  );
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC6, scope=range_start)
test("HubSpot listAccounts: owned accounts, most recent activity first, paged beyond 100; key-account field filter", async () => {
  const { sim, connector } = setup();
  for (let i = 0; i < 150; i++) {
    const day = String(1 + (i % 28)).padStart(2, "0");
    sim.seed("companies", {
      name: `Firma ${i}`,
      domain: `firma${i}.de`,
      hubspot_owner_id: i % 2 ? "501" : "502",
      ...(i % 10 ? { notes_last_updated: `2026-${i < 75 ? "10" : "11"}-${day}T08:00:00.000Z` } : {}),
      ...(i % 7 === 0 ? { type: "KEY_ACCOUNT" } : {}),
    });
  }
  for (let i = 0; i < 5; i++)
    sim.seed("companies", { name: `Ohne Owner ${i}`, notes_last_updated: "2026-11-30T08:00:00.000Z" });
  const top = await connector.listAccounts({ limit: 140 });
  assert.equal(top.length, 140, "two pages");
  assert.ok(
    top.every((x) => x.ownerId),
    "only accounts with an owner",
  );
  const times = top.map((x) => x.lastActivityAt!);
  const withActivity = top.filter(
    (x) => sim.list("companies").find((c) => c.id === x.id)!.properties.notes_last_updated,
  );
  assert.equal(withActivity.length, 135, "all 135 with activity come first");
  for (let i = 1; i < 135; i++) assert.ok(times[i - 1]! >= times[i]!, "most recent activity first");
  const all = await connector.listAccounts({ limit: 1000 });
  assert.equal(all.length, 150);
  const keys = await connector.listAccounts({
    limit: 500,
    where: { field: "type", value: "KEY_ACCOUNT" },
    fields: ["type"],
  });
  assert.equal(keys.length, 22);
  assert.ok(keys.every((x) => x.fields.type === "KEY_ACCOUNT"));
});
// @relation(US-210-AC6, scope=range_end)
