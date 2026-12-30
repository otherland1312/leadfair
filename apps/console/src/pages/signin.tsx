// @relation(US-110, US-412, scope=file)
// Sign-in: one field + "Send sign-in link"; "Hosted in the EU (Germany)" before sign-up. The mailed
// link opens /console/#signin=<token> (a fragment: never sent to a server or a log); the page strips it at once,
// redeems it and, for owners / admins without a second factor, holds the session until TOTP is set up or entered
// (the API refuses admin work without MFA anyway). Company login (OIDC + PKCE, Zitadel) stays; the dev login
// exists only when the server runs AUTH_MODE=dev. Also: the OIDC callback and the workspace picker / creation.
import { useEffect, useState, type FormEvent } from "react";
import { api, setTenant, setToken, signOut } from "../api.ts";
import { devLogin, finishOidc, getAuthConfig, startOidc, type AuthConfig } from "../auth.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { navigate } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Check,
  CustomerLogo,
  ErrorNotice,
  Loading,
  Logo,
  Notice,
  TextInput,
  type WorkspaceBrand,
} from "../ui.tsx";

/** `brand`: a step after the workspace is known shows the workspace's logo with "via leadfair" */
function AuthFrame({
  title,
  sub,
  children,
  brand,
}: {
  title: string;
  sub?: string;
  children: React.ReactNode;
  brand?: { brand: WorkspaceBrand | null | undefined; company: string } | null;
}) {
  const { t, lang, setLang } = useI18n();
  useEffect(() => {
    document.title = title.includes(t("app.name")) ? title : `${title} · ${t("app.name")}`;
  }, [title, t]);
  return (
    <div className="auth-page">
      <main className="auth-card" id="main">
        <div className="brand">
          {brand?.brand?.logo ? (
            <CustomerLogo
              brand={brand.brand}
              company={brand.company}
              size="auth"
              viaLabel={t("brand.via")}
              appName={t("app.name")}
              testId="auth-customer-logo"
            />
          ) : (
            <Logo label={t("app.name")} className="auth-logo" />
          )}
        </div>
        <h1 id="page-title">{title}</h1>
        {sub && <p className="page-sub">{sub}</p>}
        <p className="hint" data-testid="eu-statement">
          {t("signin.eu")}
        </p>
        {children}
        <label className="topbar-field auth-lang">
          <span>{t("app.language")}</span>
          <select
            className="input select compact"
            value={lang}
            onChange={(e) => setLang(e.target.value as "en" | "de")}
          >
            <option value="en">English</option>
            <option value="de">Deutsch</option>
          </select>
        </label>
      </main>
    </div>
  );
}

interface MfaState {
  required: boolean;
  enrolled: boolean;
  satisfied: boolean;
  method: "totp" | "idp";
}

/** A call with an explicit bearer (the session is stored only after MFA). */
async function withToken<T>(token: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((j as { error?: string }).error ?? `http_${r.status}`), { body: j });
  return j as T;
}

// @relation(US-412, scope=range_start)
/** TOTP set-up (first time) or code entry; cannot be skipped: the session is stored only after it. */
export function MfaStep({ token, enrolled, onDone }: { token: string; enrolled: boolean; onDone: () => void }) {
  const { t } = useI18n();
  const [enrol, setEnrol] = useState<{ svg: string; secret: string; recoveryCodes: string[] } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (enrolled) return;
    withToken<{ svg: string; secret: string; recoveryCodes: string[] }>(token, "POST", "/api/auth/mfa/enrol").then(
      setEnrol,
      (e: Error) => setErr(e.message),
    );
  }, [token, enrolled]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await withToken(token, "POST", "/api/auth/mfa/verify", { code: code.trim() });
      onDone();
    } catch (x) {
      const b = (x as { body?: { error?: string; until?: string } }).body;
      setErr(
        b?.error === "mfa_locked" && b.until
          ? t("signin.mfaLocked", { time: new Date(b.until).toLocaleTimeString() })
          : t("signin.mfaWrong"),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="stack" data-testid="mfa-step">
      <h2 className="h3">{t("signin.mfaTitle")}</h2>
      <p className="muted">{t("signin.mfaSub")}</p>
      {!enrolled && !enrol && !err && <Loading />}
      {enrol && (
        <>
          <p>{t("signin.mfaScan")}</p>
          <img alt="" width={192} height={192} src={`data:image/svg+xml;base64,${btoa(enrol.svg)}`} />
          <p className="hint">
            <code data-testid="mfa-secret" data-secret={enrol.secret}>
              {t("signin.mfaKey", { key: enrol.secret })}
            </code>
          </p>
          <p className="hint">{t("signin.mfaRecovery")}</p>
          <ul className="plain" data-testid="mfa-recovery">
            {enrol.recoveryCodes.map((c) => (
              <li key={c}>
                <code>{c}</code>
              </li>
            ))}
          </ul>
        </>
      )}
      {enrolled && <p>{t("signin.mfaEnter")}</p>}
      <TextInput
        label={t("signin.mfaCode")}
        hint={t("signin.mfaOrRecovery")}
        autoComplete="one-time-code"
        maxLength={14}
        required
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/[^0-9a-zA-Z-]/g, ""))}
      />
      {err && (
        <Notice tone="danger">
          <p>{err}</p>
        </Notice>
      )}
      <Button variant="primary" type="submit" busy={busy}>
        {t("signin.mfaVerify")}
      </Button>
    </form>
  );
}
// @relation(US-412, scope=range_end)

/** the token of a mailed link in the URL fragment, removed from the address bar at once */
function takeLinkToken(): string | null {
  const m = /[#&]signin=(lfl_[0-9a-f]{32}_[A-Za-z0-9_-]{43})/.exec(location.hash);
  if (!m) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return m[1]!;
}

export function SignIn() {
  const { t, lang } = useI18n();
  const [cfg, setCfg] = useState<AuthConfig | null>(null);
  const [email, setEmail] = useState("");
  const [mfa, setMfa] = useState(true);
  const [busy, setBusy] = useState<"link" | "dev" | "oidc" | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [linkState, setLinkState] = useState<"redeeming" | "used" | "expired" | "invalid" | null>(null);
  const [pending, setPending] = useState<{ token: string; mfa: MfaState } | null>(null);
  const [confirm, setConfirm] = useState<{ token: string; email: string } | null>(null);
  useEffect(() => {
    getAuthConfig().then(setCfg).catch(setErr);
  }, []);
  // the link may arrive while this page is open (a hash change, no reload)
  useEffect(() => {
    // m-2: a link never signs in by itself: it names the account first (a mail scanner opening it uses nothing)
    const onHash = () => {
      const tok = takeLinkToken();
      if (!tok) return;
      fetch("/api/auth/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tok }),
      })
        .then(async (r) => {
          const j = (await r.json().catch(() => ({}))) as { account?: string; expired?: boolean };
          if (!r.ok || !j.account) return setLinkState("invalid");
          if (j.expired) return setLinkState("expired");
          setConfirm({ token: tok, email: j.account });
        })
        .catch(() => setLinkState("invalid"));
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  function redeem(tok: string) {
    setLinkState("redeeming");
    fetch("/api/auth/link/redeem", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: tok }),
    })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          const code = String((j as { error?: string }).error ?? "");
          setLinkState(code === "link_used" ? "used" : code === "link_expired" ? "expired" : "invalid");
          return;
        }
        const out = j as { token: string; mfa: MfaState };
        if (out.mfa.required && !out.mfa.satisfied && out.mfa.method === "totp") {
          setLinkState(null);
          setPending(out);
        } else setToken(out.token);
      })
      .catch(() => setLinkState("invalid"));
  }

  const sendLink = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("link");
    setErr(null);
    try {
      await api("POST", "/api/auth/link", { email: email.trim(), purpose: "console", language: lang });
      setSent(email.trim());
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const dev = async () => {
    setBusy("dev");
    setErr(null);
    try {
      await devLogin(email.trim(), mfa);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const oidc = async () => {
    setBusy("oidc");
    try {
      if (cfg) await startOidc(cfg);
    } catch (x) {
      setErr(x);
      setBusy(null);
    }
  };

  if (pending) {
    return (
      <AuthFrame title={t("signin.title")}>
        <MfaStep token={pending.token} enrolled={pending.mfa.enrolled} onDone={() => setToken(pending.token)} />
      </AuthFrame>
    );
  }
  if (confirm) {
    return (
      <AuthFrame title={t("signin.title")}>
        <div className="stack" data-testid="link-confirm">
          <p>
            <strong>{t("signin.confirmAs", { email: confirm.email })}</strong>
          </p>
          <Button variant="primary" onClick={() => (setConfirm(null), redeem(confirm.token))}>
            {t("signin.continue")}
          </Button>
          <p className="hint">{t("signin.notYou", { email: confirm.email })}</p>
        </div>
      </AuthFrame>
    );
  }
  if (linkState === "redeeming") {
    return (
      <AuthFrame title={t("signin.title")}>
        <p role="status">{t("signin.redeeming")}</p>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={t("signin.title")} sub={t("signin.sub")}>
      {!cfg && !err && <Loading />}
      <ErrorNotice error={err} />
      {linkState && (
        <Notice tone="warning">
          <p>
            {t(
              linkState === "used"
                ? "signin.linkUsed"
                : linkState === "expired"
                  ? "signin.linkExpired"
                  : "signin.linkInvalid",
            )}
          </p>
        </Notice>
      )}
      {sent ? (
        <div className="stack">
          <Notice tone="success">
            <p>{t("signin.linkSent", { email: sent })}</p>
          </Notice>
          <Button variant="ghost" onClick={() => setSent(null)}>
            {t("signin.linkAgain")}
          </Button>
        </div>
      ) : (
        cfg && (
          <form onSubmit={sendLink} className="stack">
            <TextInput
              label={t("signin.email")}
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <Button variant="primary" type="submit" busy={busy === "link"}>
              {t("signin.sendLink")}
            </Button>
            {cfg.mode === "oidc" && (
              <Button type="button" onClick={oidc} busy={busy === "oidc"}>
                {t("signin.oidc")}
              </Button>
            )}
            {cfg.mode === "dev" && (
              <div className="stack">
                <p className="hint">{t("signin.devNote")}</p>
                <Check label={t("signin.mfa")} checked={mfa} onChange={(e) => setMfa(e.target.checked)} />
                <Button type="button" onClick={dev} busy={busy === "dev"}>
                  {t("signin.submit")}
                </Button>
              </div>
            )}
          </form>
        )
      )}
    </AuthFrame>
  );
}

export function AuthCallback() {
  const { t } = useI18n();
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    getAuthConfig()
      .then((c) => finishOidc(c))
      .then(() => navigate("/", { replace: true }))
      .catch((e: Error) => setErr(e.message));
  }, []);
  return (
    <AuthFrame title={t("signin.title")}>
      {err ? (
        <Notice tone="danger">
          <p>{t("signin.failed", { detail: err })}</p>
          <Button onClick={() => (signOut(), navigate("/", { replace: true }))}>{t("app.retry")}</Button>
        </Notice>
      ) : (
        <p role="status">{t("signin.callback")}</p>
      )}
    </AuthFrame>
  );
}

export function Workspaces() {
  const { t } = useI18n();
  const { me, refresh, token } = useApp();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [mfaFor, setMfaFor] = useState<{ tenantId: string; enrolled: boolean } | null>(null);
  const open = async (tenantId: string, fresh: boolean) => {
    setTenant(tenantId);
    await refresh();
    if (fresh) navigate("/setup", { replace: true });
  };
  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ tenant: { id: string } }>("POST", "/api/tenants", { name: name.trim() });
      // @relation(US-412, scope=range_start)
      // The new owner sets up the second factor before the workspace opens
      const s = await api<{ mfa: MfaState }>("GET", "/api/auth/session").catch(() => null);
      // @relation(US-412, scope=range_end)
      if (s && s.mfa.required && !s.mfa.satisfied && s.mfa.method === "totp")
        setMfaFor({ tenantId: r.tenant.id, enrolled: s.mfa.enrolled });
      else await open(r.tenant.id, true);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  if (mfaFor && token) {
    const m = me?.memberships.find((x) => x.tenantId === mfaFor.tenantId);
    return (
      <AuthFrame title={t("ws.title")} brand={m ? { brand: m.brand, company: m.tenantName ?? "" } : null}>
        <MfaStep token={token} enrolled={mfaFor.enrolled} onDone={() => void open(mfaFor.tenantId, true)} />
      </AuthFrame>
    );
  }
  const list = me?.memberships ?? [];
  // with one workspace it is known already: its logo heads the step
  const only = list.length === 1 ? list[0]! : null;
  return (
    <AuthFrame
      title={t("ws.title")}
      sub={list.length ? undefined : t("ws.none")}
      brand={only ? { brand: only.brand, company: only.tenantName ?? "" } : null}
    >
      <ErrorNotice error={err} />
      {list.length > 0 && (
        <ul className="ws-list">
          {list.map((m) => (
            <li key={m.tenantId}>
              <span>
                {m.tenantName ? <strong>{m.tenantName}</strong> : <code>{m.tenantId.slice(0, 8)}</code>} ·{" "}
                {t("ws.role", { role: t(`role.${m.role}` as Key) })}
              </span>
              <Button onClick={() => void open(m.tenantId, false)}>{t("ws.open")}</Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={create} className="stack">
        <TextInput
          label={t("ws.name")}
          required
          maxLength={200}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button variant="primary" type="submit" busy={busy}>
          {busy ? t("ws.creating") : t("ws.create")}
        </Button>
      </form>
      <Button
        variant="ghost"
        onClick={() =>
          void api("POST", "/api/auth/sign-out", {})
            .catch(() => {})
            .finally(() => signOut())
        }
      >
        {t("app.signOut")}
      </Button>
    </AuthFrame>
  );
}
