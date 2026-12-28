// Console sign-in (SPEC-20): AUTH_MODE=dev -> POST /api/dev/login; oidc -> authorization code flow
// with PKCE (S256) against the configured issuer (Zitadel). The verifier and state live in
// sessionStorage only for the round trip; the callback strips code/state from the URL at once.
import { api, setToken } from "./api.ts";
import { BASE } from "./router.tsx";

export interface AuthConfig {
  mode: "dev" | "oidc";
  issuer: string | null;
  clientId: string | null;
  audience: string | null;
}

export const getAuthConfig = () => api<AuthConfig>("GET", "/api/auth/config");

export async function devLogin(email: string, mfa: boolean) {
  const r = await api<{ token: string }>("POST", "/api/dev/login", { email, mfa });
  setToken(r.token);
}

const b64url = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const PKCE = "lc.console.pkce";

async function discovery(issuer: string) {
  const r = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  if (!r.ok) throw new Error("issuer discovery failed");
  return (await r.json()) as { authorization_endpoint: string; token_endpoint: string };
}

export async function startOidc(cfg: AuthConfig) {
  if (!cfg.issuer || !cfg.clientId) throw new Error("OIDC is not configured (OIDC_ISSUER, OIDC_CONSOLE_CLIENT_ID)");
  const d = await discovery(cfg.issuer);
  const verifier = random(48);
  const state = random(16);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  sessionStorage.setItem(PKCE, JSON.stringify({ verifier, state, at: Date.now() }));
  const u = new URL(d.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: `${location.origin}${BASE}/auth/callback`,
    scope: "openid email profile",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(cfg.audience ? { audience: cfg.audience } : {}),
  }).toString();
  location.assign(u.toString());
}

export async function finishOidc(cfg: AuthConfig) {
  const q = new URLSearchParams(location.search);
  const code = q.get("code");
  const state = q.get("state");
  history.replaceState(null, "", `${BASE}/auth/callback`);
  const saved = JSON.parse(sessionStorage.getItem(PKCE) ?? "null") as {
    verifier: string;
    state: string;
    at: number;
  } | null;
  sessionStorage.removeItem(PKCE);
  if (!code || !state || !saved || saved.state !== state || Date.now() - saved.at > 10 * 60_000)
    throw new Error("state mismatch or expired");
  if (!cfg.issuer || !cfg.clientId) throw new Error("OIDC is not configured");
  const d = await discovery(cfg.issuer);
  const r = await fetch(d.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${location.origin}${BASE}/auth/callback`,
      client_id: cfg.clientId,
      code_verifier: saved.verifier,
    }).toString(),
  });
  if (!r.ok) throw new Error(`token exchange failed (${r.status})`);
  const tok = (await r.json()) as { access_token?: string };
  if (!tok.access_token) throw new Error("no access token");
  setToken(tok.access_token);
}
