// @relation(US-417, scope=file)
// "Hand over all conversations to…" for a member (also one who already left): pick the colleague,
// see the count per event (and the events the colleague cannot take, with the reason), confirm, and every open
// conversation of that member in the chosen event (or every event you manage) gets the new owner in one step.
// Audited, the CRM owners follow, the colleague's phones show them under "Handed to you" (one notification).
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { Button, ErrorNotice, Loading, MemberAvatar, Notice, Select } from "../ui.tsx";

export interface HandoverFrom {
  userId: string;
  name: string;
  /** the member's photo ref from /api/members (absent for people who left) */
  photo?: unknown;
}
export interface HandoverCandidate {
  userId: string;
  name: string;
  photo?: unknown;
}
interface Preview {
  perEvent: { eventId: string; eventName: string; count: number; blocked?: string }[];
  total: number;
}

export function HandoverPanel({
  from,
  eventId,
  candidates,
  onDone,
  onClose,
}: {
  from: HandoverFrom;
  eventId: string | null;
  candidates: HandoverCandidate[];
  onDone: (msg: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [to, setTo] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setPreview(null);
    const q = new URLSearchParams({ ...(eventId ? { event: eventId } : {}), ...(to ? { to } : {}) });
    api<Preview>("GET", `/api/members/${from.userId}/handover-preview?${q}`).then(
      (p) => live && setPreview(p),
      (x) => live && setErr(x),
    );
    return () => {
      live = false;
    };
  }, [from.userId, eventId, to]);
  // opened from a row of a long team table, the panel comes into view with the focus on "To"
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView?.({ block: "center" });
    box.current?.querySelector<HTMLSelectElement>("select")?.focus({ preventScroll: true });
  }, [from.userId]);
  const blocked = preview?.perEvent.some((e) => e.blocked) ?? false;
  const name = candidates.find((c) => c.userId === to)?.name ?? "";
  const confirm = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ moved: number }>("POST", `/api/members/${from.userId}/handover`, { toUserId: to, eventId });
      onDone(t("team.handedOver", { n: r.moved, name }));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Notice tone="info">
      <section ref={box} className="stack" aria-labelledby="ho-title" data-testid="handover-panel">
        <div className="row">
          <MemberAvatar name={from.name} photo={from.photo} size="sm" testId={`handover-from-avatar-${from.userId}`} />
          <strong id="ho-title">{t("team.handoverTitle", { name: from.name })}</strong>
        </div>
        <ErrorNotice error={err} />
        {/* the picked colleague's avatar beside the native select (an <option> cannot show a picture; owners.tsx PickedAvatar) */}
        <div className="owner-pick">
          <Select
            data-testid="handover-to"
            label={t("team.handoverTo")}
            value={to}
            onChange={(e) => setTo(e.target.value)}
            options={[
              { value: "", label: t("team.handoverPick") },
              ...candidates.filter((c) => c.userId !== from.userId).map((c) => ({ value: c.userId, label: c.name })),
            ]}
          />
          {(() => {
            const c = candidates.find((x) => x.userId === to);
            return c ? (
              <MemberAvatar name={c.name} photo={c.photo} size="md" testId={`handover-to-avatar-${c.userId}`} />
            ) : null;
          })()}
        </div>
        {!preview ? (
          <Loading />
        ) : preview.total === 0 ? (
          <p data-testid="handover-none">{t("team.handoverNone", { name: from.name })}</p>
        ) : (
          <>
            <ul data-testid="handover-preview">
              {preview.perEvent.map((e) => (
                <li
                  key={e.eventId}
                  data-testid={`handover-event-${e.eventId}`}
                  className={e.blocked ? "danger" : undefined}
                >
                  {e.blocked
                    ? t("team.handoverBlocked", { event: e.eventName, n: e.count, reason: e.blocked })
                    : t("team.handoverCount", { event: e.eventName, n: e.count })}
                </li>
              ))}
            </ul>
            <p className="muted">
              {blocked ? t("team.handoverBlockedHint") : t("team.handoverTotal", { n: preview.total })}
            </p>
          </>
        )}
        <div className="row">
          <Button
            variant="primary"
            data-testid="handover-confirm"
            busy={busy}
            disabled={!to || !preview || preview.total === 0 || blocked}
            onClick={confirm}
          >
            {t("team.handoverConfirm", { n: preview?.total ?? 0 })}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {t("team.cancel")}
          </Button>
        </div>
      </section>
    </Notice>
  );
}
