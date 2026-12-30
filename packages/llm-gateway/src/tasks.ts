// @relation(REQ-NF-063, scope=range_start)
// Task registry (SPEC-26 tasks.yaml equivalent). Model choice per task is config, gated by evals.
// aiAct: classification record per AI task.
export interface TaskConfig {
  model: string;
  promptVersion: string;
  maxTokens: number;
  effort: "low" | "medium" | "high";
  refusalFallback: boolean;
  // @relation(REQ-NF-004, scope=range_start)
  /** "off" for latency-bound tasks */
  thinking: "off" | "adaptive";
  // @relation(REQ-NF-004, scope=range_end)
  /** fast-path deadline for this task's single call (SPEC-08: 2.5 s) */
  timeoutMs: number;
  aiAct: string;
}
// @relation(REQ-NF-063, scope=range_end)

export const TASKS = {
  // ADR-008: Haiku 5.5 first for extraction ...
  "card.extract.fast": {
    model: "claude-haiku-5-5",
    promptVersion: "card-extract-v2",
    maxTokens: 2048,
    effort: "low",
    refusalFallback: false, // Haiku 5.5: no server-side fallback
    thinking: "off",
    timeoutMs: 2_500,
    aiAct: "minimal risk: transcription of printed contact data; no profiling, no decision",
  },
  // ... and Sonnet 5.5 as the low-confidence fallback (image input).
  "card.extract.slow": {
    model: "claude-sonnet-5-5",
    promptVersion: "card-extract-v2",
    maxTokens: 2048,
    effort: "low",
    refusalFallback: true, // applied on the direct route only (Bedrock: unconfirmed)
    thinking: "off",
    timeoutMs: 6_000,
    aiAct: "minimal risk: transcription of printed contact data; no profiling, no decision",
  },
  // @relation(US-248, scope=range_start)
  // Promises in a call note the user wrote, PROPOSED as tasks (the user confirms each; nothing is
  // created by the model). Text only, EU route.
  "note.promises": {
    model: "claude-haiku-5-5",
    promptVersion: "note-promises-v1",
    maxTokens: 1024,
    effort: "low",
    refusalFallback: false,
    thinking: "off",
    timeoutMs: 6_000,
    aiAct: "minimal risk: suggests follow-up tasks from the user's own note; the user decides, no profiling",
  },
  // @relation(US-248, scope=range_end)
  // @relation(US-346, scope=range_start)
  // A short personal follow-up mail drafted from the conversation's record only (notes, answers,
  // intention, promises, staff names, visitor language). Text only, EU route, tenant budget. The owner reviews, edits
  // and sends it from their own mailbox; leadfair never sends it. Grounding check + UWG guard run on the output
  // (apps/api/src/drafts/grounding.ts); eval set: packages/llm-gateway/fixtures/followup/.
  "followup.draft": {
    model: "claude-sonnet-5-5",
    promptVersion: "followup-draft-v2",
    maxTokens: 1500,
    effort: "low",
    refusalFallback: false,
    thinking: "off",
    // @relation(US-346, scope=range_start)
    // UX: draft ready in <= 10 s
    timeoutMs: 9_000,
    // @relation(US-346, scope=range_end)
    aiAct:
      "limited risk (Art. 50 transparency): drafts a mail for a person who reviews, edits and sends it; marked 'AI draft' in the UI; no profiling, no decision",
  },
  // @relation(US-346, scope=range_end)
  // @relation(US-346, scope=range_start)
  // Reply mode (no confirmed DOI): the draft is rendered from
  // staff data; the model writes at most ONE short personal sentence from topic labels only, checked strictly
  // (apps/api/src/drafts/reply.ts, grounding.ts personalFlags) and dropped on any finding.
  "followup.reply": {
    model: "claude-haiku-5-5",
    promptVersion: "followup-reply-v1",
    maxTokens: 200,
    effort: "low",
    refusalFallback: false,
    thinking: "off",
    timeoutMs: 6_000,
    aiAct:
      "limited risk (Art. 50 transparency): one personal sentence for a mail the user reviews and sends; marked 'AI draft'; no profiling, no decision",
  },
  // @relation(US-346, scope=range_end)
  // @relation(US-346, scope=range_start)
  // Independent verifier pass over a followup.draft output. Own
  // prompt; lists every claim of the kept text with the staff facts that support it; the strike decision is
  // deterministic (apps/api/src/drafts/grounding.ts applyVerification). Haiku for latency (draft + verify <= 10 s);
  // eval-gated: switch to Sonnet if recorded outputs show missed claims.
  "followup.verify": {
    model: "claude-haiku-5-5",
    promptVersion: "followup-verify-v2",
    maxTokens: 2000,
    effort: "low",
    refusalFallback: false,
    thinking: "off",
    timeoutMs: 6_000,
    aiAct:
      "minimal risk: checks a draft against the conversation's record; removes unsupported sentences; no profiling, no decision about a person",
  },
  // @relation(US-346, scope=range_end)
} as const satisfies Record<string, TaskConfig>;
export type TaskName = keyof typeof TASKS;
