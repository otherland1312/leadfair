// The dev/test MockExtractor answers a text-only request (device OCR sent ahead of the image) from the
// text, so emulator runs show the card's own name; with an image it keeps its fixed demo answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MockExtractor } from "./index.ts";

// @relation(US-203, scope=range_start)
test("mock extraction from OCR text: name, company, e-mail from the text; image path unchanged", async () => {
  const m = new MockExtractor(0);
  const full = await m.extract({
    ocrText: "Dr. Emily Wilson\nBusiness Development Manager\nThames Systems Ltd\nE wilson@thames-systems.example",
  });
  assert.deepEqual(
    [full.fields.firstName, full.fields.lastName, full.fields.company, full.fields.email],
    ["Emily", "Wilson", "Thames Systems Ltd", "wilson@thames-systems.example"],
  );
  const r = await m.extract({ ocrText: "Anna Becker\nKessler Antriebe GmbH" });
  assert.deepEqual(
    [r.fields.firstName, r.fields.lastName, r.fields.company],
    ["Anna", "Becker", "Kessler Antriebe GmbH"],
  );
  assert.deepEqual(r.extras.emails, []);
  const img = await m.extract({ image: { mediaType: "image/jpeg", base64: "AAAA" }, ocrText: "Anna Becker" });
  assert.equal(img.fields.lastName, "Mustermann");
});
// @relation(US-203, scope=range_end)
