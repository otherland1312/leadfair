// Verified https sign-in links map onto the sign-in screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { signInPathOf } from "./app-links.ts";

const tok = (k: string) => `lf${k}_${"a1".repeat(16)}_${"A".repeat(43)}`;

// @relation(US-122, scope=range_start)
test("invite, join and e-mail links open the sign-in screen with their token", () => {
  assert.equal(signInPathOf(`https://app.leadfair.example/i/${tok("i")}`), `/login?invite=${tok("i")}`);
  assert.equal(signInPathOf(`/j/${tok("j")}`), `/login?join=${tok("j")}`);
  assert.equal(signInPathOf(`https://app.leadfair.example/l/${tok("l")}?l=de`), `/login?link=${tok("l")}`);
});
// @relation(US-122, scope=range_end)

test("other paths and malformed or mismatched tokens pass through", () => {
  assert.equal(signInPathOf("/scan"), null);
  assert.equal(signInPathOf("leadfair://login?invite=x"), null);
  assert.equal(signInPathOf(`/i/${tok("j")}`), null, "a join token under /i/ is not an invite");
  assert.equal(signInPathOf("/i/lfi_short"), null);
  assert.equal(signInPathOf(`/i/${tok("i")}/extra`), null);
});

// @relation(US-122, scope=range_start)
test("the app's own scheme opens a sign-in link in host form and in path form", () => {
  assert.equal(signInPathOf(`leadfair://l/${tok("l")}`), `/login?link=${tok("l")}`);
  assert.equal(signInPathOf(`leadfair:///l/${tok("l")}`), `/login?link=${tok("l")}`);
  assert.equal(signInPathOf(`leadfair://i/${tok("i")}`), `/login?invite=${tok("i")}`);
  assert.equal(signInPathOf(`leadfair://j/${tok("j")}?x=1`), `/login?join=${tok("j")}`);
  assert.equal(
    signInPathOf("leadfair://l/lfl_short"),
    null,
    "a malformed token in host form passes through (and lands on 'link not valid')",
  );
  assert.equal(signInPathOf("leadfair://scan?fxmode=card"), null, "other app routes are untouched");
});
// @relation(US-122, scope=range_end)
