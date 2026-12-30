// @relation(TST-017, REQ-F-023, TST-055, REQ-NF-006, scope=file)
// SPEC-13 tests. Adapter contract suite, run against the fake and against pretix with recorded
// fixtures: The decoder conformance set is in
// @leadfair/badge-decode.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BadgeLookupError, BadgeProviderConfig, type BadgeProvider, type FetchLike } from "./provider.ts";
import { PretixProvider } from "./pretix.ts";
import { FakeBadgeProvider, HttpLookupProvider, createProvider, sanitizeFields } from "./providers.ts";
import { egressFetch, isBlockedAddress, EgressRefused } from "@leadfair/egress";
import { decodeBadgeGuarded, PatternTimeout } from "./server-decode.ts";
import http from "node:http";

// ---------------------------------------------------------------- contract suite
const fixtures = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/pretix-orderpositions.json"), "utf8"));

interface ContractSubject {
  provider: BadgeProvider;
  knownId: string;
  expect: { lastName: string; email: string };
  /** make the next lookup fail like an outage; returns a function that heals it */
  outage(): () => void;
}

/** Every BadgeProvider must pass this (SPEC-13 test hook: "a contract suite per provider with fixtures"). */
function contract(name: string, make: () => ContractSubject) {
  // @relation(TST-017, TST-055, REQ-F-023, REQ-NF-006, scope=range_start)
  describe(`BadgeProvider contract: ${name}`, () => {
    test("resolves a known id to contact fields", async () => {
      const s = make();
      const r = await s.provider.resolve(s.knownId);
      assert.equal(r.status, "resolved");
      if (r.status === "resolved") {
        assert.equal(r.visitor.fields.lastName, s.expect.lastName);
        assert.equal(r.visitor.fields.email, s.expect.email);
      }
    });
    test("unknown id -> not_found (a terminal answer, not an error)", async () => {
      assert.deepEqual(await make().provider.resolve("UNKNOWN-0000"), { status: "not_found" });
    });
    test("outage -> retryable BadgeLookupError; after healing the same id resolves (no rescan)", async () => {
      const s = make();
      const heal = s.outage();
      await assert.rejects(s.provider.resolve(s.knownId), (e: unknown) => e instanceof BadgeLookupError && e.retryable);
      heal();
      assert.equal((await s.provider.resolve(s.knownId)).status, "resolved");
    });
    test("lookup success >= 99% when the provider answers (100 lookups)", async () => {
      const s = make();
      let ok = 0;
      for (let i = 0; i < 100; i++) if ((await s.provider.resolve(s.knownId)).status === "resolved") ok++;
      assert.ok(ok >= 99, `${ok}/100`);
    });
  });
  // @relation(TST-017, TST-055, REQ-F-023, REQ-NF-006, scope=range_end)
}

contract("fake", () => {
  const f = new FakeBadgeProvider();
  return {
    provider: f,
    knownId: "LC-1001",
    expect: { lastName: "Becker", email: "a.becker@kessler-antriebe.example" },
    outage: () => {
      f.down = true;
      return () => (f.down = false);
    },
  };
});

contract("pretix (recorded fixtures)", () => {
  let down = false;
  const calls: { url: string; auth?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization });
    if (down) return { status: 503, json: async () => ({}) };
    const u = new URL(url);
    assert.equal(u.pathname, "/api/v1/organizers/messe/events/hm27/orderpositions/");
    assert.equal(init?.headers?.authorization, "Token tkn");
    const hit = u.searchParams.get("pseudonymization_id") === "MQLJKW8VU3";
    return { status: 200, json: async () => (hit ? fixtures.found : fixtures.empty) };
  };
  return {
    provider: new PretixProvider({
      baseUrl: "https://pretix.example/",
      organizer: "messe",
      event: "hm27",
      token: "tkn",
      fetch,
    }),
    knownId: "MQLJKW8VU3",
    expect: { lastName: "Kowalska", email: "m.kowalska@pol-logistyka.example" },
    outage: () => {
      down = true;
      return () => (down = false);
    },
  };
});

// @relation(REQ-F-023, scope=range_start)
describe("pretix specifics", () => {
  test("maps attendee name parts, company, address and the job-title question", async () => {
    const p = new PretixProvider({
      baseUrl: "https://p.example",
      organizer: "o",
      event: "e",
      token: "t",
      fetch: async () => ({ status: 200, json: async () => fixtures.found }),
    });
    const r = await p.resolve("MQLJKW8VU3");
    assert.deepEqual(r.status === "resolved" && r.visitor, {
      fields: {
        firstName: "Marta",
        lastName: "Kowalska",
        email: "m.kowalska@pol-logistyka.example",
        company: "Pol-Logistyka Sp. z o.o.",
        jobTitle: "Supply Chain Manager",
        street: "ul. Prosta 1",
        zip: "00-001",
        city: "Warszawa",
        country: "PL",
      },
      ref: "ABC12-1",
    });
  });
  test("a rejected token is a configuration error (not retried); network errors are retried", async () => {
    const auth = new PretixProvider({
      baseUrl: "https://p.example",
      organizer: "o",
      event: "e",
      token: "t",
      fetch: async () => ({ status: 401, json: async () => ({}) }),
    });
    await assert.rejects(auth.resolve("x"), (e: unknown) => e instanceof BadgeLookupError && !e.retryable);
    const net = new PretixProvider({
      baseUrl: "https://p.example",
      organizer: "o",
      event: "e",
      token: "t",
      fetch: async () => {
        throw new Error("ECONNRESET");
      },
    });
    await assert.rejects(net.resolve("x"), (e: unknown) => e instanceof BadgeLookupError && e.retryable);
  });
});
// @relation(REQ-F-023, scope=range_end)

// @relation(REQ-F-022, scope=range_start)
describe("configuration and generic HTTP lookup", () => {
  test("config schema: secrets only as secret:<name> references, never env: or inline", () => {
    const base = { provider: "pretix", baseUrl: "https://p.example", organizer: "o", event: "e" };
    assert.equal(BadgeProviderConfig.safeParse({ provider: { ...base, tokenRef: "secret:pretix" } }).success, true);
    assert.equal(
      BadgeProviderConfig.safeParse({ provider: { ...base, tokenRef: "env:POWERSYNC_JWT_SECRET" } }).success,
      false,
      "server env is unreachable",
    );
    assert.equal(BadgeProviderConfig.safeParse({ provider: { ...base, tokenRef: "plain-secret" } }).success, false);
  });
  test("factory: a secret is sent only to the host it was stored for", () => {
    const secrets = (ref: string) => (ref === "secret:pretix" ? { value: "tkn", allowedHost: "p.example" } : undefined);
    assert.equal(
      createProvider(
        {
          provider: "pretix",
          baseUrl: "https://p.example",
          organizer: "o",
          event: "e",
          lookup: "secret",
          tokenRef: "secret:pretix",
        },
        secrets,
      ).kind,
      "pretix",
    );
    assert.throws(
      () =>
        createProvider(
          {
            provider: "pretix",
            baseUrl: "https://attacker.example",
            organizer: "o",
            event: "e",
            lookup: "secret",
            tokenRef: "secret:pretix",
          },
          secrets,
        ),
      /may only be sent to p.example/,
    );
    assert.throws(
      () =>
        createProvider(
          { provider: "http", urlTemplate: "https://attacker.example/{id}", fieldMap: {}, tokenRef: "secret:pretix" },
          secrets,
        ),
      BadgeLookupError,
    );
    assert.throws(
      () =>
        createProvider(
          {
            provider: "pretix",
            baseUrl: "https://p.example",
            organizer: "o",
            event: "e",
            lookup: "secret",
            tokenRef: "secret:missing",
          },
          secrets,
        ),
      /not stored/,
    );
  });
  test("http lookup maps configured JSON paths; 404 is not_found", async () => {
    const p = new HttpLookupProvider({
      urlTemplate: "https://reg.example/badge/{id}",
      fieldMap: { firstName: "person.first", lastName: "person.last", company: "org.name", notAField: "x" },
      fetch: async (url) =>
        url.endsWith("/A%2F1")
          ? {
              status: 200,
              json: async () => ({
                person: { first: "Lena", last: "Hoffmann" },
                org: { name: "Hoffmann Fluidtechnik" },
              }),
            }
          : { status: 404, json: async () => ({}) },
    });
    assert.deepEqual(await p.resolve("A/1"), {
      status: "resolved",
      visitor: { fields: { firstName: "Lena", lastName: "Hoffmann", company: "Hoffmann Fluidtechnik" } },
    });
    assert.deepEqual(await p.resolve("nope"), { status: "not_found" });
  });
});
// @relation(REQ-F-022, scope=range_end)

describe("egress guard (SSRF)", () => {
  test("blocks loopback, private, link-local/metadata, CGNAT, ULA and mapped addresses", () => {
    for (const a of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.5.4",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
    ])
      assert.equal(isBlockedAddress(a), true, a);
    for (const a of ["8.8.8.8", "1.1.1.1", "2a00:1450:4001:80b::200e"]) assert.equal(isBlockedAddress(a), false, a);
  });
  test("a loopback target is refused even with http allowed; redirects are not followed; size is capped", async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits++;
      if (req.url === "/redir") {
        res.writeHead(302, { location: "/secret" });
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        req.url === "/big"
          ? JSON.stringify({ x: "y".repeat(400_000) })
          : JSON.stringify({ SecretAccessKey: "internal" }),
      );
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      await assert.rejects(egressFetch({ allowHttp: true })(`http://127.0.0.1:${port}/x`), EgressRefused);
      await assert.rejects(
        egressFetch({ allowHttp: true })(`http://localhost:${port}/x`),
        EgressRefused,
        "names resolving to loopback are refused too",
      );
      await assert.rejects(egressFetch()(`http://example.com/x`), /scheme/, "https only by default");
      await assert.rejects(egressFetch({ allowHosts: ["pretix.eu"] })("https://evil.example/x"), /allow-list/);
      assert.equal(hits, 0, "nothing reached the internal server");
      const lab = egressFetch({ allowHttp: true, allowPrivate: true, maxBytes: 100_000 });
      const r = await lab(`http://127.0.0.1:${port}/redir`);
      assert.equal(r.status, 302, "a redirect is returned, not followed");
      await assert.rejects(lab(`http://127.0.0.1:${port}/big`), /larger than/);
    } finally {
      srv.close();
    }
  });
  test("provider answers are sanitised: no raw JSON objects, control characters or bogus e-mails reach a lead", () => {
    assert.deepEqual(
      sanitizeFields({
        company: { nested: "x" },
        lastName: "Ok\u0000Name",
        email: "not-an-email",
        website: "javascript:alert(1)",
        city: "x".repeat(500),
      }),
      { lastName: "Ok Name", city: "x".repeat(200) },
    );
  });
});

describe("ReDoS: admin patterns", () => {
  test("the server-side decode is time-limited even for a slow pattern that passes the checks", () => {
    const t0 = performance.now();
    assert.throws(() => decodeBadgeGuarded("a".repeat(600) + "!", [{ regex: "a*a*a*a*b" }]), PatternTimeout);
    assert.ok(performance.now() - t0 < 500, "bounded by the timeout");
    assert.equal(decodeBadgeGuarded("HM27|A-1|VIS", [{ regex: "HM27\\|([A-Z]-\\d+)\\|\\w+" }]).kind, "badge_id");
  });
});
