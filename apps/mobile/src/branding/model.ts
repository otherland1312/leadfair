// @relation(US-124, scope=range_start)
// Customer branding on the phone, pure part (no React Native: unit-tested under node). The event row
// carries the effective branding as JSON text (sync contract 1.5, `events.branding`): the company name, the PNG shas
// of the light and the optional dark logo, and the accent colour. The phone downloads each PNG once (the sha is the
// version) and shows it from its own storage, so it works offline; without a file the leadfair logo stays.
export interface Branding {
  name: string | null;
  light: string | null;
  dark: string | null;
  accent: string | null;
}
// @relation(US-124, scope=range_end)
const SHA = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The synced JSON, checked field by field; anything malformed counts as absent. */
export function parseBranding(raw: string | null | undefined): Branding | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const sha = (x: unknown) => (typeof x === "string" && SHA.test(x) ? x : null);
  const b: Branding = {
    name: typeof o.name === "string" ? o.name.slice(0, 200) : null,
    light: sha(o.light),
    dark: sha(o.dark),
    accent: typeof o.accent === "string" && /^#[0-9A-Fa-f]{6}$/.test(o.accent) ? o.accent.toUpperCase() : null,
  };
  return b.light || b.accent ? b : null;
}

/** The file to show: the dark variant on a dark theme, else the light logo (on a white plate when the theme is dark). */
export function logoChoice(b: Branding | null, dark: boolean): { sha: string; plate: boolean } | null {
  if (!b?.light) return null;
  if (dark) return b.dark ? { sha: b.dark, plate: false } : { sha: b.light, plate: true };
  return { sha: b.light, plate: false };
}

/** Every file of the branding (both variants are cached, so a theme switch offline still has its logo). */
export const brandShas = (b: Branding | null): string[] => (b ? [b.light, b.dark].filter((x): x is string => !!x) : []);

/** The public, tenant-scoped URL of a logo PNG (the same for every phone: no per-device query). */
export function brandFileUrl(apiBase: string, tenantId: string, sha: string): string | null {
  if (!UUID.test(tenantId) || !SHA.test(sha)) return null;
  return `${apiBase.replace(/\/+$/, "")}/brand/c/${tenantId.toLowerCase()}/${sha}.png`;
}

export const cacheFileName = (sha: string) => `${sha}.png`;
/** Cached files no longer referenced (an old logo version): removed after a new one is in place. */
export const staleFiles = (names: string[], keep: string[]) =>
  names.filter((n) => /^[0-9a-f]{64}\.(png|part)$/.test(n) && !keep.includes(n.replace(/\.(png|part)$/, "")));

/** Fit a w x h image into a box (contain): the logo never exceeds the header's height nor its share of the width. */
export function fitBox(w: number, h: number, maxW: number, maxH: number): { width: number; height: number } {
  if (!(w > 0 && h > 0)) return { width: 0, height: 0 };
  const s = Math.min(maxW / w, maxH / h);
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
}
