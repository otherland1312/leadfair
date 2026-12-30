// Booth signals: one outbox for everything at the booth that needs a
// person's attention, delivered through pluggable channels (remote push and e-mail, Teams cards).
//
//   producer (sync apply hook, key-account rule, top-lead rule)
//     -> emitSignal(tx, SignalInput)          one booth_signal row per dedupe key, same transaction as the cause
//     -> job signal.fanout {tenantId, signalId}
//     -> one booth_signal_delivery row + job signal.deliver per channel that handles the kind
//     -> SignalChannel.deliver(SignalDelivery) -> SignalChannelResult (sent | skipped | retry | failed)
//
// Pointer only: a signal row holds ids, the colleague's first name and a dedupe key, never visitor data. The company
// name a channel shows is resolved at delivery time from the live conversation (`SignalView`), so an erased or
// deleted conversation sends nothing and the outbox never needs a visitor-data erasure path.
import { z } from "zod";

export const SIGNAL_KINDS = ["handover", "mention", "help", "key_account", "top_lead"] as const;
export const SignalKind = z.enum(SIGNAL_KINDS);
export type SignalKind = z.infer<typeof SignalKind>;

const Uuid = z.string().uuid();
/** stable, id-like text (hand-over id, note entry id, help request id, CRM account id); no free text */
const Ref = z.string().regex(/^[A-Za-z0-9._:@-]{1,200}$/);

/** What a producer hands to emitSignal(). */
export const SignalInput = z
  .object({
    kind: SignalKind,
    eventId: Uuid,
    /** the conversation the signal points at; null when the signal concerns no single conversation */
    leadId: Uuid.nullable(),
    /** the row that caused the signal: hand-over id, note entry id (mention), help request id, CRM account ref (key_account), lead id (top_lead) */
    sourceId: Ref,
    // @relation(US-229, scope=range_start)
    /**
     * Idempotency of the emit: one signal per (tenant, dedupeKey). Default `<kind>:<sourceId>`. passes
     * `key_account:<accountRef>:<eventId>:<YYYY-MM-DD>` (one alert per account, event and day).
     */
    dedupeKey: Ref.optional(),
    // @relation(US-229, scope=range_end)
    /** member user ids that must be notified personally (push, e-mail); empty = audience channels only (Teams) */
    recipients: z.array(Uuid).max(200).default([]),
    /** the colleague who caused it (hand-over giver, mention author, help requester, capturer); null = system */
    actorUserId: Uuid.nullable().default(null),
    /** the colleague's first name as shown to others (never a visitor name) */
    actorLabel: z.string().trim().max(100).nullable().default(null),
    /** after this instant nothing is delivered any more (help: request expiry; key_account: end of the event day) */
    expiresAt: z.string().datetime({ offset: true }).nullable().default(null),
  })
  .strict();
export type SignalInput = z.input<typeof SignalInput>;

/** A stored signal (booth_signal row) as channels receive it. */
export interface Signal {
  id: string;
  tenantId: string;
  eventId: string;
  kind: SignalKind;
  leadId: string | null;
  sourceId: string;
  dedupeKey: string;
  recipients: string[];
  actorUserId: string | null;
  actorLabel: string | null;
  createdAt: string;
  expiresAt: string | null;
}

/**
 * Display values resolved by the dispatcher at delivery time (pointer only): the company of the conversation
 * and the colleague's first name. Never visitor name, e-mail, phone, notes, rating score or consent data.
 */
export interface SignalView {
  company: string | null;
  actorFirstName: string | null;
}

/** One delivery attempt handed to a channel. */
export interface SignalDelivery {
  signal: Signal;
  view: SignalView;
  /** 1 on the first attempt */
  attempt: number;
  // @relation(US-249, scope=range_start)
  /** collapse / thread key shared with the live-sync local notification (never notify twice) */
  collapseKey: string;
  // @relation(US-249, scope=range_end)
}

export type SignalChannelResult =
  /** delivered (or handed to the provider) */
  | { status: "sent"; detail?: string }
  /** nothing to do for this signal on this channel (no device, card type off, help already answered) */
  | { status: "skipped"; reason: string }
  /** transient failure: the dispatcher retries with backoff (retryAfterMs overrides the backoff, e.g. 429 Retry-After) */
  | { status: "retry"; error: string; retryAfterMs?: number }
  /** permanent failure: dead letter, no retry */
  | { status: "failed"; error: string };

/**
 * A delivery channel (push / e-mail, Teams, the test channel). Implementations must be idempotent per
 * (signal, channel): the dispatcher delivers at least once (a crash after the send and before the outcome is
 * recorded repeats the call with the same signal id and collapseKey). Per-device or per-recipient fan-out inside
 * a channel (push to each of M's devices) is the channel's own job and must be idempotent on (signal id, target).
 */
export interface SignalChannel {
  /** stable id, stored per delivery row: lower case, [a-z0-9_.-], max 40 (e.g. "push", "mail", "teams", "test") */
  readonly id: string;
  /** the kinds this channel handles; the dispatcher creates no delivery for other kinds */
  readonly kinds: readonly SignalKind[];
  deliver(d: SignalDelivery): Promise<SignalChannelResult>;
}

/** The collapse key of a signal: kind + source, so the live-sync notification of the same item collapses with the push. */
export const signalCollapseKey = (s: Pick<Signal, "kind" | "sourceId">): string => `${s.kind}:${s.sourceId}`;

/** Default dedupe key of an emit. */
export const signalDedupeKey = (i: Pick<SignalInput, "kind" | "sourceId" | "dedupeKey">): string =>
  i.dedupeKey ?? `${i.kind}:${i.sourceId}`;

export const SIGNAL_CHANNEL_ID = /^[a-z][a-z0-9_.-]{0,39}$/;
