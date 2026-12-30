import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQr } from "./qr.ts";

// @relation(REQ-F-022, scope=range_start)
test("vCard 3.0 with folding, CELL vs WORK phone and ADR", () => {
  const v = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "N:Mustermann;Erika;;Dr.;",
    "FN:Dr. Erika Mustermann",
    "ORG:Example Maschinenbau GmbH;Einkauf",
    "TITLE:Leiterin Einkauf",
    "TEL;TYPE=WORK,VOICE:+49 511 1234567",
    "TEL;TYPE=CELL:+49 170 1234567",
    "EMAIL;TYPE=INTERNET:erika@example.de",
    "ADR;TYPE=WORK:;;Messeweg 1;Hann",
    " over;;30521;Germany",
    "END:VCARD",
  ].join("\r\n");
  const r = parseQr(v);
  assert.equal(r.kind, "vcard");
  assert.deepEqual(r.kind === "vcard" && r.fields, {
    lastName: "Mustermann",
    firstName: "Erika",
    company: "Example Maschinenbau GmbH",
    jobTitle: "Leiterin Einkauf",
    phone: "+49 511 1234567",
    mobile: "+49 170 1234567",
    email: "erika@example.de",
    street: "Messeweg 1",
    city: "Hannover",
    zip: "30521",
    country: "Germany",
  });
});
// @relation(REQ-F-022, scope=range_end)

// @relation(REQ-F-022, scope=range_start)
test("MeCard", () => {
  const r = parseQr("MECARD:N:Doe,John;TEL:+1234;EMAIL:john@doe.com;ORG:Doe Inc;;");
  assert.deepEqual(r.kind === "mecard" && r.fields, {
    lastName: "Doe",
    firstName: "John",
    phone: "+1234",
    email: "john@doe.com",
    company: "Doe Inc",
  });
});
// @relation(REQ-F-022, scope=range_end)

// @relation(REQ-F-022, scope=range_start)
test("unknown payload (badge ID) is kept raw for a provider adapter", () => {
  assert.deepEqual(parseQr("HM27-0042-7781"), { kind: "unknown", raw: "HM27-0042-7781" });
});
// @relation(REQ-F-022, scope=range_end)
