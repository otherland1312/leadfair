// @relation(US-125-AC1, US-125-AC2, scope=file)
// unit: the shared avatar model: initials stay the fallback (no photo, a photo that failed
// to load, a malformed ref), the cached file wins over the URL (offline), sizes are token steps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AVATAR_SPACE, avatarFace, memberInitials, readPhoto } from "./avatar.ts";
import { tokens } from "../dist/tokens.ts";

const sha = "c".repeat(64);
const photo = { url: `/photo/m/t/u.${sha}.jpg?e=1&s=x`, sha };

// @relation(US-125-AC1, scope=range_start)
test("without a photo the initials stay: names, single names, e-mail logins", () => {
  assert.deepEqual(avatarFace({ name: "Jonas Weber" }), { kind: "initials", text: "JW" });
  assert.deepEqual(avatarFace({ name: "Mia", photo: null }), { kind: "initials", text: "MI" });
  assert.equal(memberInitials("anna.becker@kessler.example"), "AB");
  assert.equal(memberInitials("booth@demo.test"), "BO");
  assert.equal(memberInitials("  "), "?");
});
// @relation(US-125-AC1, scope=range_end)

// @relation(US-125-AC2, scope=range_start)
test("photo first: the offline cached file wins over the signed URL; a failed load falls back to initials", () => {
  assert.deepEqual(avatarFace({ name: "Jonas Weber", photo }), { kind: "photo", uri: photo.url });
  assert.deepEqual(avatarFace({ name: "Jonas Weber", photo, localUri: "file:///cache/photos/c.jpg" }), {
    kind: "photo",
    uri: "file:///cache/photos/c.jpg",
  });
  assert.deepEqual(avatarFace({ name: "Jonas Weber", photo, localUri: "file:///x.jpg", failed: true }), {
    kind: "initials",
    text: "JW",
  });
});
// @relation(US-125-AC2, scope=range_end)

// @relation(US-125-AC2, scope=range_start)
test("photo refs are read strictly (malformed = initials); sizes are token space steps", () => {
  assert.deepEqual(readPhoto(photo), photo);
  assert.deepEqual(readPhoto({ url: `http://10.0.2.2:8901/photo/m/t/u.${sha}.jpg?e=1&s=x`, sha })?.sha, sha);
  for (const bad of [
    null,
    "x",
    { url: photo.url },
    { url: photo.url, sha: "short" },
    { url: "javascript:alert(1)", sha },
    { url: "https://evil.example/p.jpg", sha },
  ])
    assert.equal(readPhoto(bad), null);
  for (const [size, step] of Object.entries(AVATAR_SPACE))
    assert.ok(String(step) in tokens.space, `${size}: space.${step} exists`);
});
// @relation(US-125-AC2, scope=range_end)
