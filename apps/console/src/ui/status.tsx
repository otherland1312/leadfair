// Status: generic pill, sync status (one vocabulary with the phone: @leadfair/design-tokens/vocab), score.
import type { ReactNode } from "react";
import { CONSOLE_SYNC_STATE, IN_CRM_NAMED, SYNC_STATE, type Lang, type SyncState } from "@leadfair/design-tokens/vocab";
import { format } from "@leadfair/design-tokens/format";
import { useI18n } from "../i18n/index.tsx";
import { Icon, type IconName } from "./icons.tsx";

export type { SyncState };
export type Tone = "neutral" | "info" | "success" | "warning" | "danger" | "solid";

export function Pill({
  tone,
  icon,
  children,
  label,
}: {
  tone: Tone;
  icon?: IconName;
  children: ReactNode;
  label?: string;
}) {
  return (
    <span className={`pill pill-${tone}`} aria-label={label}>
      {icon && <Icon name={icon} size="xs" />}
      <span>{children}</span>
    </span>
  );
}

/** Console sync states (lead.sync.status from the API) mapped onto the shared vocabulary. */
export const CONSOLE_SYNC = CONSOLE_SYNC_STATE;

/** The one console word for an API sync status: filters, counters, breakdowns and pills all use this. */
export function syncWord(apiStatus: string, lang: Lang): string {
  const st = CONSOLE_SYNC_STATE[apiStatus];
  return st ? SYNC_STATE[st].label[lang].console : apiStatus;
}

/** Icon + word + colour role, the same words and roles the phone uses (variant "console" labels). */
export function SyncStatus({ state, crm }: { state: SyncState; crm?: string | null }) {
  const { t, lang } = useI18n();
  const spec = SYNC_STATE[state];
  const word = state === "crm" && crm ? format(lang, IN_CRM_NAMED[lang], { crm }) : spec.label[lang].console;
  return (
    <span className={`sync sync-${state}`} data-state={state} aria-label={t("sync.label", { s: word })}>
      <Icon name={spec.icon.web as IconName} size="xs" />
      <span>{word}</span>
    </span>
  );
}

/** Kept for existing pages: the API's lead.sync.status rendered as the v0.2 SyncStatus. An unknown status is
 *  shown neutrally with its raw value (never as a misleading known state). */
export function SyncPill({ status }: { status: string }) {
  const st = CONSOLE_SYNC[status];
  if (!st) {
    console.warn(`SyncPill: unknown sync status "${status}"`);
    return <Pill tone="neutral">{status}</Pill>;
  }
  return <SyncStatus state={st} />;
}

export function ScoreBadge({ score }: { score: number | null }) {
  const { t } = useI18n();
  if (score === null || score === undefined) return <span className="muted">–</span>;
  const band = score >= 70 ? "hot" : score >= 40 ? "warm" : "cold";
  return (
    <span className={`score score-${band}`} aria-label={`${t("score.label", { n: score })}, ${t(`score.${band}`)}`}>
      <strong>{score}</strong> <span className="score-band">{t(`score.${band}`)}</span>
    </span>
  );
}
