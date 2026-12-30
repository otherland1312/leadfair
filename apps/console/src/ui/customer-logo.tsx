// @relation(US-124, scope=file)
// Customer branding in the console: the workspace's own logo in the sidebar and on the sign-in steps
// after the workspace is known, with a small "via leadfair" mark; the accent colour applied per theme only where it
// passes the token contrast pairs (@leadfair/design-tokens/accent, the same gate as the API and the phone).
// The logo follows the theme: the dark variant on dark themes, or the light logo on a white plate when there is none.
import { useEffect, useState } from "react";
import { themeModes, type ThemeMode } from "@leadfair/design-tokens";
import { accentFor, isDarkMode } from "@leadfair/design-tokens/accent";
import { Logo } from "./logo.tsx";

export interface LogoFile {
  url: string;
  type: string;
  width: number;
  height: number;
}
export interface BrandLogo {
  light: LogoFile & { png: LogoFile };
  dark: (LogoFile & { png: LogoFile }) | null;
  version: number;
}
export interface WorkspaceBrand {
  logo: BrandLogo | null;
  accent: {
    color: string;
    themes: Record<
      string,
      { ok: boolean; failures: { fg: string; bg: string; level: string; ratio: number; min: number }[] }
    >;
  } | null;
}

const mq = (q: string) => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(q) : null);
/** The theme the console shows now: data-theme on <html>, else the OS (more contrast, dark, light). */
export function effectiveTheme(): ThemeMode {
  const forced = typeof document !== "undefined" ? document.documentElement.getAttribute("data-theme") : null;
  if (forced && (themeModes as readonly string[]).includes(forced)) return forced as ThemeMode;
  if (mq("(prefers-contrast: more)")?.matches) return "contrast";
  return mq("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}
export function useEffectiveTheme(): ThemeMode {
  const [m, setM] = useState<ThemeMode>(effectiveTheme);
  useEffect(() => {
    const on = () => setM(effectiveTheme());
    const obs = typeof MutationObserver !== "undefined" ? new MutationObserver(on) : null;
    obs?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const qs = [mq("(prefers-color-scheme: dark)"), mq("(prefers-contrast: more)")];
    for (const q of qs) q?.addEventListener?.("change", on);
    return () => {
      obs?.disconnect();
      for (const q of qs) q?.removeEventListener?.("change", on);
    };
  }, []);
  return m;
}

const ACCENT_VARS = ["--lc-color-accent", "--lc-color-visitor-accent", "--lc-color-on-accent"] as const;
/** Sets the accent CSS variables on <html> for the current theme when the colour passes there; clears them otherwise. */
export function useCustomerAccent(color: string | null | undefined): void {
  const mode = useEffectiveTheme();
  useEffect(() => {
    const root = document.documentElement.style;
    const r = color ? accentFor(mode, color) : null;
    if (r?.ok && r.colors) {
      root.setProperty(ACCENT_VARS[0], r.colors.accent);
      root.setProperty(ACCENT_VARS[1], r.colors.visitorAccent);
      root.setProperty(ACCENT_VARS[2], r.colors.onAccent);
    } else for (const v of ACCENT_VARS) root.removeProperty(v);
    return () => {
      for (const v of ACCENT_VARS) root.removeProperty(v);
    };
  }, [color, mode]);
}

/** Which file to show in a theme: the dark variant on dark themes; else the light one (on a plate when dark). */
export function logoForTheme(logo: BrandLogo, mode: ThemeMode): { file: LogoFile; plate: boolean } {
  if (isDarkMode(mode)) return logo.dark ? { file: logo.dark, plate: false } : { file: logo.light, plate: true };
  return { file: logo.light, plate: false };
}

/** The small "via leadfair" mark next to a customer logo. */
export function ViaLeadfair({ label }: { label: string }) {
  return (
    <span className="via-leadfair" data-testid="via-leadfair">
      <Logo kind="mark" label="" className="via-mark" />
      <span>{label}</span>
    </span>
  );
}

/**
 * The customer logo (img, alt = company name) with "via leadfair", or the leadfair lockup when the workspace has no
 * logo. `mode` forces a theme (the preview); otherwise the current one.
 */
export function CustomerLogo({
  brand,
  company,
  size,
  viaLabel,
  appName,
  mode,
  testId = "customer-logo",
}: {
  brand: WorkspaceBrand | null | undefined;
  company: string;
  size: "sidebar" | "auth" | "preview";
  viaLabel: string;
  appName: string;
  mode?: ThemeMode;
  testId?: string;
}) {
  const current = useEffectiveTheme();
  const logo = brand?.logo;
  if (!logo) return <Logo label={appName} className={size === "auth" ? "auth-logo" : undefined} />;
  const { file, plate } = logoForTheme(logo, mode ?? current);
  return (
    <span className={`cust-brand cust-${size}`}>
      <span className={`cust-logo-box ${plate ? "cust-plate" : ""}`}>
        <img
          className="cust-logo"
          src={file.url}
          alt={company}
          width={file.width}
          height={file.height}
          data-testid={testId}
        />
      </span>
      <ViaLeadfair label={viaLabel} />
    </span>
  );
}
