// @relation(US-210, scope=file)
// D36: the phone's customer label rules and the offline top-account cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountLine,
  cacheSummary,
  toastAccountText,
  cacheValid,
  firstWord,
  normCompany,
  orgDomain,
  parseCache,
  searchCache,
  shortOwner,
  shouldRefresh,
  shouldSetCustomerType,
  type AccountCache,
} from "./model.ts";

const now = Date.parse("2026-12-01T18:00:00Z");
const cache: AccountCache = {
  eventId: "e1",
  fetchedAt: "2026-12-01T17:00:00Z",
  validUntil: "2026-12-04T23:00:00Z",
  accounts: [
    { name: "Müller Hydraulik GmbH", domain: "mueller-hydraulik.de", ownerName: "Jonas Weber" },
    { name: "Gmail Pseudo Corp", domain: "gmail.com", ownerName: "Petra Schulz" },
    ...Array.from({ length: 250 }, (_, i) => ({ name: `Bulk ${i} AG`, domain: `bulk${i}.example`, ownerName: null })),
  ],
};

// @relation(US-210-AC2, scope=range_start)
test("offline, the cached top accounts are searched by organisation domain, then by normalised company name", () => {
  assert.deepEqual(searchCache(cache, { email: "k@mueller-hydraulik.de" }), {
    accountName: "Müller Hydraulik GmbH",
    ownerName: "Jonas Weber",
    from: "cache",
    possible: false,
  });
  // the name alone is only a question ("Possible customer: X?"), without the owner
  assert.deepEqual(searchCache(cache, { company: "MÜLLER HYDRAULIK" }), {
    accountName: "Müller Hydraulik GmbH",
    ownerName: null,
    from: "cache",
    possible: true,
  });
  assert.equal(searchCache(cache, { company: "Bulk 249 AG" })?.accountName, "Bulk 249 AG");
  assert.equal(searchCache(cache, { company: "Müller Logistik" }), null);
  assert.equal(searchCache(null, { company: "Müller Hydraulik GmbH" }), null);
});
// @relation(US-210-AC2, scope=range_end)

// @relation(US-210-AC4, scope=range_start)
test("a free-mail domain never matches by domain alone", () => {
  assert.equal(orgDomain({ email: "visitor@gmail.com" }), "");
  assert.equal(searchCache(cache, { email: "visitor@gmail.com" }), null);
  assert.equal(orgDomain({ email: "a@web.de", website: "https://www.firma.de/x" }), "firma.de");
  assert.equal(normCompany("Müller Hydraulik GmbH & Co. KG"), "mueller hydraulik", "the server's fold (ue, ss)");
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC4, scope=range_start)
test("offline the same umlaut rule as the server: 'Mueller' finds 'Müller', 'Weiss' finds 'Weiß'", () => {
  const c: AccountCache = {
    ...cache,
    accounts: [...cache.accounts, { name: "Weiß Technik GmbH", domain: null, ownerName: "Petra Schulz" }],
  };
  assert.equal(searchCache(c, { company: "Mueller Hydraulik GmbH" })?.accountName, "Müller Hydraulik GmbH");
  assert.equal(searchCache(c, { company: "Weiss Technik" })?.accountName, "Weiß Technik GmbH");
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC4, scope=range_start)
test("several same-named accounts in the cache: no label at all (never an automatic pick)", () => {
  const c: AccountCache = {
    ...cache,
    accounts: [
      { name: "Schmidt GmbH", domain: "schmidt-a.de", ownerName: "Anton" },
      { name: "Schmidt GmbH", domain: "schmidt-b.de", ownerName: "Berta" },
    ],
  };
  assert.equal(searchCache(c, { company: "Schmidt GmbH" }), null);
  assert.equal(
    searchCache(c, { company: "Schmidt GmbH", email: "x@schmidt-b.de" })?.ownerName,
    "Berta",
    "the domain decides",
  );
});
// @relation(US-210-AC4, scope=range_end)

// @relation(US-210-AC3, scope=range_start)
test("an anchored match sets the contact type 'customer' on the phone when nobody chose one; a possible one does not", () => {
  assert.equal(shouldSetCustomerType({ possible: false }, null), true);
  assert.equal(shouldSetCustomerType({ possible: false }, "competitor"), false);
  assert.equal(shouldSetCustomerType({ possible: true }, null), false);
  assert.equal(shouldSetCustomerType(null, null), false);
});
// @relation(US-210-AC3, scope=range_end)

// @relation(US-210, US-229, scope=range_start)
test("one customer line: the account, who knows and how; the owner reads it in the first person", () => {
  const tr = (k: string, p?: Record<string, string | number>) => `${k}${p ? JSON.stringify(p) : ""}`;
  assert.equal(
    accountLine(
      {
        accountName: "Müller Hydraulik GmbH",
        ownerName: "Jonas Weber",
        possible: false,
        alert: "notified",
        viewerIsOwner: false,
        capturer: null,
      },
      tr,
    ),
    'keyacc.line.notified{"account":"Müller Hydraulik GmbH","owner":"Jonas Weber"}',
  );
  assert.equal(
    accountLine(
      {
        accountName: "Petra Kunde AG",
        ownerName: "Petra Schulz",
        possible: false,
        alert: "emailed",
        viewerIsOwner: false,
        capturer: null,
      },
      tr,
    ),
    'keyacc.line.emailed{"account":"Petra Kunde AG","owner":"Petra Schulz"}',
  );
  assert.equal(
    accountLine(
      {
        accountName: "Müller Hydraulik GmbH",
        ownerName: "Jonas Weber",
        possible: false,
        alert: null,
        viewerIsOwner: false,
        capturer: null,
      },
      tr,
    ),
    'keyacc.line.customer{"account":"Müller Hydraulik GmbH","owner":"J. Weber"}',
  );
  assert.equal(
    accountLine(
      {
        accountName: "Müller Hydraulik GmbH",
        ownerName: "Jonas Weber",
        possible: false,
        alert: "notified",
        viewerIsOwner: true,
        capturer: "Nadine Kraft",
      },
      tr,
    ),
    'keyacc.line.yours{"account":"Müller Hydraulik GmbH","name":"Nadine"}',
  );
  assert.equal(
    accountLine(
      {
        accountName: "Weber Pumpen AG",
        ownerName: null,
        possible: true,
        alert: null,
        viewerIsOwner: false,
        capturer: null,
      },
      tr,
    ),
    'keyacc.line.possible{"account":"Weber Pumpen AG"}',
  );
  // a card waiting on a paused Teams channel says so, never "knows"
  assert.equal(
    accountLine(
      {
        accountName: "Petra Kunde AG",
        ownerName: "Petra Schulz",
        possible: false,
        alert: "teams_paused",
        viewerIsOwner: false,
        capturer: null,
      },
      tr,
    ),
    'keyacc.line.teamsPaused{"account":"Petra Kunde AG","owner":"Petra Schulz"}',
  );
  assert.equal(firstWord("Nadine Kraft"), "Nadine");
});
// @relation(US-210, US-229, scope=range_end)

// @relation(US-210-AC6, scope=range_start)
test("the cache row says how many customers are on the phone and from when", () => {
  assert.deepEqual(cacheSummary(cache), { count: 252, fetchedAt: "2026-12-01T17:00:00Z" });
  assert.equal(cacheSummary(null), null);
});
// @relation(US-210-AC6, scope=range_end)

// @relation(US-210-AC6, scope=range_start)
test("the cache is refreshed when missing or older than 12 h and is gone after the event ends", () => {
  assert.equal(cacheValid(cache, "e1", now), true);
  assert.equal(cacheValid(cache, "e2", now), false, "another event");
  assert.equal(cacheValid(cache, "e1", Date.parse("2026-12-05T00:00:00Z")), false, "event over");
  assert.equal(shouldRefresh(cache, "e1", now), false);
  assert.equal(shouldRefresh(cache, "e1", now + 13 * 3_600_000), true);
  assert.equal(shouldRefresh(null, "e1", now), true);
  assert.deepEqual(parseCache(JSON.stringify(cache))?.accounts.length, 252);
  assert.equal(parseCache("{broken"), null);
  assert.equal(shortOwner("Jonas Weber"), "J. Weber");
  assert.equal(shortOwner("Jonas"), "Jonas");
  assert.equal(shortOwner(null), null);
});
// @relation(US-210-AC6, scope=range_end)

// @relation(US-210-AC1, scope=range_start)
test("the capture toast names the customer quietly in the colleague-label slot", () => {
  const tr = (k: string, p?: Record<string, string | number>) => `${k}${p ? JSON.stringify(p) : ""}`;
  assert.equal(
    toastAccountText(
      { accountName: "Müller Hydraulik GmbH", ownerName: "Anna Berg", from: "server", possible: false },
      tr,
    ),
    'keyacc.toast.customer{"owner":"Anna"}',
  );
  assert.equal(
    toastAccountText({ accountName: "Weber Pumpen AG", ownerName: null, from: "cache", possible: true }, tr),
    'keyacc.toast.possible{"account":"Weber Pumpen AG"}',
  );
  assert.equal(
    toastAccountText({ accountName: "X", ownerName: null, from: "server", possible: false }, tr),
    "keyacc.toast.customer.noowner",
  );
  assert.equal(toastAccountText(null, tr), null);
});
// @relation(US-210-AC1, scope=range_end)
