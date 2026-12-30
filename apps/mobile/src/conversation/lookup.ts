// @relation(US-208-AC1, US-208-AC2, US-208-AC3, US-209, scope=file)
// Online person lookup: POST /api/sync/person-lookup with hashed keys only (no
// e-mail in URLs or bodies). The phone gives up silently after `timing.lookup-timeout` (1.5 s, B3): a slow,
// failed or offline lookup is `null` = no label, and the capture is a new conversation as always.
import { PersonLookup, LOOKUP_BUDGET_MS } from "@leadfair/domain";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface LookupDeps {
  base: string;
  token: () => Promise<string | null>;
  online: () => boolean;
  fetch: FetchLike;
  budgetMs?: number;
}

/** null = no answer within the budget (or offline, signed out, refused): the caller shows no label. */
export async function lookupPerson(
  d: LookupDeps,
  eventId: string,
  keys: readonly string[],
  name?: { first: string | null; last: string | null },
): Promise<PersonLookup | null> {
  if (!keys.length || !eventId || !d.online()) return null;
  const budget = d.budgetMs ?? LOOKUP_BUDGET_MS;
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      resolve(null);
    }, budget);
  });
  const call = (async () => {
    const token = await d.token();
    if (!token) return null;
    const res = await d.fetch(`${d.base}/api/sync/person-lookup`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        event: eventId,
        keys: keys.slice(0, 4),
        ...(name && (name.first || name.last) ? { name } : {}),
      }),
      signal: ctl.signal,
    });
    if (!res.ok) return null;
    const parsed = PersonLookup.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  })().catch(() => null);
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
