// Local Zitadel (docker compose --profile idp): create a machine user that gets JWT access tokens
// (client credentials) and print one. Uses the bootstrap PAT in .zitadel/admin.pat.
//   node tools/zitadel/machine-token.ts [username]
import { readFileSync } from "node:fs";

const issuer = process.env.OIDC_ISSUER ?? "http://localhost:8080";
const pat = readFileSync(new URL("../../.zitadel/admin.pat", import.meta.url), "utf8").trim();
const user = process.argv[2] ?? `lc-machine-${Date.now()}`;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(issuer + path, {
    method,
    headers: { authorization: `Bearer ${pat}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`);
  return j;
};
const m = await api("POST", "/management/v1/users/machine", {
  userName: user,
  name: user,
  accessTokenType: "ACCESS_TOKEN_TYPE_JWT",
});
const s = await api("PUT", `/management/v1/users/${m.userId}/secret`, {});
const tok = await fetch(`${issuer}/oauth/v2/token`, {
  method: "POST",
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    authorization: `Basic ${Buffer.from(`${encodeURIComponent(s.clientId)}:${encodeURIComponent(s.clientSecret)}`).toString("base64")}`,
  },
  body: new URLSearchParams({ grant_type: "client_credentials", scope: "openid" }),
}).then((r) => r.json());
if (!tok.access_token) throw new Error(JSON.stringify(tok));
console.log(JSON.stringify({ subject: m.userId, accessToken: tok.access_token }));
