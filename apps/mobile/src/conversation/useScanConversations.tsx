// @relation(US-208, US-209, scope=file)
// The capture side of D20 for the camera screen (scan.tsx mounts it):
// - every capture is a new conversation at once (nothing waits for the network; a rescan too,
//   so a second scan while the picker is open can never lose the first visitor);
// - a match is only the server's "clearly the same visitor": a shared person key (non-role e-mail, badge of this
//   event) AND compatible names, on the phone and for every lookup row;
// - a colleague's conversation becomes the one-line ConversationHint in the toast's hint slot; my own earlier
//   one opens the return-visit picker at once, the lookup adds rows in place;
// - "Add to …" / "Continue" never delete what was captured: the fresh capture moves into MY
//   conversation only when it just complements it, else it stays its own conversation (the server links it
//   to the same person) and the conversation screen says so;
// - desk mode (`desk`): no picker. My earlier conversation marks the capture "known" (badge in the stack
//   and the list, count under the desk counter) and the list offers the match (local_kv `known:<id>`).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { router } from "expo-router";
import { QuickScan, decodeBadge, kvSet, type LeadRepo, type LeadRow } from "@leadfair/capture-core";
import { ConversationHint } from "../components/ConversationHint";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import {
  captureKeys,
  clearlySameVisitor,
  colleagueHint,
  dedupe,
  knownKey,
  lookupRefs,
  movePlan,
  returnDecision,
  samePersonKey,
  topicOf,
  verifiedRefs,
  type ConversationRef,
  type FreshLead,
  type Hint,
  type MovePlan,
} from "./model";
import { isOnline, lookup } from "./service";
import { rememberConversation } from "./fallback";
import { ConversationPicker } from "./parts";
import { recogniseCapture, rememberConfirm } from "../accounts/useAccountCache";
import { toastAccountText, type Label } from "../accounts/model";
import { ins } from "../../modules/capture-ui/ins";

type HintState = { kind: "pending" } | { kind: "hint"; hint: Hint };

interface PickerState {
  person: string | null;
  rows: ConversationRef[];
  latestMine: ConversationRef;
  /** the capture just made: it stays unless "Continue" can move it without loss */
  fresh: string;
  /** what "Continue" does with the fresh capture (null while it is worked out) */
  plan: MovePlan["kind"] | null;
}

export interface ScanConversationDeps {
  repo: LeadRepo;
  eventId: string | null;
  label: string;
  questionnaire: { questions: readonly { id: string; type: string; intention?: boolean }[] } | null;
  /** discard a fresh capture whose data moved into another conversation (flow.undo without restore) */
  discard: (leadId: string) => Promise<void>;
  /** a new conversation was created here (a rescan of a known code): show the capture toast */
  onCreated: (leadId: string, o: { name: string | null; company: string | null }) => void;
  /** a card's provisional on-device e-mail (capture_meta; never in the synced lead) */
  provisionalEmail?: (leadId: string) => Promise<string | null>;
  /** "replace" from a form (type-in): Continue leaves the form */
  navigate?: "push" | "replace";
  /** the capture was made in desk mode (card pile at a desk): no return-visit picker, a "known" badge instead */
  desk?: (leadId: string) => boolean;
}

type LeadFull = LeadRow &
  FreshLead & { intention: string | null; owner_user_id: string | null; owner_label: string | null };
const personName = (r: Pick<LeadRow, "first_name" | "last_name"> | null) =>
  r ? [r.first_name, r.last_name].filter(Boolean).join(" ") || null : null;

export function useScanConversations(d: ScanConversationDeps) {
  const s = useSession();
  const { t: tr, lang } = useI18n();
  const [hints, setHints] = useState<Record<string, HintState>>({});
  // D36: the customer recognition of each capture, shown quietly in the same hint slot ("Customer · Anna")
  const [accounts, setAccounts] = useState<Record<string, Label>>({});
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [known, setKnown] = useState<ReadonlySet<string>>(new Set());
  const deps = useRef(d);
  deps.current = d;
  const asked = useRef(new Set<string>()); // one picker per capture
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );

  const setHint = useCallback((leadId: string, h: HintState | null) => {
    if (!live.current) return;
    setHints((cur) => {
      const next = { ...cur };
      if (h) next[leadId] = h;
      else delete next[leadId];
      return next;
    });
  }, []);

  const db = () => deps.current.repo.device.db;
  const getLead = (id: string) => db().getOptional<LeadFull>("SELECT * FROM leads WHERE id = ?", [id]);

  /** Conversations on the phone (own; managers: the event's) that are clearly this visitor. */
  const localRefs = useCallback(async (fresh: LeadFull, email: string | null): Promise<ConversationRef[]> => {
    const { eventId, label, questionnaire } = deps.current;
    if (!eventId) return [];
    const mail = (email ?? fresh.email ?? "").trim();
    if (!fresh.raw_qr && !mail) return [];
    const rows = await db().getAll<LeadFull>(
      "SELECT * FROM leads WHERE event_id = ? AND deleted_at IS NULL AND id <> ? AND ((? <> '' AND raw_qr = ?) OR (? <> '' AND lower(email) = lower(?)))",
      [eventId, fresh.id, fresh.raw_qr ?? "", fresh.raw_qr ?? "", mail, mail],
    );
    return rows
      .filter((r) => clearlySameVisitor(fresh, r, eventId, mail || null))
      .map((r) => ({
        id: r.id,
        ownerUserId: r.owner_user_id,
        ownerLabel: r.owner_label ?? r.captured_by,
        capturedAt: r.captured_at,
        intention: topicOf(r, questionnaire),
        mine: r.captured_by === (label || "booth"),
        personName: personName(r),
        onPhone: true,
      }));
  }, []);

  /**
   * The lookup starts at DECODE time (the code's keys and name exist before the lead is stored),
   * so the colleague label can be in the toast within the 1.5-s budget from the capture.
   */
  const pre = useRef(new Map<string, { at: number; keys: string; p: ReturnType<typeof lookup> }>());
  const prefetch = useCallback(
    (payload: string, source: "badge" | "qr") => {
      const { eventId } = deps.current;
      if (!eventId || !isOnline()) return;
      const raw = payload.trim();
      const d = decodeBadge(raw);
      const fields = d.kind === "vcard" || d.kind === "mecard" ? d.fields : null;
      const keys = captureKeys({ eventId, source, rawQr: raw, email: fields?.email ?? null });
      if (!keys.length) return;
      const now = Date.now();
      for (const [k, v] of pre.current) if (now - v.at > 10_000) pre.current.delete(k);
      pre.current.set(raw, {
        at: now,
        keys: keys.join(","),
        p: lookup(
          s.apiBase,
          eventId,
          keys,
          fields ? { first: fields.firstName ?? null, last: fields.lastName ?? null } : undefined,
        ),
      });
    },
    [s.apiBase],
  );

  /** Lookup rows the phone can verify by the visitor's name (own leads, the team view, or the server's name check). */
  const remoteRefs = useCallback(
    async (fresh: LeadFull, keys: string[]): Promise<ConversationRef[] | null> => {
      const { eventId } = deps.current;
      if (!eventId || !keys.length || !isOnline()) return null;
      const early = fresh.raw_qr ? pre.current.get(fresh.raw_qr.trim()) : undefined;
      const answer =
        early && early.keys === keys.join(",") && Date.now() - early.at < 10_000
          ? await early.p
          : await lookup(s.apiBase, eventId, keys, { first: fresh.first_name, last: fresh.last_name });
      const refs = lookupRefs(answer);
      if (!refs?.length) return refs;
      const ids = refs.map((r) => r.id);
      const marks = ids.map(() => "?").join(",");
      const names = new Map<string, string | null>();
      for (const r of await db().getAll<{ id: string; n: string | null }>(
        `SELECT id, person_name AS n FROM team_conversations WHERE id IN (${marks})`,
        ids,
      ))
        names.set(r.id, r.n);
      for (const r of await db().getAll<LeadFull>(`SELECT * FROM leads WHERE id IN (${marks})`, ids))
        names.set(r.id, personName(r));
      return verifiedRefs(refs, names, fresh);
    },
    [s.apiBase],
  );

  const openPicker = useCallback(
    async (fresh: LeadFull, decision: Extract<ReturnType<typeof returnDecision>, { kind: "picker" }>) => {
      asked.current.add(fresh.id);
      // @relation(US-209-AC2, scope=range_start)
      // The picker asked at the booth; the list does not ask again after the sync
      void kvSet(db(), samePersonKey(fresh.id), "asked").catch(() => {});
      // @relation(US-209-AC2, scope=range_end)
      setHint(fresh.id, null);
      if (!live.current) return;
      setPicker({
        person: personName(fresh),
        rows: decision.rows,
        latestMine: decision.latestMine,
        fresh: fresh.id,
        plan: null,
      });
      const plan = await planFor(fresh.id, decision.latestMine).catch(() => null);
      setPicker((cur) => (cur && cur.fresh === fresh.id ? { ...cur, plan: plan?.kind ?? "keep" } : cur));
    },
    [setHint],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  /** desk mode marks the capture "known" (no picker); the list offers the match from local_kv. */
  const markKnown = useCallback((freshId: string, target: ConversationRef) => {
    asked.current.add(freshId);
    ins("conv.known", { key: freshId, other: target.id });
    void kvSet(db(), knownKey(freshId), target.id).catch((e) =>
      ins("conv.known.failed", { key: freshId, err: String(e) }),
    );
    if (live.current) setKnown((cur) => new Set(cur).add(freshId));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Background check after a capture: picker for my own earlier conversation, else the colleague hint. */
  const resolve = useCallback(
    async (leadId: string) => {
      const { eventId, provisionalEmail } = deps.current;
      if (!eventId) return;
      const fresh = await getLead(leadId);
      if (!fresh || fresh.deleted_at) return;
      const email =
        fresh.email ??
        (fresh.source === "card" && provisionalEmail ? await provisionalEmail(leadId).catch(() => null) : null);
      const keys = captureKeys({ eventId, source: fresh.source, rawQr: fresh.raw_qr, email });
      const local = await localRefs(fresh, email);
      const desk = deps.current.desk?.(leadId) === true;
      const first = returnDecision(local, { freshId: leadId, nowMs: Date.now(), desk });
      if (first.kind === "same_capture") return setHint(leadId, null);
      if (first.kind === "known" && !asked.current.has(leadId)) return markKnown(leadId, first.latestMine);
      if (first.kind === "picker" && !asked.current.has(leadId)) {
        void openPicker(fresh, first);
        // colleagues' conversations join the rows in place when the lookup answers in time
        const remote = await remoteRefs(fresh, keys);
        if (!remote || !live.current) return;
        const next = returnDecision(dedupe([...local, ...remote]), { freshId: leadId, nowMs: Date.now() });
        if (next.kind === "picker")
          setPicker((cur) => (cur && cur.fresh === leadId ? { ...cur, rows: next.rows } : cur));
        return;
      }
      const online = keys.length > 0 && isOnline();
      if (online) setHint(leadId, { kind: "pending" });
      const remote = online ? await remoteRefs(fresh, keys) : null;
      const all = dedupe([...local, ...(remote ?? [])]);
      const decision = returnDecision(all, { freshId: leadId, nowMs: Date.now(), desk });
      if (decision.kind === "picker" && !asked.current.has(leadId)) return void openPicker(fresh, decision);
      if (decision.kind === "known" && !asked.current.has(leadId)) return markKnown(leadId, decision.latestMine);
      const hint = colleagueHint(all, { freshId: leadId, lang });
      setHint(
        leadId,
        hint
          ? {
              kind: "hint",
              hint: {
                ...hint,
                personName: hint.personName ?? all.find((c) => c.id === hint.conversationId)?.personName ?? null,
              },
            }
          : null,
      );
    },
    [localRefs, remoteRefs, openPicker, markKnown, lang, setHint], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** customer recognition for the toast (cache at once, server within its budget); never blocks the capture. */
  const recognise = useCallback(
    async (leadId: string) => {
      const { eventId } = deps.current;
      if (!eventId) return;
      const fresh = await getLead(leadId);
      if (!fresh || fresh.deleted_at) return;
      const l = await recogniseCapture(
        { api: s.api ?? null, local: db(), eventId, online: isOnline() },
        { company: fresh.company, email: fresh.email, website: fresh.website ?? null },
      );
      if (l && live.current) setAccounts((cur) => ({ ...cur, [leadId]: l }));
    },
    [s.api],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  /** After any capture that stored a lead (badge, QR, card, import). Never awaited by the capture path. */
  const captured = useCallback(
    (leadId: string) => {
      void recognise(leadId).catch(() => {});
      void resolve(leadId).catch(() => setHint(leadId, null));
    },
    [resolve, setHint, recognise],
  );

  /** A rescan: the same decode + create as QuickScan, without its duplicate check (a new conversation at once). */
  const createFrom = useCallback(async (payload: string) => {
    const { repo, eventId, label, onCreated } = deps.current;
    if (!eventId) return null;
    const fresh = Object.assign(Object.create(repo) as LeadRepo, { findDuplicate: async () => null });
    const o = await new QuickScan(fresh, { eventId, capturedBy: label || "booth" }).code(payload, "badge");
    if (!o || (o.kind !== "captured" && o.kind !== "badge_queued")) return null;
    onCreated(o.leadId, {
      name: o.kind === "captured" ? o.name : null,
      company: o.kind === "captured" ? o.company : null,
    });
    return o.leadId;
  }, []);

  /**
   * A code scan the capture flow's local duplicate check matched (nothing created yet). "same" = the identical code of my
   * own capture on this phone within the same-capture window (an accidental double scan): the caller keeps
   * "Already in your list". Otherwise the visitor is a new conversation at once and goes through `resolve`.
   */
  const duplicate = useCallback(
    async (o: { leadId: string; at: string; by: string }, payload: string): Promise<"same" | "new"> => {
      const { label } = deps.current;
      const row = await getLead(o.leadId);
      if (
        row &&
        o.by === (label || "booth") &&
        row.raw_qr === payload.trim() &&
        Date.now() - Date.parse(o.at) <= 120_000
      )
        return "same";
      const leadId = await createFrom(payload);
      if (leadId) captured(leadId);
      return "new";
    },
    [createFrom, captured], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** What happens to the fresh capture when the user joins `target` (pure rule: model.movePlan). */
  async function planFor(freshId: string, target: ConversationRef): Promise<MovePlan | null> {
    const fresh = await getLead(freshId);
    if (!fresh) return null;
    const notes =
      (await db().getOptional<{ n: number }>("SELECT count(*) AS n FROM note_entries WHERE lead_id = ?", [freshId]))
        ?.n ?? 0;
    const own = target.mine ? await getLead(target.id) : null;
    if (own) return movePlan(fresh, { noteCount: notes, target: { kind: "own", row: own } });
    const team = await db().getOptional<{ person_name: string | null; company: string | null }>(
      "SELECT person_name, company FROM team_conversations WHERE id = ?",
      [target.id],
    );
    return movePlan(fresh, {
      noteCount: notes,
      target: {
        kind: "colleague",
        personName: team?.person_name ?? target.personName ?? null,
        company: team?.company ?? null,
      },
    });
  }

  /** Move the fresh capture into `target` when nothing is lost, else keep it. Returns true when it was kept. */
  const joinConversation = useCallback(async (freshId: string, target: ConversationRef): Promise<boolean> => {
    const plan = await planFor(freshId, target).catch(() => null);
    if (!plan || plan.kind === "keep") return true;
    const { repo } = deps.current;
    try {
      if (target.mine) {
        if (Object.keys(plan.contact).length) await repo.updateContact(target.id, plan.contact);
        if (plan.rating) await repo.setRating(target.id, plan.rating as never);
        if (plan.contactType) await repo.setContactType(target.id, plan.contactType as never);
      }
      await deps.current.discard(freshId);
      return false;
    } catch {
      return true; // a failed move keeps the fresh capture: never lose it
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const go = useCallback((target: ConversationRef, kept: boolean) => {
    rememberConversation(target.id, {
      personName: target.personName ?? null,
      ownerLabel: target.ownerLabel,
      topic: target.intention,
      capturedAt: target.capturedAt,
    });
    const to = `/conversation/${target.id}?focus=1${kept ? "&kept=1" : ""}`;
    if (deps.current.navigate === "replace") router.replace(to as never);
    else router.push(to as never);
  }, []);

  /** Toast slots for the toast of `leadId` (the camera screen passes them to DS Toast v2). */
  const slotsFor = useCallback(
    (leadId: string | undefined): { hint?: ReactNode; reserveHint: boolean } => {
      const h = leadId ? hints[leadId] : undefined;
      const acc = leadId ? accounts[leadId] : undefined;
      // "Customer · Anna" / "Possible customer: X?" in the colleague-label slot (no new row: D24 / D27)
      const accText = toastAccountText(acc, (k, p) => tr(k as never, p));
      if (leadId && acc && (!h || h.kind === "pending")) {
        return {
          reserveHint: true,
          hint: (
            <ConversationHint
              testID="toast-account"
              text={accText!}
              {...(acc.possible
                ? {
                    actionLabel: tr("keyacc.confirm"),
                    onAction: () => {
                      setAccounts((cur) => ({ ...cur, [leadId]: { ...acc, possible: false, ownerName: null } }));
                      void rememberConfirm(db(), leadId).catch(() => {});
                    },
                  }
                : {})}
            />
          ),
        };
      }
      if (!h || !leadId) return { reserveHint: false };
      if (h.kind === "pending") return { reserveHint: true };
      const { hint } = h;
      const topic = hint.topic ?? tr("topic.none");
      const colleague = hint.name
        ? tr("dup.label", { name: hint.name, time: hint.time, topic })
        : tr("dup.label.anon", { time: hint.time, topic });
      return {
        reserveHint: true,
        hint: (
          <ConversationHint
            text={accText ? `${accText} · ${colleague}` : colleague}
            actionLabel={hint.name ? tr("dup.add", { name: hint.name }) : tr("dup.add.anon")}
            onAction={() => {
              setHint(leadId, null);
              const target: ConversationRef = {
                id: hint.conversationId,
                ownerUserId: null,
                ownerLabel: hint.ownerLabel,
                capturedAt: hint.capturedAt ?? "",
                intention: hint.topic,
                mine: false,
                personName: hint.personName ?? null,
              };
              void joinConversation(leadId, target).then((kept) => go(target, kept));
            }}
          />
        ),
      };
    },
    [hints, accounts, tr, setHint, joinConversation, go], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const continueWith = (target: ConversationRef) => {
    const p = picker;
    setPicker(null);
    if (!p) return;
    void joinConversation(p.fresh, target).then((kept) => go(target, kept));
  };

  const sheet = (
    <ConversationPicker
      open={!!picker}
      person={picker?.person ?? null}
      rows={picker?.rows ?? []}
      plan={picker?.plan ?? null}
      onContinue={() => picker && continueWith(picker.latestMine)}
      onPick={(row) => continueWith(row)}
      onNew={() => setPicker(null) /* the fresh capture already is the new conversation */}
      docked={deps.current.navigate !== "replace"}
    />
  );

  return { captured, duplicate, prefetch, slotsFor, sheet, pickerOpen: !!picker, known };
}
