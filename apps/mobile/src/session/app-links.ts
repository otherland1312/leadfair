// Android App Links / universal links for the sign-in pages.
// A verified https link `https://<host>/i/<lfi_…>` (invite), `/j/<lfj_…>` (join QR), `/l/<lfl_…>` (e-mail
// link) opens the app directly, and so do `leadfair://l/<token>` and `leadfair:///l/<token>`; this maps it onto the sign-in screen exactly like the `leadfair://login?…`
// button of the landing page. Anything else passes through unchanged. The token shape is the server's
// (`apps/api/src/auth/routes.ts` landing pages). Pure, so it is unit-tested without the router.
const KIND = { i: "invite", j: "join", l: "link" } as const;
const TOKEN = /^lf[ijl]_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/;

export function signInPathOf(path: string): string | null {
  let p = path;
  try {
    // a full URL (https://host/i/…) or a bare path (/i/…)
    if (/^https?:\/\//i.test(p)) p = new URL(p).pathname;
    else {
      // the app's own scheme: `leadfair://l/<token>` (host form: "l" is the host) and `leadfair:///l/<token>`
      const own = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/i.exec(p);
      if (own) p = own[1] ? `/${own[1]}${own[2]}` : own[2] || "/";
    }
  } catch {
    return null;
  }
  const m = /^\/?([ijl])\/([^/?#]+)\/?$/.exec(p.split(/[?#]/)[0] ?? "");
  if (!m) return null;
  const kind = KIND[m[1] as keyof typeof KIND];
  const token = decodeURIComponent(m[2]!);
  if (!TOKEN.test(token) || token[2] !== m[1]) return null;
  return `/login?${kind}=${encodeURIComponent(token)}`;
}
