// Console shell: skip link, sidebar navigation (landmark), header with workspace/event/language, routes.
import { useEffect, useState, type ReactNode } from "react";
import { roleAllows, type Action } from "@leadfair/policy";
// the shell revokes the server session before it forgets the token
import { api, signOut } from "./api.ts";
import { useI18n, type Key } from "./i18n/index.tsx";
import { Link, navigate, useLocation } from "./router.tsx";
import { availableIn, resolveRoute } from "./routes.ts";
import { useApp } from "./state.tsx";
import {
  CustomerLogo,
  Icon,
  Loading,
  MemberAvatar,
  NavCount,
  PageHeader,
  useCustomerAccent,
  useNavCounts,
  type NavCountKey,
} from "./ui.tsx";
import { SignIn, AuthCallback, Workspaces } from "./pages/signin.tsx";
import { Wizard } from "./pages/wizard.tsx";
import { Leads } from "./pages/leads.tsx";
import { LeadDetail } from "./pages/lead.tsx";
import { Review } from "./pages/review.tsx";
import { SyncErrors } from "./pages/sync-errors.tsx";
import { Analytics } from "./pages/analytics.tsx";
import { ReportPage } from "./pages/report.tsx";
import { Exports } from "./pages/exports.tsx";
import { EventSettings } from "./pages/event-settings.tsx";
import { Import } from "./pages/import.tsx";
import { Team } from "./pages/team.tsx";
import { Billing } from "./pages/billing.tsx";
import { Privacy } from "./pages/privacy.tsx";
import { Branding } from "./pages/branding.tsx";
import { Profile } from "./pages/profile.tsx";
import { OAuthCallback } from "./pages/oauth-callback.tsx";
import { Owners } from "./pages/owners.tsx";
import { Webhooks } from "./pages/webhooks.tsx";
import { Teams } from "./pages/teams.tsx";
import { KeyAccounts } from "./pages/key-accounts.tsx";
import { IncidentBanner } from "./pages/office.tsx";
import { CONSOLE_THEMES, applyTheme, storedTheme, type ConsoleTheme } from "./ui/theme.ts";

interface NavItem {
  to: string;
  key: Key;
  icon: Parameters<typeof Icon>[0]["name"];
  action: Action;
  /** "needs you" count from GET /api/console/counts (NavCount) */
  count?: NavCountKey;
}
// @relation(US-344, US-352, US-421, US-261, US-124, US-229, scope=range_start)
const NAV: NavItem[] = [
  { to: "/setup", key: "nav.setup", icon: "setup", action: "event.update" },
  { to: "/leads", key: "nav.leads", icon: "list", action: "lead.read" },
  { to: "/review", key: "nav.review", icon: "eye", action: "review.read", count: "review" },
  { to: "/sync-errors", key: "nav.syncErrors", icon: "sync", action: "sync.read", count: "syncErrors" },
  { to: "/owners", key: "own.nav", icon: "team", action: "event.update", count: "needsOwner" },
  { to: "/analytics", key: "nav.analytics", icon: "chart", action: "analytics.read" },
  { to: "/report", key: "report.nav", icon: "download", action: "report.read" },
  { to: "/exports", key: "nav.exports", icon: "download", action: "lead.export" },
  { to: "/webhooks", key: "hook.nav", icon: "arrow", action: "webhook.read" },
  { to: "/teams", key: "teams.nav", icon: "news", action: "teams.manage", count: "teamsBroken" }, // "Microsoft Teams", own icon, next to Webhooks
  { to: "/import", key: "imp.nav", icon: "plus", action: "lead.update" },
  { to: "/events", key: "nav.events", icon: "calendar", action: "event.update" },
  { to: "/team", key: "nav.team", icon: "team", action: "member.read" },
  { to: "/billing", key: "nav.billing", icon: "card", action: "billing.read" },
  { to: "/privacy", key: "nav.privacy", icon: "shield", action: "privacy.manage" },
  { to: "/branding", key: "brand.nav", icon: "flag", action: "event.update" },
  { to: "/key-accounts", key: "keyacc.nav", icon: "team", action: "keyaccount.manage" },
];
// @relation(US-344, US-352, US-421, US-261, US-124, US-229, scope=range_end)

export function App() {
  const { path } = useLocation();
  const { token, me, ready } = useApp();
  if (path === "/auth/callback") return <AuthCallback />;
  if (!ready) return <Loading />;
  if (!token || !me) return <SignIn />;
  if (!me.principal) return <Workspaces />;
  // @relation(US-416-AC2, scope=range_start)
  // Booth roles capture with the phone app; the console refuses them
  if (!roleAllows(me.principal.role, "console.access")) return <NoConsole />;
  // @relation(US-416-AC2, scope=range_end)
  return <Shell />;
}

function NoConsole() {
  const { t } = useI18n();
  const { me } = useApp();
  // The workspace is known here: its logo, with "via leadfair"
  const ws = me?.memberships.find((m) => m.tenantId === me.principal?.tenantId);
  return (
    <main className="auth-page" id="main">
      <div className="auth-card" data-testid="no-console">
        {ws?.brand?.logo ? (
          <div className="brand">
            <CustomerLogo
              brand={ws.brand}
              company={ws.tenantName ?? ""}
              size="auth"
              viaLabel={t("brand.via")}
              appName={t("app.name")}
            />
          </div>
        ) : null}
        <h1>{t("gate.title")}</h1>
        <p>{t("gate.body")}</p>
        <button
          className="btn btn-secondary"
          onClick={() =>
            void api("POST", "/api/auth/sign-out", {})
              .catch(() => {})
              .finally(() => signOut())
          }
        >
          {t("app.signOut")}
        </button>
      </div>
    </main>
  );
}

function Shell() {
  const { path } = useLocation();
  const { t, lang, setLang } = useI18n();
  const { me, can, edition, events, eventId, setEventId } = useApp();
  const visible = NAV.filter((n) => can(n.action) && availableIn(n.to, edition));
  // pages announce a decision ("lc:counts"), the nav counts follow at once
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const on = () => setTick((x) => x + 1);
    window.addEventListener("lc:counts", on);
    return () => window.removeEventListener("lc:counts", on);
  }, []);
  const counts = useNavCounts(eventId, `${path}#${tick}`);
  // The branding page announces a changed logo or accent; the sidebar follows
  const { refresh } = useApp();
  useEffect(() => {
    const on = () => void refresh();
    window.addEventListener("lc:brand", on);
    return () => window.removeEventListener("lc:brand", on);
  }, [refresh]);
  useEffect(() => {
    if (path === "/" || path === "") navigate(can("event.update") ? "/setup" : "/leads", { replace: true });
  }, [path, can]);
  useEffect(() => {
    document.getElementById("page-title")?.focus({ preventScroll: true });
  }, [path]);
  const role = me!.principal!.role;
  const email = me!.identity?.email ?? me!.identity?.subject ?? "";
  // @relation(US-124, scope=range_start)
  // The workspace's own logo and accent colour (the accent only in themes where it passes)
  const ws = me!.memberships.find((m) => m.tenantId === me!.principal!.tenantId);
  // @relation(US-124, scope=range_end)
  useCustomerAccent(ws?.brand?.accent?.color);
  // @relation(US-125, scope=range_start)
  // The signed-in person's photo for the sidebar; the profile page announces a change
  const [myPhoto, setMyPhoto] = useState<unknown>(null);
  // @relation(US-125, scope=range_end)
  useEffect(() => {
    let live = true;
    const load = () =>
      void api<{ photo: unknown }>("GET", "/api/me/photo")
        .then((r) => live && setMyPhoto(r.photo))
        .catch(() => live && setMyPhoto(null));
    load();
    window.addEventListener("lc:photo", load);
    return () => {
      live = false;
      window.removeEventListener("lc:photo", load);
    };
  }, [me?.principal?.tenantId]);
  return (
    <div className="shell">
      <a className="skip" href="#main">
        {t("app.skip")}
      </a>
      <aside className="sidebar">
        <div className="sidebar-inner">
          <div className="brand">
            <CustomerLogo
              brand={ws?.brand}
              company={ws?.tenantName ?? ""}
              size="sidebar"
              viaLabel={t("brand.via")}
              appName={t("app.name")}
              testId="sidebar-customer-logo"
            />
          </div>
          <nav aria-label={t("app.nav")}>
            <ul className="nav">
              {visible.map((n) => {
                const active = path === n.to || path.startsWith(`${n.to}/`);
                return (
                  <li key={n.to}>
                    <Link
                      to={n.to}
                      className={`nav-item ${active ? "active" : ""}`}
                      aria-current={active ? "page" : undefined}
                    >
                      <Icon name={n.icon} />
                      <span>{t(n.key)}</span>
                      {n.count ? <NavCount count={counts[n.count]} /> : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className="sidebar-foot">
            {/* own photo (or initials); the profile page sets it */}
            <Link
              to="/profile"
              className="who-link"
              aria-current={path === "/profile" ? "page" : undefined}
              data-testid="sidebar-profile"
            >
              <MemberAvatar name={email} photo={myPhoto} testId="sidebar-avatar" />
              <div className="who">
                <span className="sr-only">{t("photo.nav")}: </span>
                <strong>{email}</strong>
                <span>{t(`role.${role}` as Key)}</span>
              </div>
            </Link>
          </div>
        </div>
      </aside>
      <div className="main-col">
        <header className="topbar">
          {events.length > 0 && (
            <label className="topbar-field">
              <span>{t("app.event")}</span>
              <select
                className="input select compact"
                value={eventId ?? ""}
                onChange={(e) => setEventId(e.target.value || null)}
              >
                {events.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="topbar-field">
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
          <ThemeSelect />
          <button
            className="btn btn-ghost compact"
            onClick={() =>
              void api("POST", "/api/auth/sign-out", {})
                .catch(() => {})
                .finally(() => signOut())
            }
          >
            {t("app.signOut")}
          </button>
        </header>
        <main id="main" className="main" tabIndex={-1}>
          {can("sync.read") && <IncidentBanner path={path} />}
          {/* a one-line notice on the start page while a Teams channel is paused */}
          {path === (can("event.update") ? "/setup" : "/leads") && counts.teamsBroken ? (
            <div className="incident incident-open" role="status" data-testid="teams-paused-notice">
              <span>{t("teams.pausedNotice", { n: counts.teamsBroken })}</span>
              <Link to="/teams" className="btn btn-secondary compact">
                {t("teams.pausedNotice.open")}
              </Link>
            </div>
          ) : null}
          <Routes path={path} />
        </main>
      </div>
    </div>
  );
}

/** User menu: the same token themes as the phone (System follows the OS). Applied before first paint in main.tsx. */
function ThemeSelect(): ReactNode {
  const { t } = useI18n();
  const [theme, setTheme] = useState<ConsoleTheme>(storedTheme);
  return (
    <label className="topbar-field">
      <span>{t("app.theme")}</span>
      <select
        className="input select compact"
        data-testid="console-theme"
        value={theme}
        onChange={(e) => {
          const v = e.target.value as ConsoleTheme;
          setTheme(v);
          applyTheme(v);
        }}
      >
        {CONSOLE_THEMES.map((m) => (
          <option key={m} value={m}>
            {t(`app.theme.${m}` as Key)}
          </option>
        ))}
      </select>
    </label>
  );
}

function Routes({ path }: { path: string }): ReactNode {
  const { edition } = useApp();
  const r = resolveRoute(path, edition);
  if (r.kind === "start") return <Loading />; // the shell redirects to the start page
  if (r.kind === "notFound") return <NotFound />;
  switch (r.route) {
    case "/setup":
      return <Wizard />;
    case "/leads":
      return <Leads />;
    case "/leads/:id":
      return <LeadDetail id={r.params.id!} />;
    case "/review":
      return <Review />;
    case "/sync-errors":
      return <SyncErrors />;
    case "/analytics":
      return <Analytics />;
    case "/report":
      return <ReportPage />;
    case "/exports":
      return <Exports />;
    case "/owners":
      return <Owners />;
    case "/webhooks":
      return <Webhooks />;
    case "/teams":
      return <Teams />;
    case "/events":
      return <EventSettings />;
    case "/import":
      return <Import />; // organiser export import (linked from Badges / Event settings)
    case "/team":
      return <Team />;
    case "/billing":
      return <Billing />;
    case "/privacy":
      return <Privacy />;
    case "/branding":
      return <Branding />;
    case "/key-accounts":
      return <KeyAccounts />;
    case "/profile":
      return <Profile />;
    case "/integrations/callback":
      return <OAuthCallback />;
  }
}

/** A mistyped or outdated console URL: say so and offer the way back to the start page. */
function NotFound(): ReactNode {
  const { t } = useI18n();
  return (
    <>
      <PageHeader title={t("app.notFound.title")} sub={t("app.notFound.body")} />
      <Link to="/" className="btn btn-primary">
        {t("app.notFound.home")}
      </Link>
    </>
  );
}
