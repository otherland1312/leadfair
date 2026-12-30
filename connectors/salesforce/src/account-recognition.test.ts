// @relation(US-210, scope=file)
// On the Salesforce simulator: Account search by website domain and name token with the owner
// inline (Owner.Name / Owner.Email), the top accounts for the phone's offline cache (OwnerId != NULL or a field
// condition, ORDER BY LastActivityDate DESC NULLS LAST) and owners (User) by id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { StaticToken } from "@leadfair/connector-sdk";
import { SalesforceConnector } from "./index.ts";
import { SalesforceSimulator, parseSoql } from "./simulator.ts";

const noSleep = { now: () => Date.now(), sleep: async () => {} };
function setup() {
  const sim = new SalesforceSimulator();
  const connector = new SalesforceConnector({
    tokens: new StaticToken(sim.registerToken("sess")),
    instanceUrl: sim.instanceUrl,
    fetch: sim.fetch,
    clock: noSleep,
  });
  const jonas = sim.seed("User", { Name: "Jonas Weber", Email: "jonas.weber@vendor.test", IsActive: true });
  const maria = sim.seed("User", { Name: "Maria Schulz", Email: "m.schulz@vendor.test", IsActive: true });
  return { sim, connector, jonas, maria };
}

// @relation(US-210-AC4, scope=range_start)
test("Salesforce findAccounts: domain hit, name-token hit, no hit, extra field, owner inline", async () => {
  const { sim, connector, jonas } = setup();
  const a = sim.seed("Account", {
    Name: "Müller Hydraulik GmbH",
    Website: "https://www.mueller-hydraulik.example/de",
    OwnerId: jonas,
    LastActivityDate: "2026-11-20",
    Type: "Key Account",
  });
  const b = sim.seed("Account", {
    Name: "Kessler Antriebe AG",
    Website: "kessler.example",
    LastModifiedDate: "2026-10-01T08:00:00.000Z",
  });
  sim.seed("Account", { Name: "Nicht Mueller", Website: "notmueller-hydraulik.example.org" });
  const byDomain = await connector.findAccounts({ domain: "mueller-hydraulik.example", fields: ["Type"] });
  assert.deepEqual(
    byDomain,
    [
      {
        id: a,
        object: "Account",
        name: "Müller Hydraulik GmbH",
        domain: "mueller-hydraulik.example",
        ownerId: jonas,
        lastActivityAt: "2026-11-20T00:00:00.000Z",
        owner: { id: jonas, name: "Jonas Weber", email: "jonas.weber@vendor.test" },
        city: null,
        postcode: null,
        fields: { Type: "Key Account" },
      },
    ],
    "no LIKE false positives",
  );
  const byName = await connector.findAccounts({ name: "Kessler Antriebe" });
  assert.deepEqual(
    byName.map((x) => [x.id, x.ownerId, x.owner, x.domain, x.lastActivityAt]),
    [[b, null, null, "kessler.example", "2026-10-01T08:00:00.000Z"]],
  );
  assert.deepEqual(await connector.findAccounts({ domain: "nobody.example", name: "Nobody" }), []);
  assert.deepEqual(await connector.findAccounts({}), []);
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC4, scope=range_start)
test("Salesforce findAccounts: significant token, indexable Website IN, most recent first, city and postcode", async () => {
  const sim = new SalesforceSimulator();
  const seen: string[] = [];
  const connector = new SalesforceConnector({
    tokens: new StaticToken(sim.registerToken("sess")),
    instanceUrl: sim.instanceUrl,
    fetch: (async (u: any, i: any) => (
      seen.push(decodeURIComponent(String(u)).replace(/\+/g, " ")),
      sim.fetch(u, i)
    )) as typeof sim.fetch,
    clock: noSleep,
  });
  const o = sim.seed("Account", {
    Name: "Dr. Oetker KG",
    Website: "oetker.example",
    BillingCity: "Bielefeld",
    BillingPostalCode: "33617",
    LastActivityDate: "2026-11-01",
  });
  for (let i = 0; i < 60; i++) sim.seed("Account", { Name: `Dr Muster ${i}`, LastActivityDate: "2020-01-01" });
  const hits = await connector.findAccounts({ name: "Dr. Oetker", limit: 20 });
  assert.ok(
    hits.some((x) => x.id === o),
    "the real account is among the candidates although 60 others start with 'Dr'",
  );
  const hit = hits.find((x) => x.id === o)!;
  assert.deepEqual([hit.city, hit.postcode], ["Bielefeld", "33617"]);
  const byDomain = await connector.findAccounts({ domain: "oetker.example" });
  assert.deepEqual(
    byDomain.map((x) => x.id),
    [o],
  );
  assert.ok(
    seen.some((u) => /Website IN \(/.test(u)) && !seen.some((u) => /Website LIKE '%/.test(u)),
    "no leading wildcard on Website",
  );
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC4, scope=range_start)
test("Salesforce getOwners: names and e-mails by id, unknown ids left out, chunks of 200", async () => {
  const { sim, connector, jonas, maria } = setup();
  const many = Array.from({ length: 250 }, (_, i) =>
    sim.seed("User", { Name: `User ${i}`, Email: `u${i}@vendor.test`, IsActive: true }),
  );
  const out = await connector.getOwners([maria, jonas, "005000000000999AAA", many[249]!]);
  assert.deepEqual(out, [
    { id: maria, name: "Maria Schulz", email: "m.schulz@vendor.test" },
    { id: jonas, name: "Jonas Weber", email: "jonas.weber@vendor.test" },
    { id: many[249]!, name: "User 249", email: "u249@vendor.test" },
  ]);
  assert.equal((await connector.getOwners(many)).length, 250);
  assert.deepEqual(await connector.getOwners([]), []);
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC6, scope=range_start)
test("Salesforce listAccounts: owned accounts, most recent activity first (nulls last); field condition", async () => {
  const { sim, connector, jonas, maria } = setup();
  for (let i = 0; i < 120; i++) {
    const day = String(1 + (i % 28)).padStart(2, "0");
    sim.seed("Account", {
      Name: `Firma ${i}`,
      Website: `firma${i}.de`,
      OwnerId: i % 2 ? jonas : maria,
      ...(i % 10 ? { LastActivityDate: `2026-${i < 60 ? "10" : "11"}-${day}` } : {}),
      ...(i % 6 === 0 ? { Type: "Key Account" } : {}),
    });
  }
  for (let i = 0; i < 4; i++) sim.seed("Account", { Name: `Ohne Owner ${i}`, LastActivityDate: "2026-11-30" });
  const top = await connector.listAccounts({ limit: 1000 });
  assert.equal(top.length, 120, "only accounts with an owner");
  assert.ok(
    top.every((x) => x.owner?.name),
    "owner name inline",
  );
  const dated = top.slice(0, 108);
  for (let i = 1; i < dated.length; i++)
    assert.ok(dated[i - 1]!.lastActivityAt! >= dated[i]!.lastActivityAt!, "most recent first");
  assert.equal(
    top.slice(108).filter((x) => sim.list("Account").find((r) => r.Id === x.id)!.LastActivityDate).length,
    0,
    "no activity last",
  );
  assert.equal((await connector.listAccounts({ limit: 50 })).length, 50);
  const keys = await connector.listAccounts({
    limit: 200,
    where: { field: "Type", value: "Key Account" },
    fields: ["Type"],
  });
  assert.equal(keys.length, 20);
  assert.ok(keys.every((x) => x.fields.Type === "Key Account"));
  assert.deepEqual(parseSoql("SELECT Id FROM Account ORDER BY Name LIMIT 5").order, {
    field: "Name",
    desc: false,
    nullsLast: false,
  });
});
// @relation(US-210-AC6, scope=range_end)
