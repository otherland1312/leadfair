// @relation(US-124, scope=file)
// Branding: the workspace logo (light + optional dark variant), an optional accent colour with its
// per-theme contrast verdict, a per-event override logo, and a preview of the logo in the phone header, on the visitor
// screen, in the console and in a mail. SVG files are drawn here once to measure their visible content (the trim box)
// and to make the PNG raster the phone and mail clients need; the server sanitises and checks everything again.
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { cssVars, type ThemeMode } from "@leadfair/design-tokens";
import { ApiError, api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  ErrorNotice,
  Loading,
  Logo,
  Notice,
  PageHeader,
  Pill,
  TextInput,
  ViaLeadfair,
  logoForTheme,
  useAnnounce,
  useLoad,
  type BrandLogo,
  type LogoFile,
} from "../ui.tsx";
import "./branding.css";

const MAX = 512 * 1024;
interface Gate {
  ok: boolean;
  failures: { fg: string; bg: string; level: string; ratio: number; min: number }[];
}
interface BrandingState {
  company: string;
  workspace: BrandLogo | null;
  accent: { color: string; themes: Record<string, Gate> } | null;
  events: { eventId: string; name: string; logo: BrandLogo | null }[];
  canEditWorkspace: boolean;
  darkThemes: string[];
}
interface Variant {
  contentType: "image/svg+xml" | "image/png";
  dataBase64: string;
  rasterBase64?: string;
  trim?: { x: number; y: number; w: number; h: number };
}
/** a chosen file, ready to upload, with an object URL for the preview */
interface Picked {
  name: string;
  variant: Variant;
  preview: string;
  width: number;
  height: number;
}

const b64 = (buf: ArrayBuffer) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const loadImage = (src: string) =>
  new Promise<HTMLImageElement>((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new Error("the image cannot be drawn"));
    im.src = src;
  });

/** Draw an SVG: the visible content's box (viewBox units) and a PNG raster of it, 240 px high. */
async function rasterizeSvg(
  text: string,
): Promise<{ trim: Variant["trim"]; rasterBase64: string; width: number; height: number }> {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.documentElement;
  if (root.nodeName !== "svg") throw new Error("no <svg> root");
  let vb = (root.getAttribute("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (vb.length !== 4 || vb.some((n) => !Number.isFinite(n)) || vb[2]! <= 0 || vb[3]! <= 0) {
    const w = parseFloat(root.getAttribute("width") ?? ""),
      h = parseFloat(root.getAttribute("height") ?? "");
    if (!(w > 0 && h > 0)) throw new Error("the SVG needs a viewBox");
    vb = [0, 0, w, h];
    root.setAttribute("viewBox", vb.join(" "));
  }
  const draw = async (H: number) => {
    const W = Math.max(1, Math.round((H * vb[2]!) / vb[3]!));
    root.setAttribute("width", String(W));
    root.setAttribute("height", String(H));
    const src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(new XMLSerializer().serializeToString(root))))}`;
    const im = await loadImage(src);
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const g = c.getContext("2d")!;
    g.drawImage(im, 0, 0, W, H);
    return { c, g, W, H };
  };
  // 1: find the visible box at a moderate size
  const a = await draw(Math.min(600, Math.round((600 * vb[3]!) / Math.max(vb[2]!, vb[3]!)) || 600));
  const px = a.g.getImageData(0, 0, a.W, a.H).data;
  let x0 = a.W,
    y0 = a.H,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < a.H; y++)
    for (let x = 0; x < a.W; x++)
      if (px[(y * a.W + x) * 4 + 3]! > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  if (x1 < 0) throw new Error("nothing visible");
  const sx = vb[2]! / a.W,
    sy = vb[3]! / a.H;
  const trim = { x: vb[0]! + x0 * sx, y: vb[1]! + y0 * sy, w: (x1 - x0 + 1) * sx, h: (y1 - y0 + 1) * sy };
  // 2: the raster of that box, 240 px high (at most 2400 px wide)
  const scale = Math.min(240 / (y1 - y0 + 1), 2400 / (x1 - x0 + 1));
  const b = await draw(Math.max(1, Math.round(a.H * scale)));
  const k = b.H / a.H;
  const cx = Math.floor(x0 * k),
    cy = Math.floor(y0 * k),
    cw = Math.max(1, Math.round((x1 - x0 + 1) * k)),
    ch = Math.max(1, Math.round((y1 - y0 + 1) * k));
  const out = document.createElement("canvas");
  out.width = cw;
  out.height = ch;
  out.getContext("2d")!.drawImage(b.c, cx, cy, cw, ch, 0, 0, cw, ch);
  return { trim, rasterBase64: out.toDataURL("image/png").split(",")[1]!, width: cw, height: ch };
}

async function pick(file: File, t: ReturnType<typeof useI18n>["t"]): Promise<Picked> {
  if (file.size > MAX) throw new Error(t("brand.file.big", { name: file.name }));
  const isSvg = file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
  const isPng = file.type === "image/png" || /\.png$/i.test(file.name);
  if (!isSvg && !isPng) throw new Error(t("brand.file.type", { name: file.name }));
  const buf = await file.arrayBuffer();
  if (isPng) {
    // a data: URL (the console CSP allows img-src 'self' data:, not blob:)
    const data = b64(buf);
    const url = `data:image/png;base64,${data}`;
    const im = await loadImage(url);
    return {
      name: file.name,
      variant: { contentType: "image/png", dataBase64: data },
      preview: url,
      width: im.naturalWidth,
      height: im.naturalHeight,
    };
  }
  try {
    const r = await rasterizeSvg(new TextDecoder().decode(buf));
    return {
      name: file.name,
      variant: { contentType: "image/svg+xml", dataBase64: b64(buf), rasterBase64: r.rasterBase64, trim: r.trim },
      preview: `data:image/png;base64,${r.rasterBase64}`,
      width: r.width,
      height: r.height,
    };
  } catch (e) {
    throw new Error(t("brand.file.svg", { name: file.name, detail: (e as Error).message }));
  }
}

/** The API's own sentence (logo checks) when it gave one; else the generic error line. */
function UploadError({ error }: { error: unknown }) {
  const { t } = useI18n();
  if (!error) return null;
  if (error instanceof ApiError && typeof error.extra?.message === "string")
    return (
      <Notice tone="danger">
        <p data-testid="brand-error">{t("brand.err.generic", { detail: error.extra.message })}</p>
      </Notice>
    );
  if (error instanceof Error && !(error instanceof ApiError))
    return (
      <Notice tone="danger">
        <p data-testid="brand-error">{error.message}</p>
      </Notice>
    );
  return <ErrorNotice error={error} />;
}

/** Two file fields (light, dark) and the upload button; `onSaved` gets nothing, the caller reloads. */
function LogoForm({
  id,
  current,
  upload,
  remove,
  onPicked,
  disabled,
}: {
  id: string;
  current: BrandLogo | null;
  upload: (light: Variant, dark: Variant | null) => Promise<void>;
  remove: (() => Promise<void>) | null;
  onPicked: (l: Picked | null, d: Picked | null) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [light, setLight] = useState<Picked | null>(null);
  const [dark, setDark] = useState<Picked | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [live, say] = useAnnounce();
  useEffect(() => onPicked(light, dark), [light, dark]);
  const choose = (set: (p: Picked | null) => void) => async (f: File | undefined) => {
    setErr(null);
    if (!f) return set(null);
    try {
      set(await pick(f, t));
    } catch (e) {
      set(null);
      setErr(e);
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!light) return;
    setBusy(true);
    setErr(null);
    try {
      await upload(light.variant, dark?.variant ?? null);
      setLight(null);
      setDark(null);
      (e.target as HTMLFormElement).reset();
      say(t("brand.saved"));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack" onSubmit={submit} data-testid={`${id}-form`}>
      {live}
      {current ? (
        <div className="brand-current">
          <span className="muted">{t("brand.current")}</span>
          <span className="brand-swatch">
            <img src={current.light.url} alt="" data-testid={`${id}-current-light`} />
          </span>
          {current.dark ? (
            <span className="brand-swatch brand-swatch-dark">
              <img src={current.dark.url} alt="" data-testid={`${id}-current-dark`} />
            </span>
          ) : null}
        </div>
      ) : null}
      <label className="field">
        <span className="label">{t("brand.light")}</span>
        <input
          className="input"
          type="file"
          accept=".svg,.png,image/svg+xml,image/png"
          data-testid={`${id}-light`}
          disabled={disabled}
          onChange={(e) => void choose(setLight)(e.target.files?.[0])}
        />
        <span className="hint">{t("brand.light.hint")}</span>
      </label>
      <label className="field">
        <span className="label">{t("brand.dark")}</span>
        <input
          className="input"
          type="file"
          accept=".svg,.png,image/svg+xml,image/png"
          data-testid={`${id}-dark`}
          disabled={disabled}
          onChange={(e) => void choose(setDark)(e.target.files?.[0])}
        />
        <span className="hint">{t("brand.dark.hint")}</span>
      </label>
      <UploadError error={err} />
      <div className="row">
        <Button variant="primary" type="submit" busy={busy} disabled={!light || disabled} data-testid={`${id}-save`}>
          {busy ? t("brand.saving") : t("brand.save")}
        </Button>
        {remove && current ? (
          <Button
            variant="ghost"
            type="button"
            data-testid={`${id}-remove`}
            onClick={() =>
              void remove()
                .then(() => say(t("brand.removed")))
                .catch(setErr)
            }
          >
            {t("brand.remove")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function AccentCard({ data, onSaved, disabled }: { data: BrandingState; onSaved: () => void; disabled: boolean }) {
  const { t } = useI18n();
  const [color, setColor] = useState(data.accent?.color ?? "");
  // ds-lint-allow raw-color: the colour picker's empty value is the customer's colour, not a UI colour
  const pickerValue = /^#[0-9a-f]{6}$/i.test(color) ? color : "#000000";
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [live, say] = useAnnounce();
  const save = async (value: string | null) => {
    setBusy(true);
    setErr(null);
    try {
      await api("PUT", "/api/branding/accent", { accent: value });
      say(t("brand.accent.saved"));
      onSaved();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const pairName = (f: Gate["failures"][number]) => t(`brand.accent.pair.${f.fg}/${f.bg}` as Key);
  return (
    <Card title={t("brand.accent.title")}>
      {live}
      <p className="muted">{t("brand.accent.sub")}</p>
      <form
        className="row brand-accent-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save(color.trim() || null);
        }}
      >
        <input
          type="color"
          aria-label={t("brand.accent.label")}
          value={pickerValue}
          onChange={(e) => setColor(e.target.value.toUpperCase())}
          disabled={disabled}
        />
        <TextInput
          label={t("brand.accent.label")}
          value={color}
          onChange={(e) => setColor(e.target.value)}
          pattern="#[0-9A-Fa-f]{6}"
          maxLength={7}
          disabled={disabled}
          data-testid="brand-accent-input"
        />
        <Button variant="primary" type="submit" busy={busy} disabled={disabled} data-testid="brand-accent-save">
          {t("brand.accent.save")}
        </Button>
        {data.accent ? (
          <Button
            variant="ghost"
            type="button"
            disabled={disabled}
            onClick={() => void save(null).then(() => setColor(""))}
          >
            {t("brand.accent.clear")}
          </Button>
        ) : null}
      </form>
      <ErrorNotice error={err} />
      {data.accent ? (
        <table className="table brand-gate" data-testid="brand-accent-gate">
          <thead>
            <tr>
              <th scope="col">{t("brand.accent.theme")}</th>
              <th scope="col">{t("brand.accent.applied")}</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(data.accent.themes).map(([m, g]) => (
              <tr key={m} data-testid={`brand-gate-${m}`}>
                <td>{t(`app.theme.${m}` as Key)}</td>
                <td>
                  {g.ok ? (
                    <Pill tone="success" icon="check">
                      {t("brand.accent.applied")}
                    </Pill>
                  ) : (
                    <>
                      <Pill tone="neutral">{t("brand.accent.notApplied")}</Pill>
                      <span className="brand-why">
                        {g.failures
                          .map((f) =>
                            t("brand.accent.why", { pair: pairName(f), ratio: f.ratio.toFixed(2), min: String(f.min) }),
                          )
                          .join(" · ")}
                      </span>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </Card>
  );
}

/** a preview pane in one theme's colours (the token variables set on the pane) */
function Pane({
  mode,
  title,
  children,
  testId,
}: {
  mode: ThemeMode;
  title: string;
  children: ReactNode;
  testId: string;
}) {
  const vars = useMemo(() => cssVars(mode) as Record<string, string>, [mode]);
  return (
    <figure className="brand-pane" data-testid={testId}>
      <figcaption>{title}</figcaption>
      <div className="brand-pane-body" style={vars}>
        {children}
      </div>
    </figure>
  );
}

function PreviewLogo({
  logo,
  mode,
  company,
  h,
  cls,
}: {
  logo: { light: LogoFile; dark: LogoFile | null } | null;
  mode: ThemeMode;
  company: string;
  h: number;
  cls?: string;
}) {
  if (!logo) return <Logo label="leadfair" className="brand-pv-lc" />;
  const { file, plate } = logoForTheme(
    {
      light: { ...logo.light, png: logo.light },
      dark: logo.dark ? { ...logo.dark, png: logo.dark } : null,
      version: 0,
    },
    mode,
  );
  return (
    <span className={`cust-logo-box ${plate ? "cust-plate" : ""} ${cls ?? ""}`}>
      <img className="cust-logo" src={file.url} alt={company} style={{ maxHeight: h }} />
    </span>
  );
}

function Preview({
  logo,
  mailLogo,
  company,
  eventName,
}: {
  logo: { light: LogoFile; dark: LogoFile | null } | null;
  mailLogo: LogoFile | null;
  company: string;
  eventName: string;
}) {
  const { t } = useI18n();
  return (
    <Card title={t("brand.preview.title")}>
      <p className="muted">{t("brand.preview.sub")}</p>
      <div className="brand-previews">
        {(["light", "dark"] as const).map((m) => (
          <Pane
            key={m}
            mode={m}
            title={m === "light" ? t("brand.preview.app") : t("brand.preview.appDark")}
            testId={`preview-app-${m}`}
          >
            <div className="pv-phone">
              <div className="pv-header">
                <PreviewLogo logo={logo} mode={m} company={company} h={40} />
                <span className="pv-sub">{eventName}</span>
              </div>
              <div className="pv-row" />
              <div className="pv-row" />
            </div>
          </Pane>
        ))}
        <Pane mode="light" title={t("brand.preview.consent")} testId="preview-consent">
          <div className="pv-phone">
            <div className="pv-visitor-head">{t("brand.preview.forYou")}</div>
            <div className="pv-visitor-body">
              <PreviewLogo logo={logo} mode="light" company={company} h={36} />
              <div className="pv-box">{t("brand.preview.consentText")}</div>
            </div>
          </div>
        </Pane>
        <Pane mode="light" title={t("brand.preview.console")} testId="preview-console">
          <div className="pv-sidebar">
            <PreviewLogo logo={logo} mode="light" company={company} h={32} />
            <ViaLeadfair label={t("brand.via")} />
            <div className="pv-nav" />
            <div className="pv-nav" />
          </div>
        </Pane>
        <Pane mode="light" title={t("brand.preview.mail")} testId="preview-mail">
          <div className="pv-mail">
            {mailLogo ? <img className="pv-mail-logo" src={mailLogo.url} alt={company} /> : null}
            <p>{t("brand.preview.mailText")}</p>
            <span className="pv-mail-button">{t("brand.preview.mailButton")}</span>
            <Logo label="leadfair" className="pv-mail-lc" />
          </div>
        </Pane>
      </div>
    </Card>
  );
}

const asFile = (p: Picked): LogoFile => ({
  url: p.preview,
  type: p.variant.contentType,
  width: p.width,
  height: p.height,
});

export function Branding() {
  const { t } = useI18n();
  const { eventId, events } = useApp();
  const d = useLoad<BrandingState>(() => api("GET", "/api/branding"), []);
  const [wsPick, setWsPick] = useState<{ l: Picked | null; d: Picked | null }>({ l: null, d: null });
  const [evPick, setEvPick] = useState<{ l: Picked | null; d: Picked | null }>({ l: null, d: null });
  const ev = events.find((e) => e.id === eventId) ?? null;
  if (d.loading && !d.data) return <Loading />;
  if (!d.data) return <ErrorNotice error={d.error} onRetry={d.reload} />;
  const x = d.data;
  const evLogo = ev ? (x.events.find((e) => e.eventId === ev.id)?.logo ?? null) : null;
  const saved = evLogo ?? x.workspace;
  // the preview: the files chosen but not uploaded yet, else what is saved (the event's own logo first)
  const pending = evPick.l ? evPick : wsPick.l ? wsPick : null;
  const pv = pending?.l
    ? { light: asFile(pending.l), dark: pending.d ? asFile(pending.d) : null }
    : saved
      ? { light: saved.light, dark: saved.dark }
      : null;
  const mailLogo = pending?.l ? asFile(pending.l) : saved ? saved.light.png : null;
  const up = (path: "ws" | "ev") => async (light: Variant, dark: Variant | null) => {
    if (path === "ws") await api("POST", "/api/branding/logo", { light, ...(dark ? { dark } : {}) });
    else await api("POST", `/api/events/${ev!.id}/branding/logo`, { light, ...(dark ? { dark } : {}) });
    d.reload();
    window.dispatchEvent(new Event("lc:brand"));
  };
  return (
    <>
      <PageHeader title={t("brand.title")} sub={t("brand.sub")} />
      <div className="brand-grid">
        <div className="stack">
          <Card title={t("brand.ws.title")}>
            {!x.workspace ? <p className="muted">{t("brand.ws.none")}</p> : null}
            {!x.canEditWorkspace ? <Notice>{t("brand.ws.readonly")}</Notice> : null}
            <LogoForm
              id="brand-ws"
              current={x.workspace}
              disabled={!x.canEditWorkspace}
              upload={up("ws")}
              remove={
                x.canEditWorkspace
                  ? async () => {
                      await api("DELETE", "/api/branding/logo");
                      d.reload();
                      window.dispatchEvent(new Event("lc:brand"));
                    }
                  : null
              }
              onPicked={(l, dk) => setWsPick({ l, d: dk })}
            />
          </Card>
          <Card title={t("brand.event.title")}>
            <p className="muted">{t("brand.event.sub")}</p>
            {!ev ? (
              <p>{t("brand.event.pick")}</p>
            ) : (
              <>
                <h3 className="brand-h3">{t("brand.event.for", { event: ev.name })}</h3>
                {!evLogo ? <p className="muted">{t("brand.event.inherit")}</p> : null}
                <LogoForm
                  key={ev.id}
                  id="brand-ev"
                  current={evLogo}
                  upload={up("ev")}
                  remove={async () => {
                    await api("DELETE", `/api/events/${ev.id}/branding/logo`);
                    d.reload();
                  }}
                  onPicked={(l, dk) => setEvPick({ l, d: dk })}
                />
              </>
            )}
            {x.events.length ? (
              <>
                <h3 className="brand-h3">{t("brand.event.list")}</h3>
                <ul className="brand-ev-list">
                  {x.events.map((e) => (
                    <li key={e.eventId}>
                      {e.logo ? (
                        <span className="brand-swatch">
                          <img src={e.logo.light.url} alt="" />
                        </span>
                      ) : null}
                      {e.name}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </Card>
          <AccentCard
            data={x}
            onSaved={() => {
              d.reload();
              window.dispatchEvent(new Event("lc:brand"));
            }}
            disabled={!x.canEditWorkspace}
          />
        </div>
        <Preview logo={pv} mailLogo={mailLogo} company={x.company} eventName={ev?.name ?? t("brand.preview.event")} />
      </div>
    </>
  );
}
