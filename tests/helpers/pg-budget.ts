// The Postgres connection budget of one integration-suite run, in ONE place.
// The test database server is shared by parallel suites (other worktrees, PowerSync instances), so
// every harness reserves its pool maxima against this budget and fails fast with a clear message
// when a test asks for more. Files run one at a time (--test-concurrency=1), so the budget bounds
// the whole run. Measure peaks with tools/db/conn-peak.ts.

/** Connections one integration run may open on the shared server (TEST_PG_MAX_CONNECTIONS). */
export const PG_BUDGET = Number(process.env.TEST_PG_MAX_CONNECTIONS ?? 48);
/** Plain pg.Clients outside the harness pools (sync role, admin, reset tool) per test file. */
export const LOOSE_CLIENTS = 4;
/** Owner pool (fixtures, assertions as table owner). */
export const OWNER_POOL = 2;
/**
 * graphile-worker needs `concurrency` + one LISTEN connection per runner (default + webhook
 * runner); one more for enqueue / maintenance. The harness adds both runners' concurrency.
 */
export const JOBS_POOL_EXTRA = 3;
/** Bounded wait for a pool connection in tests (pool exhaustion fails loudly, it never hangs). */
export const POOL_WAIT_MS = Number(process.env.TEST_PG_POOL_WAIT_MS ?? 10_000);

let reserved = 0;

/** Reserve `n` connections for one harness; returns the release function. */
export function reserve(label: string, n: number): () => void {
  if (reserved + n + LOOSE_CLIENTS > PG_BUDGET) {
    throw new Error(
      `${label} asks for ${n} Postgres connections; ${reserved} are reserved and ${LOOSE_CLIENTS} kept for plain clients, ` +
        `which exceeds the suite budget TEST_PG_MAX_CONNECTIONS=${PG_BUDGET} (tests/helpers/pg-budget.ts)`,
    );
  }
  reserved += n;
  let done = false;
  return () => {
    if (!done) reserved -= n;
    done = true;
  };
}

export const reservedConnections = () => reserved;
