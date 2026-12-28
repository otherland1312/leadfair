// API client: bearer token + selected workspace (X-Tenant-Id). The token lives in sessionStorage
// (cleared when the tab closes); nothing else about the user is stored in the browser.
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  constructor(status: number, code: string, extra: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const KEY = "lc.console.session";
interface Session {
  token: string | null;
  tenantId: string | null;
}
let session: Session = load();
const listeners = new Set<() => void>();

function load(): Session {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) {
      const s = JSON.parse(raw) as Partial<Session>;
      return {
        token: typeof s.token === "string" ? s.token : null,
        tenantId: typeof s.tenantId === "string" ? s.tenantId : null,
      };
    }
  } catch {
    /* storage blocked: memory only */
  }
  return { token: null, tenantId: null };
}

function save() {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(session));
  } catch {
    /* memory only */
  }
  for (const l of listeners) l();
}

export const getSession = () => session;
export const onSession = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export function setToken(token: string | null) {
  session = { token, tenantId: token ? session.tenantId : null };
  save();
}
export function setTenant(tenantId: string | null) {
  session = { ...session, tenantId };
  save();
}
export function signOut() {
  session = { token: null, tenantId: null };
  save();
}

function headers(json: boolean): Record<string, string> {
  const h: Record<string, string> = {};
  if (session.token) h.authorization = `Bearer ${session.token}`;
  if (session.tenantId) h["x-tenant-id"] = session.tenantId;
  if (json) h["content-type"] = "application/json";
  return h;
}

export async function api<T = unknown>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: headers(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "network");
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    if (res.status === 401 && session.token) signOut();
    const { error, ...extra } = (json ?? {}) as { error?: string };
    throw new ApiError(res.status, typeof error === "string" ? error : `http_${res.status}`, extra);
  }
  return json as T;
}

/** Authenticated download (exports, DSAR JSON): fetch with the bearer, then save the blob. */
export async function download(path: string, filename: string, init?: { method?: "GET" | "POST"; body?: unknown }) {
  const res = await fetch(path, {
    method: init?.method ?? "GET",
    headers: headers(init?.body !== undefined),
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new ApiError(res.status, (j as { error?: string }).error ?? `http_${res.status}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return blob;
}
