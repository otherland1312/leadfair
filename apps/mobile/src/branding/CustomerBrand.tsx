// @relation(US-124, scope=file)
// Customer branding on the phone: the event's effective logo (synced, contract 1.5) downloaded once per
// version into the app's storage and shown from there (offline too); the accent colour applied in the current theme
// only where it passes the token contrast pairs (@leadfair/design-tokens/accent, the same gate as API and console).
// Without a logo, or before its file is on the phone, the leadfair logo stays. Mounted once under the PowerSync
// context (app/_layout.tsx); screens read it with useCustomerBrand() (null outside, e.g. the design gallery).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Image } from "react-native";
import { Directory, File, Paths } from "expo-file-system";
import { accentFor } from "@leadfair/design-tokens/accent";
import { useEvent } from "../hooks";
import { useSession } from "../session";
import { isDarkMode, ThemeColorOverride, useTheme } from "../theme";
import { CustomerBrandContext as Ctx, type CustomerBrand } from "./context";
import { brandFileUrl, brandShas, cacheFileName, logoChoice, parseBranding, staleFiles } from "./model";

export { useCustomerBrand, type CustomerBrand } from "./context";

const dir = () => new Directory(Paths.document, "brand");

/** The cached file of a logo version, downloaded when missing. null when it cannot be had (offline, no file). */
async function ensureCached(apiBase: string, tenantId: string, sha: string): Promise<string | null> {
  const d = dir();
  if (!d.exists) d.create({ idempotent: true });
  const f = new File(d, cacheFileName(sha));
  if (f.exists && (f.size ?? 0) > 0) return f.uri;
  const url = brandFileUrl(apiBase, tenantId, sha);
  if (!url) return null;
  const part = new File(d, `${sha}.part`);
  try {
    if (part.exists) part.delete();
    await File.downloadFileAsync(url, part, { idempotent: true });
    if (!part.exists || !(part.size ?? 0)) return null;
    part.move(f);
    return f.uri;
  } catch {
    try {
      if (part.exists) part.delete();
    } catch {
      /* best effort */
    }
    return null;
  }
}

const sizeOf = (uri: string) =>
  new Promise<{ width: number; height: number } | null>((res) =>
    Image.getSize(
      uri,
      (width, height) => res({ width, height }),
      () => res(null),
    ),
  );

export function CustomerBrandProvider({ children }: { children: ReactNode }) {
  const s = useSession();
  const t = useTheme();
  const { event } = useEvent(s.eventId);
  const raw = (event as { branding?: string | null } | null)?.branding ?? null;
  const tenantId = event?.tenant_id ?? null;
  const b = useMemo(() => parseBranding(raw), [raw]);
  const dark = isDarkMode(t.mode);
  const choice = logoChoice(b, dark);
  const [files, setFiles] = useState<Record<string, string>>({});
  // download every variant once (a theme switch offline still finds its file); drop old versions afterwards
  useEffect(() => {
    if (!b || !tenantId) return;
    let live = true;
    const shas = brandShas(b);
    void (async () => {
      const got: Record<string, string> = {};
      for (const sha of shas) {
        const uri = await ensureCached(s.apiBase, tenantId, sha);
        if (uri) got[sha] = uri;
      }
      if (!live) return;
      setFiles(got);
      if (shas.every((x) => got[x])) {
        try {
          for (const n of staleFiles(
            dir()
              .list()
              .map((e) => e.name),
            shas,
          ))
            new File(dir(), n).delete();
        } catch {
          /* best effort */
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [b, tenantId, s.apiBase]);
  const uri = choice ? files[choice.sha] : undefined;
  const [size, setSize] = useState<{ uri: string; width: number; height: number } | null>(null);
  useEffect(() => {
    if (!uri) return setSize(null);
    let live = true;
    void sizeOf(uri).then((d) => live && setSize(d ? { uri, ...d } : null));
    return () => {
      live = false;
    };
  }, [uri]);
  const brand = useMemo<CustomerBrand | null>(
    () =>
      choice && size && size.uri === uri
        ? { name: b?.name ?? "", uri: size.uri, width: size.width, height: size.height, plate: choice.plate }
        : null,
    [choice?.sha, choice?.plate, size, uri, b?.name],
  ); // eslint-disable-line react-hooks/exhaustive-deps
  const accent = useMemo(() => {
    if (!b?.accent) return null;
    const r = accentFor(t.mode, b.accent);
    return r.ok && r.colors ? r.colors : null;
  }, [b?.accent, t.mode]);
  return (
    <Ctx.Provider value={brand}>
      <ThemeColorOverride colors={accent}>{children}</ThemeColorOverride>
    </Ctx.Provider>
  );
}
