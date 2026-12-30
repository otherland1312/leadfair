// @relation(US-125, scope=file)
// Profile: the signed-in person's own profile photo. Optional; initials stay the fallback. A chosen
// image is cropped to its centre square in the browser (canvas: EXIF orientation applied by the browser, nothing else
// of the file survives) and sent as a PNG of at most 512 px; the server re-encodes it to a 256 px JPEG without
// metadata. When an admin set or imported the photo, the person sees who did and can replace or remove it.
// Also exports the admin's per-member photo panel used on the Team page (set with the person's agreement, import
// from a connected directory, remove).
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { useApp } from "../state.tsx";
import { OwnTeamsAddress } from "./teams.tsx";
import {
  Button,
  Card,
  Check,
  ErrorNotice,
  Loading,
  MemberAvatar,
  Notice,
  PageHeader,
  useAnnounce,
  useLoad,
} from "../ui.tsx";

export interface PhotoOut {
  url: string;
  sha: string;
  version: number;
  source: "self" | "admin" | "import";
  sourceRef: string | null;
  setBy: { userId: string; name: string } | null;
}
const MAX_SIDE = 512;

/** File -> centre-square PNG (base64, no data: prefix) of at most 512 px, plus a preview URL. */
export async function squarePng(file: File): Promise<{ base64: string; preview: string }> {
  // a data: URL (the console's CSP allows img-src 'self' data:, not blob:)
  const url = await new Promise<string>((ok, bad) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result));
    r.onerror = () => bad(new Error("unreadable"));
    r.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((ok, bad) => {
    const i = new Image();
    i.onload = () => ok(i);
    i.onerror = () => bad(new Error("unreadable"));
    i.src = url;
  });
  const s = Math.min(img.naturalWidth, img.naturalHeight);
  if (!s) throw new Error("unreadable");
  const out = Math.min(MAX_SIDE, s);
  const c = document.createElement("canvas");
  c.width = out;
  c.height = out;
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, out, out);
  const preview = c.toDataURL("image/png");
  return { base64: preview.slice(preview.indexOf(",") + 1), preview };
}

/** File chooser + square preview; `onPicked(null)` = cleared */
function PhotoPicker({
  label,
  testId,
  onPicked,
}: {
  label: string;
  testId: string;
  onPicked: (p: { base64: string; preview: string } | null) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLInputElement>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="stack">
      <label className="field">
        <span className="label">{label}</span>
        <input
          ref={ref}
          className="input"
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic"
          data-testid={testId}
          onChange={async (e) => {
            setErr(null);
            const f = e.target.files?.[0];
            if (!f) return onPicked(null);
            try {
              onPicked(await squarePng(f));
            } catch {
              setErr(t("photo.unreadable"));
              onPicked(null);
              if (ref.current) ref.current.value = "";
            }
          }}
        />
        <span className="hint">{t("photo.pickHint")}</span>
      </label>
      {err && <Notice tone="danger">{err}</Notice>}
    </div>
  );
}

function Preview({ src }: { src: string }) {
  const { t } = useI18n();
  return (
    <figure className="photo-preview" data-testid="photo-preview">
      <img src={src} alt={t("photo.preview")} width={64} height={64} />
      <figcaption className="hint">{t("photo.preview")}</figcaption>
    </figure>
  );
}

export function Profile() {
  const { t } = useI18n();
  const me = useLoad<{ userId: string; photo: PhotoOut | null }>(() => api("GET", "/api/me/photo"), []);
  const [picked, setPicked] = useState<{ base64: string; preview: string } | null>(null);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const [key, setKey] = useState(0);
  const photo = me.data?.photo ?? null;
  const { me: session } = useApp();
  const name = session?.identity?.email ?? "";
  const done = (msg: string) => {
    say(msg, "success");
    setPicked(null);
    setKey((k) => k + 1);
    me.reload();
    window.dispatchEvent(new Event("lc:photo"));
  };
  const save = async () => {
    if (!picked) return;
    setBusy("save");
    setErr(null);
    try {
      await api("PUT", "/api/me/photo", { contentType: "image/png", dataBase64: picked.base64 });
      done(t("photo.saved"));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy("remove");
    setErr(null);
    try {
      await api("DELETE", "/api/me/photo");
      done(t("photo.removed"));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {live}
      <PageHeader title={t("photo.title")} />
      <Card title={t("photo.card")}>
        <p className="muted">{t("photo.sub")}</p>
        <ErrorNotice error={err || me.error} />
        {me.loading && !me.data ? (
          <Loading />
        ) : (
          <div className="stack">
            <div className="photo-edit">
              <MemberAvatar name={name || "?"} photo={photo} size="lg" testId="profile-avatar" />
              <div className="stack">
                {!photo ? <p data-testid="photo-none">{t("photo.none")}</p> : null}
                {photo?.setBy ? (
                  <p data-testid="photo-set-by">
                    {photo.source === "import"
                      ? t("photo.importedFrom", { source: photo.sourceRef ?? "", name: photo.setBy.name })
                      : t("photo.setBy", { name: photo.setBy.name })}
                  </p>
                ) : null}
                <p className="hint">{t("photo.visibility")}</p>
              </div>
            </div>
            <PhotoPicker
              key={key}
              label={photo ? t("photo.change") : t("photo.pick")}
              testId="photo-file"
              onPicked={setPicked}
            />
            {picked && <Preview src={picked.preview} />}
            <div className="row">
              <Button
                variant="primary"
                busy={busy === "save"}
                disabled={!picked}
                onClick={save}
                data-testid="photo-save"
              >
                {t("photo.save")}
              </Button>
              {picked && (
                <Button variant="ghost" onClick={() => (setPicked(null), setKey((k) => k + 1))}>
                  {t("photo.cancel")}
                </Button>
              )}
              {photo && !picked && (
                <Button variant="ghost" busy={busy === "remove"} onClick={remove} data-testid="photo-remove">
                  {t("photo.remove")}
                </Button>
              )}
            </div>
          </div>
        )}
      </Card>
      <OwnTeamsAddress />
    </>
  );
}

/** Team page: an admin's photo actions for one member (set with agreement, import, remove). */
export function MemberPhotoPanel({
  userId,
  name,
  photo,
  onClose,
  onChanged,
}: {
  userId: string;
  name: string;
  photo: unknown;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const sources = useLoad<{ sources: { id: string; label: string }[] }>(() => api("GET", "/api/photo-sources"), []);
  const [picked, setPicked] = useState<{ base64: string; preview: string } | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [key, setKey] = useState(0);
  const has = !!photo;
  useEffect(() => setMsg(null), [userId]);
  // opened from a row, the panel comes into view and the file field takes the focus
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView?.({ block: "nearest" });
    box.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  }, [userId]);
  const run = async (what: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    setErr(null);
    setMsg(null);
    try {
      await fn();
      setMsg(ok);
      setPicked(null);
      setConsent(false);
      setKey((k) => k + 1);
      onChanged();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Notice tone="info">
      <div
        ref={box}
        className="stack"
        role="group"
        aria-labelledby="photo-admin-title"
        data-testid="member-photo-panel"
      >
        <div className="photo-edit">
          <MemberAvatar name={name} photo={photo} size="lg" />
          <strong id="photo-admin-title">{t("photo.admin.title", { name })}</strong>
        </div>
        <ErrorNotice error={err} />
        {msg && (
          <p role="status" data-testid="member-photo-msg">
            {msg}
          </p>
        )}
        <PhotoPicker
          key={key}
          label={has ? t("photo.change") : t("photo.pick")}
          testId="member-photo-file"
          onPicked={setPicked}
        />
        {picked && <Preview src={picked.preview} />}
        <Check
          label={t("photo.admin.consent", { name })}
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          data-testid="member-photo-consent"
        />
        <p className="hint">{t("photo.admin.consentHint")}</p>
        <div className="row">
          <Button
            variant="primary"
            busy={busy === "save"}
            disabled={!picked || !consent}
            onClick={() =>
              run(
                "save",
                () =>
                  api("PUT", `/api/members/${userId}/photo`, {
                    contentType: "image/png",
                    dataBase64: picked!.base64,
                    consent: true,
                  }),
                t("photo.admin.saved", { name }),
              )
            }
            data-testid="member-photo-save"
          >
            {t("photo.admin.save", { name })}
          </Button>
          {!has &&
            (sources.data?.sources ?? []).map((s) => (
              <Button
                key={s.id}
                variant="secondary"
                busy={busy === `import:${s.id}`}
                disabled={!consent}
                reason={consent ? null : t("photo.admin.importHint")}
                onClick={() =>
                  run(
                    `import:${s.id}`,
                    () => api("POST", `/api/members/${userId}/photo/import`, { source: s.id, consent: true }),
                    t("photo.admin.imported", { name }),
                  )
                }
                data-testid={`member-photo-import-${s.id}`}
              >
                {t("photo.admin.import", { source: s.label })}
              </Button>
            ))}
          {has && (
            <Button
              variant="ghost"
              busy={busy === "remove"}
              onClick={() =>
                run("remove", () => api("DELETE", `/api/members/${userId}/photo`), t("photo.admin.removed", { name }))
              }
              data-testid="member-photo-remove"
            >
              {t("photo.admin.remove", { name })}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            {t("photo.admin.close")}
          </Button>
        </div>
      </div>
    </Notice>
  );
}
