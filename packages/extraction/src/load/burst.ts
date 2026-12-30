// @relation(REQ-NF-004, REQ-NF-012, scope=file)
// Load-shape model of SPEC-08 under burst (burst profile): the real CardPipeline
// runs against a mocked LLM with configurable latency and a provider concurrency quota, in virtual
// time. Scans arrive at a fixed rate; each calls the synchronous API path (fast deadline, total
// budget, admission gate). Scans that come back queued (202) or not authoritative go to a FIFO
// backfill queue drained by W workers with graphile-style exponential backoff on rate limits.
// This checks the queueing logic, not real provider capacity: the numbers it produces are only
// as good as the latency/quota inputs (replace them with measured values).
import { LLMError, type LLMClient, type LLMRequest, type LLMResponse } from "@leadfair/llm-gateway";
import { CardPipeline, ExtractionQueuedError, needsAuthoritativeRerun } from "../pipeline.ts";
import { modelCardJson } from "../testing.ts";
import { VirtualClock } from "./virtual-clock.ts";

export interface BurstConfig {
  ratePerSec: number;
  durationSec: number;
  /** [min, max] uniform latency per model, ms */
  haikuMs: [number, number];
  sonnetMs: [number, number];
  /** share of scans whose fast result is uncertain and escalates to Sonnet */
  escalationRate: number;
  /** provider-side concurrent request quota (above it: 429) */
  quotaConcurrent: number;
  /** API process admission gate (sync extractions in flight) */
  syncMaxInFlight: number;
  /** backfill job workers */
  workers: number;
  fastDeadlineMs?: number;
  totalDeadlineMs?: number;
  seed?: number;
}

export interface BurstReport {
  scans: number;
  servedSync: number;
  queued: Record<string, number>;
  /** first usable fields (sync answers only; queued scans show the device pre-fill instead) */
  firstUsableP95Ms: number;
  /** API response time incl. 202 answers */
  apiResponseP95Ms: number;
  apiResponseMaxMs: number;
  authoritativeP50Ms: number;
  authoritativeP95Ms: number;
  authoritativeMaxMs: number;
  maxQueueDepth: number;
  maxProviderInFlight: number;
  rateLimited: number;
  completed: number;
  virtualDurationMs: number;
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

/** Small deterministic PRNG (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CARD_TEXT = "Erika Muster\nMuster GmbH\ne@muster.example\n+49 511 1234567";
const input = (id: number, esc: boolean) => ({
  ocrText: `${CARD_TEXT}\nscan ${id}${esc ? " #esc" : ""}`,
  image: { mediaType: "image/jpeg" as const, base64: "AA==" },
});
const good = modelCardJson({
  fields: { given_name: "Erika", family_name: "Muster", company: "Muster GmbH" },
  emails: ["e@muster.example"],
  phones: [{ value: "+49 511 1234567" }],
});
const uncertain = modelCardJson({
  fields: { given_name: "Erika", family_name: { value: "Muster", confidence: 0.5 }, company: "Muster GmbH" },
  emails: ["e@muster.example"],
});

class MockLLM implements LLMClient {
  inFlight = 0;
  maxInFlight = 0;
  rateLimited = 0;
  private clock: VirtualClock;
  private cfg: BurstConfig;
  private rand: () => number;
  constructor(clock: VirtualClock, cfg: BurstConfig) {
    this.clock = clock;
    this.cfg = cfg;
    this.rand = rng(cfg.seed ?? 1);
  }
  async complete(req: LLMRequest): Promise<LLMResponse> {
    if (this.inFlight >= this.cfg.quotaConcurrent) {
      this.rateLimited++;
      await this.clock.sleep(30, req.signal).catch(() => {});
      throw new LLMError("rate_limit", "429 (mock quota)", 429);
    }
    const [lo, hi] = req.model === "claude-sonnet-5-5" ? this.cfg.sonnetMs : this.cfg.haikuMs;
    const ms = lo + this.rand() * (hi - lo);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await this.clock.sleep(ms, req.signal);
    } catch {
      throw new LLMError("aborted", "aborted");
    } finally {
      this.inFlight--;
    }
    const esc = req.user.some((u) => u.type === "text" && u.text.includes("#esc"));
    const text = req.model === "claude-haiku-5-5" && esc ? uncertain : good;
    return {
      text,
      stopReason: "end_turn",
      model: req.model,
      route: "mock-eu",
      region: "eu",
      usage: { inputTokens: 300, outputTokens: 250, cachedTokens: 1200 },
      latencyMs: Math.round(ms),
      replayed: false,
      requestHash: "mock",
    };
  }
}

export async function simulateBurst(cfg: BurstConfig): Promise<BurstReport> {
  const clock = new VirtualClock();
  const llm = new MockLLM(clock, cfg);
  const pipeline = new CardPipeline(llm, { clock, maxInFlight: cfg.syncMaxInFlight });
  const pick = rng((cfg.seed ?? 1) + 7);
  const ctx = { tenant: { id: "t", residency: "eu" as const } };
  const total = Math.round(cfg.ratePerSec * cfg.durationSec);
  const firstUsable: number[] = [];
  const apiResponse: number[] = [];
  const authoritative: number[] = [];
  const queued: Record<string, number> = {};
  let servedSync = 0;
  let completed = 0;

  // Backfill queue (graphile-worker model): FIFO, `workers` concurrent, backoff e^attempt s.
  const queue: { id: number; arrival: number; esc: boolean; attempt: number }[] = [];
  let maxQueueDepth = 0;
  let busy = 0;
  const pump = () => {
    while (busy < cfg.workers && queue.length) {
      const job = queue.shift()!;
      busy++;
      void (async () => {
        try {
          await pipeline.extract(input(job.id, job.esc), ctx);
          authoritative.push(clock.now() - job.arrival);
          completed++;
        } catch {
          job.attempt++;
          const backoff = Math.exp(Math.min(job.attempt, 6)) * 1000;
          void clock.sleep(backoff).then(() => {
            queue.push(job);
            maxQueueDepth = Math.max(maxQueueDepth, queue.length);
            pump();
          });
        } finally {
          busy--;
          pump();
        }
      })();
    }
  };
  const enqueue = (job: { id: number; arrival: number; esc: boolean; attempt: number }) => {
    queue.push(job);
    maxQueueDepth = Math.max(maxQueueDepth, queue.length);
    pump();
  };

  for (let i = 0; i < total; i++) {
    const arrival = (i * 1000) / cfg.ratePerSec;
    const esc = pick() < cfg.escalationRate;
    void clock.sleep(arrival).then(async () => {
      const t0 = clock.now();
      try {
        const r = await pipeline.extract(input(i, esc), ctx, {
          sync: true,
          fastDeadlineMs: cfg.fastDeadlineMs ?? 2500,
          totalDeadlineMs: cfg.totalDeadlineMs ?? 7500,
        });
        apiResponse.push(clock.now() - t0);
        servedSync++;
        firstUsable.push(r.timings.firstUsableMs);
        // Same decision as the API: a non-authoritative answer queues an authoritative re-run.
        if (!needsAuthoritativeRerun(r)) {
          authoritative.push(r.timings.totalMs);
          completed++;
        } else enqueue({ id: i, arrival: t0, esc, attempt: 0 });
      } catch (e) {
        apiResponse.push(clock.now() - t0);
        const reason = e instanceof ExtractionQueuedError ? e.reason : "error";
        queued[reason] = (queued[reason] ?? 0) + 1;
        enqueue({ id: i, arrival: t0, esc, attempt: 0 });
      }
    });
  }
  await clock.run();
  return {
    scans: total,
    servedSync,
    queued,
    firstUsableP95Ms: Math.round(pct(firstUsable, 95)),
    apiResponseP95Ms: Math.round(pct(apiResponse, 95)),
    apiResponseMaxMs: Math.round(Math.max(0, ...apiResponse)),
    authoritativeP50Ms: Math.round(pct(authoritative, 50)),
    authoritativeP95Ms: Math.round(pct(authoritative, 95)),
    authoritativeMaxMs: Math.round(Math.max(0, ...authoritative)),
    maxQueueDepth,
    maxProviderInFlight: llm.maxInFlight,
    rateLimited: llm.rateLimited,
    completed,
    virtualDurationMs: Math.round(clock.now()),
  };
}
