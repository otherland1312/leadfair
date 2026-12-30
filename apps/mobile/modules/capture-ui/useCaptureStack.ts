// @relation(US-204, scope=file)
// The camera's capture stack: the last minute's captures with Undo, and the rows undone in the last
// 10 s, which keep their place with Restore. Undo goes through the capture flow when there is one (card images),
// else through the quick-scan path (codes).
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { UndoStack, type CaptureFlow, type LeadRepo, type QuickScan } from "@leadfair/capture-core";
import { haptic } from "../../src/haptics";
import type { StackRow } from "./StackSheet";

type Removed = { at: number; capturedAt: number; label: string; detail: string; thumb?: string | null };

export function useCaptureStack(o: {
  repo: LeadRepo;
  flow: CaptureFlow | null;
  qs: QuickScan;
  /** leads matched to my earlier conversation (marked "known" in the sheet) */
  known: MutableRefObject<ReadonlySet<string>>;
  /** too late to undo */
  onLate(leadId: string): void;
  /** undone from the toast: confirm with the row's name */
  onUndone(leadId: string, label: string | undefined): void;
}) {
  const { repo, flow, qs, known, onLate, onUndone } = o;
  const undo = useMemo(() => new UndoStack(), []);
  const removed = useRef(new Map<string, Removed>());
  const thumbs = useRef(new Map<string, string | null>());
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<StackRow[]>([]);

  const refresh = useCallback(() => {
    const now = Date.now();
    const live = undo.list().map((r) => ({
      leadId: r.leadId,
      label: r.label,
      detail: r.detail,
      ageMs: r.ageMs,
      thumb: thumbs.current.get(r.leadId) ?? null,
      known: known.current.has(r.leadId),
    }));
    const gone: StackRow[] = [];
    for (const [id, r] of removed.current) {
      if (now - r.at > 10_000) removed.current.delete(id);
      else
        gone.push({
          leadId: id,
          label: r.label,
          detail: r.detail,
          ageMs: now - r.capturedAt,
          thumb: r.thumb ?? null,
          removed: true,
        });
    }
    // removed rows keep their place: merge by original order (newest first)
    setRows([...live, ...gone].sort((a, b) => a.ageMs - b.ageMs));
  }, [undo, known]);

  useEffect(() => {
    if (!open) return;
    const h = setInterval(refresh, 1000); // rows age and leave the 60 s window while the sheet is open
    return () => clearInterval(h);
  }, [open, refresh]);

  const doUndo = useCallback(
    async (leadId: string, from: "toast" | "stack") => {
      if (!undo.canUndo(leadId)) {
        onLate(leadId);
        refresh();
        return;
      }
      const row = await repo.get(leadId);
      if (!row || row.completed_at) {
        refresh(); // completed meanwhile: not undone from the stack
        return;
      }
      haptic("warning");
      const item = undo.list().find((r) => r.leadId === leadId);
      await (flow ? flow.undo(leadId) : qs.undo(leadId));
      undo.remove(leadId);
      removed.current.set(leadId, {
        at: Date.now(),
        capturedAt: Date.now() - (item?.ageMs ?? 0),
        label: item?.label ?? "",
        detail: item?.detail ?? "",
        thumb: thumbs.current.get(leadId) ?? null,
      });
      refresh();
      if (from === "toast") onUndone(leadId, item?.label);
    },
    [flow, qs, undo, repo, refresh, onLate, onUndone],
  );

  const doRestore = useCallback(
    async (leadId: string) => {
      const r = removed.current.get(leadId);
      if (flow && (await flow.restore(leadId))) {
        removed.current.delete(leadId);
        undo.push(leadId, r?.label ?? "", r?.detail ?? "");
      } else if (!flow) {
        await repo.restoreDiscarded(leadId);
        removed.current.delete(leadId);
      }
      refresh();
    },
    [flow, undo, repo, refresh],
  );

  return { undo, thumbs, open, setOpen, rows, refresh, doUndo, doRestore };
}
