// SPEC-20 token verification (security tests: token tampering, issuer/audience, alg confusion,
// expiry) for the Zitadel OIDC provider against a local JWKS, plus dev provider and API key format.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { DevAuthProvider, ZitadelOidcProvider, amrHasMfa } from "./providers.ts";
import { newApiKey, parseApiKey } from "./apikeys.ts";

const ISS = "https://auth.example.eu";
async function setup() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const provider = new ZitadelOidcProvider({
    issuer: ISS,
    audience: "leadfair-api",
    jwks: createLocalJWKSet({ keys: [jwk] }),
  });
  const sign = (claims: Record<string, unknown>, o: { iss?: string; aud?: string; exp?: string } = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(o.iss ?? ISS)
      .setAudience(o.aud ?? "leadfair-api")
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime(o.exp ?? "15m")
      .sign(privateKey);
  return { provider, sign };
}

// @relation(TST-072, REQ-NF-045, scope=range_start)
test("OIDC: valid token maps to identity; MFA read from amr", async () => {
  const { provider, sign } = await setup();
  assert.deepEqual(await provider.verify(await sign({ email: "a@x.eu", amr: ["pwd", "mfa", "otp"] })), {
    issuer: ISS,
    subject: "user-1",
    email: "a@x.eu",
    mfa: true,
  });
  assert.equal((await provider.verify(await sign({ amr: ["pwd"] })))!.mfa, false);
  assert.equal((await provider.verify(await sign({})))!.mfa, false, "no amr = no MFA");
  assert.equal(amrHasMfa(["user"]), true, "passkey (Zitadel amr user) counts as MFA");
});
// @relation(TST-072, REQ-NF-045, scope=range_end)

test("SPEC-20 OIDC rejects wrong issuer, wrong audience, expired, tampered, alg confusion", async () => {
  const { provider, sign } = await setup();
  assert.equal(await provider.verify(await sign({}, { iss: "https://evil.example" })), null);
  assert.equal(await provider.verify(await sign({}, { aud: "other-api" })), null);
  assert.equal(await provider.verify(await sign({}, { exp: "-5m" })), null);
  const good = await sign({ amr: ["pwd"] });
  const [hdr, body, sig] = good.split(".");
  const forged = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), amr: ["mfa"], sub: "admin" }),
  ).toString("base64url");
  assert.equal(await provider.verify(`${hdr}.${forged}.${sig}`), null, "claim tampering breaks the signature");
  const hs = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(ISS)
    .setAudience("leadfair-api")
    .setSubject("x")
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode("k".repeat(40)));
  assert.equal(await provider.verify(hs), null);
  assert.equal(await provider.verify(`${Buffer.from('{"alg":"none"}').toString("base64url")}.${body}.`), null);
});

test("SPEC-20 dev provider: round trip, refuses production", async () => {
  const dev = new DevAuthProvider("s".repeat(40));
  const id = await dev.verify(await dev.issue("Owner@Demo.test", { mfa: false }));
  assert.deepEqual(id, {
    issuer: "urn:leadfair:dev",
    subject: "owner@demo.test",
    email: "owner@demo.test",
    mfa: false,
  });
  assert.equal(await new DevAuthProvider("t".repeat(40)).verify(await dev.issue("a@b.c")), null, "other secret");
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => new DevAuthProvider("s".repeat(40)), /production/);
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test("SPEC-20 API keys: only the hash is derived; format is strict", () => {
  const k = newApiKey();
  assert.deepEqual(parseApiKey(k.key), { id: k.id, secretHash: k.secretHash });
  // the secret is base64url and may itself contain "_"; split("_")[2] then returned a
  // fragment of 1-2 characters that the hex hash sometimes contained (random failure). Slice instead.
  const secret = k.key.slice("lfk_".length + 32 + 1);
  assert.equal(secret.length, 43);
  assert.ok(!k.secretHash.includes(secret));
  assert.equal(parseApiKey(k.key.slice(0, -1)), null);
  assert.equal(parseApiKey("lfk_zz"), null);
});
