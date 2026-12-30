// @relation(US-125-AC2, scope=file)
// unit: the phone's photo index (by user id, login label, unique display name), the download URL,
// and which cached files go when a colleague's photo was replaced or removed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PhotoIndex, photoDownloadUrl, photoFileName, replacedShas } from "./model.ts";

const sha = (c: string) => c.repeat(64);
const ph = (c: string) => ({ url: `/photo/m/t/u.${sha(c)}.jpg?e=1&s=x`, sha: sha(c) });

// @relation(US-125-AC2, scope=range_start)
test("the index finds a colleague's photo by user id, by login label and by a unique display name; malformed refs are no photo", () => {
  const ix = new PhotoIndex([
    { userId: "u1", displayName: "Jonas Weber", label: "Jonas@Kessler.de", photo: ph("a") },
    { userId: "u2", displayName: "Mia Klein", label: "mia@kessler.de", photo: null },
    { userId: "u3", displayName: "Max Muster", label: "max1@kessler.de", photo: ph("b") },
    { userId: "u4", displayName: "Max Muster", label: "max2@kessler.de", photo: ph("c") },
    {
      userId: "u5",
      displayName: "Bad",
      label: "bad@kessler.de",
      photo: { url: "https://evil.example/x.jpg", sha: sha("d") },
    },
  ]);
  assert.equal(ix.get({ userId: "u1" })?.sha, sha("a"));
  assert.equal(ix.get({ label: "jonas@kessler.de" })?.sha, sha("a"));
  assert.equal(ix.get({ name: "jonas weber" })?.sha, sha("a"));
  assert.equal(ix.get({ userId: "u2" }), null, "no photo: initials");
  assert.equal(ix.get({ name: "Max Muster" }), null, "an ambiguous name never picks someone's photo");
  assert.equal(ix.get({ label: "max2@kessler.de" })?.sha, sha("c"));
  assert.equal(ix.get({ userId: "u5" }), null, "a foreign URL is refused");
  assert.equal(ix.get({ userId: "nobody", label: "x@y.z" }), null);
});
// @relation(US-125-AC2, scope=range_end)

// @relation(US-125-AC2, scope=range_start)
test("offline cache: one file per sha; the download URL resolves the signed path against the API base", () => {
  assert.equal(photoFileName(sha("a")), `${sha("a")}.jpg`);
  assert.equal(photoDownloadUrl("http://10.0.2.2:8901/", ph("a")), `http://10.0.2.2:8901${ph("a").url}`);
  assert.equal(photoDownloadUrl("http://x", { url: "file:///etc/passwd", sha: sha("a") }), null);
});
// @relation(US-125-AC2, scope=range_end)

// @relation(US-125-AC4, scope=range_start)
test("a replaced or removed photo is deleted from the phone at the next refresh; unchanged and shared files stay", () => {
  const prev = new Map([
    ["u1", sha("a")],
    ["u2", sha("b")],
    ["u3", sha("c")],
    ["u4", null],
  ]);
  const next = new Map<string, string | null>([
    ["u1", sha("a")],
    ["u2", sha("e")],
    ["u3", null],
    ["u4", sha("f")],
  ]);
  assert.deepEqual(replacedShas(prev, next).sort(), [sha("b"), sha("c")].sort());
  // a member missing from this event's list keeps their file (another event's strip may show them)
  assert.deepEqual(replacedShas(new Map([["u9", sha("a")]]), new Map()), []);
});
// @relation(US-125-AC4, scope=range_end)
