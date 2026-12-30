// Response shapes of API endpoints that more than one console page reads. Kept by hand next to the API routes
// they mirror (apps/api/src/dashboard/routes.ts, apps/api/src/crm/routes.ts); pages type other calls locally.

/** One row of a breakdown: a key (or "none") and its count. */
export interface CountRow {
  key: string;
  count: number;
}

// @relation(REQ-F-072, US-351, scope=range_start)
/** GET /api/dashboard/analytics: live counters and the daily debrief. */
export interface Analytics {
  at: string;
  total: number;
  lastHour: number;
  today: number;
  hot: number;
  sync: Record<"synced" | "pending" | "review" | "error", number>;
  // @relation(US-356, scope=range_start)
  /** per-person rows only when the workspace switched them on; otherwise byUser is null */
  perPerson: boolean;
  // @relation(US-356, scope=range_end)
  byUser: CountRow[] | null;
  aLeads: number;
  promisesOpen: number;
  unassigned: number;
  inCrm: number;
  todayByType: CountRow[];
  todayByRating: (CountRow & { label?: { en: string; de: string } })[];
  doi: { confirmed: number; total: number };
  bySource: CountRow[];
  byEvent: (CountRow & { eventId: string })[];
  byHour: CountRow[];
}
// @relation(REQ-F-072, US-351, scope=range_end)

/** GET /api/integrations: one connected CRM (the fields the console reads). */
export interface Integration {
  id: string;
  kind: string;
  name: string;
}
