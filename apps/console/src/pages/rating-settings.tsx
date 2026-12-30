// @relation(US-219-AC6, scope=file)
// The event's manual rating. The event manager switches it on or off and picks the scale: the
// preset Hot / Warm / Cold (default, Salesforce's Lead Rating values), A / B / C, or 2-5 custom levels (labels DE / EN,
// CRM value, emphasis, order best -> worst). The levels read as sentences (like the routing rules) and a preview shows
// how the phone draws them (conversation step + list badge). Saved with PATCH /api/events/:id { rating }.
// Switching from a preset to "custom" starts from the preset's levels and keeps their keys, so conversations rated
// before keep their level; a new level gets a new key (level_<n>), a removed key shows as "not rated".
import { useEffect, useState } from "react";
import {
  RATING_PRESETS,
  RATING_LEVELS_MAX,
  RATING_LEVELS_MIN,
  ratingConfigOf,
  ratingLabel,
  ratingShort,
  type RatingConfig,
  type RatingLevel,
  type RatingScaleKind,
  type RatingTone,
} from "@leadfair/design-tokens/vocab";
import { api } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { useApp } from "../state.tsx";
import { Button, Card, Check, ErrorNotice, Icon, Loading, Select, TextInput, useAnnounce, useLoad } from "../ui.tsx";
import "./setup.css";

const TONES: RatingTone[] = ["strong", "normal", "quiet"];

function nextKey(levels: RatingLevel[]): string {
  for (let n = levels.length + 1; ; n++) if (!levels.some((l) => l.key === `level_${n}`)) return `level_${n}`;
}

/** what the form holds -> what the API takes */
const body = (r: RatingConfig) =>
  r.scale === "custom"
    ? {
        enabled: r.enabled,
        scale: r.scale,
        levels: r.levels.map((l) => ({
          ...l,
          label_de: l.label_de.trim(),
          label_en: l.label_en.trim(),
          crm_value: l.crm_value.trim(),
        })),
      }
    : { enabled: r.enabled, scale: r.scale };

export function RatingSettings({ eventId, onSaved }: { eventId: string; onSaved?: () => void }) {
  const { t, lang } = useI18n();
  const { can } = useApp();
  const ev = useLoad<any>(() => api("GET", `/api/events/${eventId}`), [eventId]);
  const [r, setR] = useState<RatingConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  useEffect(() => {
    if (ev.data) setR(ratingConfigOf(ev.data.rating));
  }, [ev.data]);
  if (!can("event.update", eventId)) return null;
  if (!r)
    return (
      <Card title={t("rs.title")}>{ev.error ? <ErrorNotice error={ev.error} onRetry={ev.reload} /> : <Loading />}</Card>
    );
  const setScale = (scale: RatingScaleKind) =>
    setR({
      ...r,
      scale,
      levels: scale === "custom" ? r.levels.map((l) => ({ ...l })) : RATING_PRESETS[scale].map((l) => ({ ...l })),
    });
  const setLevel = (i: number, p: Partial<RatingLevel>) =>
    setR({ ...r, levels: r.levels.map((l, j) => (j === i ? { ...l, ...p } : l)) });
  const move = (i: number, d: -1 | 1) => {
    const ls = [...r.levels];
    [ls[i], ls[i + d]] = [ls[i + d]!, ls[i]!];
    setR({ ...r, levels: ls });
  };
  const problems =
    r.scale !== "custom"
      ? []
      : r.levels.flatMap((l, i) => (!l.label_de.trim() || !l.label_en.trim() || !l.crm_value.trim() ? [i] : []));
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api("PATCH", `/api/events/${eventId}`, { rating: body(r) });
      say(t("app.saved"));
      ev.reload();
      onSaved?.();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const other = lang === "de" ? "en" : "de";
  return (
    <Card title={t("rs.title")}>
      {live}
      <div className="stack" data-testid="rating-settings">
        <p className="muted">{t("rs.sub")}</p>
        <Check
          label={t("rs.enabled")}
          checked={r.enabled}
          onChange={(e) => setR({ ...r, enabled: e.target.checked })}
          data-testid="rating-enabled"
        />
        {r.enabled && (
          <Select
            label={t("rs.scale")}
            value={r.scale}
            data-testid="rating-scale"
            onChange={(e) => setScale(e.target.value as RatingScaleKind)}
            options={[
              { value: "hot_warm_cold", label: t("rs.scale.hot_warm_cold") },
              { value: "abc", label: t("rs.scale.abc") },
              { value: "custom", label: t("rs.scale.custom") },
            ]}
          />
        )}
        {r.enabled && r.scale === "custom" && (
          <>
            <h3 className="h3">{t("rs.levels")}</h3>
            <ol className="q-list" data-testid="rating-levels">
              {r.levels.map((l, i) => (
                <li key={l.key} className="q-item" data-testid={`rating-level-${i}`}>
                  <div className="q-head">
                    <strong>
                      {i === 0
                        ? t("rs.level.best", { n: i + 1 })
                        : i === r.levels.length - 1
                          ? t("rs.level.worst", { n: i + 1 })
                          : t("rs.level", { n: i + 1 })}
                    </strong>
                    <span className="row">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t("rs.up", { n: i + 1 })}
                        disabled={i === 0}
                        onClick={() => move(i, -1)}
                      >
                        <Icon name="up" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t("rs.down", { n: i + 1 })}
                        disabled={i === r.levels.length - 1}
                        onClick={() => move(i, 1)}
                      >
                        <Icon name="down" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t("rs.remove", { n: i + 1 })}
                        disabled={r.levels.length <= RATING_LEVELS_MIN}
                        onClick={() => setR({ ...r, levels: r.levels.filter((_, j) => j !== i) })}
                      >
                        <Icon name="x" />
                      </button>
                    </span>
                  </div>
                  <div className="grid2">
                    <TextInput
                      label={t("rs.labelDe")}
                      value={l.label_de}
                      maxLength={40}
                      data-testid={`rating-level-${i}-de`}
                      error={problems.includes(i) && !l.label_de.trim() ? t("rs.required") : null}
                      onChange={(e) => setLevel(i, { label_de: e.target.value })}
                    />
                    <TextInput
                      label={t("rs.labelEn")}
                      value={l.label_en}
                      maxLength={40}
                      data-testid={`rating-level-${i}-en`}
                      error={problems.includes(i) && !l.label_en.trim() ? t("rs.required") : null}
                      onChange={(e) => setLevel(i, { label_en: e.target.value })}
                    />
                  </div>
                  <div className="grid2">
                    <TextInput
                      label={t("rs.crm")}
                      hint={t("rs.crmHint")}
                      value={l.crm_value}
                      maxLength={255}
                      data-testid={`rating-level-${i}-crm`}
                      error={problems.includes(i) && !l.crm_value.trim() ? t("rs.required") : null}
                      onChange={(e) => setLevel(i, { crm_value: e.target.value })}
                    />
                    <Select
                      label={t("rs.tone")}
                      value={l.tone}
                      onChange={(e) => setLevel(i, { tone: e.target.value as RatingTone })}
                      options={TONES.map((x) => ({ value: x, label: t(`rs.tone.${x}`) }))}
                    />
                  </div>
                </li>
              ))}
            </ol>
            <div className="row">
              <Button
                icon="plus"
                data-testid="rating-add"
                disabled={r.levels.length >= RATING_LEVELS_MAX}
                reason={r.levels.length >= RATING_LEVELS_MAX ? t("rs.max") : null}
                onClick={() =>
                  setR({
                    ...r,
                    levels: [
                      ...r.levels,
                      { key: nextKey(r.levels), label_de: "", label_en: "", crm_value: "", tone: "normal" },
                    ],
                  })
                }
              >
                {t("rs.add")}
              </Button>
            </div>
          </>
        )}
        <h3 className="h3">{t("rs.summary")}</h3>
        <ul className="plain rating-sentences" data-testid="rating-sentences">
          {!r.enabled ? (
            <li>{t("rs.sentence.off")}</li>
          ) : (
            r.levels.map((l, i) => (
              <li key={l.key}>
                {t(i === 0 ? "rs.sentence.best" : i === r.levels.length - 1 ? "rs.sentence.worst" : "rs.sentence", {
                  label: ratingLabel(l, lang) || "…",
                  other: ratingLabel(l, other) || "…",
                  crm: l.crm_value || "…",
                })}
              </li>
            ))
          )}
        </ul>
        <RatingPreview r={r} />
        <ErrorNotice error={err} />
        <div className="footer-bar">
          <Button
            variant="primary"
            busy={busy}
            data-testid="rating-save"
            disabled={problems.length > 0}
            reason={problems.length ? t("rs.fix") : null}
            onClick={save}
          >
            {t("rs.save")}
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** How the phone shows it: the conversation step's segment and a list row's quiet badge (or nothing when off). */
function RatingPreview({ r }: { r: RatingConfig }) {
  const { t, lang } = useI18n();
  return (
    <figure className="rating-preview" data-testid="rating-preview" aria-label={t("rs.preview")}>
      <figcaption className="muted">{t("rs.preview")}</figcaption>
      {r.enabled ? (
        <>
          <div className="rating-preview-step">
            <span className="rating-preview-title">{t("rs.preview.title")}</span>
            <div className="rating-preview-seg">
              {r.levels.map((l, i) => (
                <span key={l.key} className={`rating-preview-cell ${i === 0 ? "on" : ""}`}>
                  {ratingLabel(l, lang) || "…"}
                </span>
              ))}
            </div>
          </div>
          <div className="rating-preview-row">
            <span>{t("rs.preview.row")}</span>
            <span className="rating-letter">{ratingShort(r.levels[0]!, lang) || "…"}</span>
          </div>
        </>
      ) : (
        <p className="muted">{t("rs.preview.off")}</p>
      )}
    </figure>
  );
}
