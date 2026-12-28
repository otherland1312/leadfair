// Feedback: errors as sentences with an action, notices, loading, empty, polite live region.
import { useCallback, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { Button } from "./button.tsx";
import { Icon, type IconName } from "./icons.tsx";

export function errorText(t: ReturnType<typeof useI18n>["t"], e: unknown): string {
  if (e instanceof ApiError) {
    const detail = String((e.extra?.message as string) ?? e.extra?.detail ?? e.code);
    if (e.status === 0) return t("err.network");
    if (e.status === 403) return e.code === "mfa_required" ? t("err.mfa") : t("err.forbidden");
    if (e.status === 404) return t("err.notFound");
    if (e.status === 409) return t("err.conflict", { detail: e.code });
    if (e.status === 400 || e.status === 422) return t("err.invalid", { detail: issuesOf(e) ?? e.code });
    if (e.status === 503 && e.code.includes("billing")) return t("err.billing");
    return t("err.generic", { detail: `${e.status} ${detail}` });
  }
  return t("err.generic", { detail: (e as Error)?.message ?? String(e) });
}
const issuesOf = (e: ApiError) => {
  const iss = e.extra?.issues as { path?: (string | number)[]; message?: string }[] | undefined;
  return iss?.length
    ? iss
        .slice(0, 3)
        .map((i) => `${(i.path ?? []).join(".")} ${i.message ?? ""}`.trim())
        .join("; ")
    : null;
};

export function Notice({
  tone = "info",
  children,
  onClose,
}: {
  tone?: "info" | "success" | "warning" | "danger";
  children: ReactNode;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={`notice notice-${tone}`} role={tone === "danger" ? "alert" : "status"}>
      <Icon name={tone === "success" ? "check" : tone === "info" ? "eye" : "warn"} />
      <div className="notice-body">{children}</div>
      {onClose && (
        <button className="icon-btn" onClick={onClose} aria-label={t("app.close")}>
          <Icon name="x" />
        </button>
      )}
    </div>
  );
}
export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  if (!error) return null;
  return (
    <Notice tone="danger">
      <p>{errorText(t, error)}</p>
      {onRetry && (
        <Button variant="ghost" onClick={onRetry}>
          {t("app.retry")}
        </Button>
      )}
    </Notice>
  );
}
export function Loading() {
  const { t } = useI18n();
  return (
    <p className="loading" role="status">
      {t("app.loading")}
    </p>
  );
}
export function Empty({ children, icon = "list" }: { children: ReactNode; icon?: IconName }) {
  return (
    <div className="empty">
      <Icon name={icon} size="xl" />
      <p>{children}</p>
    </div>
  );
}

/** Polite live region for results of async actions (aria-live). */
export function useAnnounce(): [ReactNode, (msg: string, tone?: "success" | "danger" | "info") => void] {
  const [m, setM] = useState<{ msg: string; tone: "success" | "danger" | "info" } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const say = useCallback((msg: string, tone: "success" | "danger" | "info" = "success") => {
    setM({ msg, tone });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setM(null), 8000);
  }, []);
  const region = (
    <div className="toast-slot" aria-live="polite" aria-atomic="true">
      {m && <div className={`toast toast-${m.tone}`}>{m.msg}</div>}
    </div>
  );
  // every announcer of a page shows its toast in ONE stack (two at once do not overlap)
  const host = toastHost();
  return [host ? createPortal(region, host) : region, say];
}

/** The one fixed toast stack at the bottom right (created on first use). */
function toastHost(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  let el = document.getElementById("toast-host");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast-host";
    el.className = "toast-region";
    document.body.appendChild(el);
  }
  return el;
}
