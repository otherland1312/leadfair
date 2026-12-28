// RFC 9457 problem details for the public API (SPEC-17). Every /v1 error is
// `application/problem+json` with a stable `code`, the request id, and (for validation errors)
// per-field `errors`. Internal details (stack, SQL, provider text) never reach the body.
import type { z } from "zod";

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  409: "Conflict",
  410: "Gone",
  412: "Precondition Failed",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  428: "Precondition Required",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

export class ApiProblem extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string | undefined;
  readonly errors: { path: string; message: string }[] | undefined;
  readonly headers: Record<string, string>;
  constructor(
    status: number,
    code: string,
    detail?: string,
    opts: { errors?: { path: string; message: string }[]; headers?: Record<string, string> } = {},
  ) {
    super(detail ?? code);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.errors = opts.errors;
    this.headers = opts.headers ?? {};
  }
}

export const problem = (
  status: number,
  code: string,
  detail?: string,
  opts?: ConstructorParameters<typeof ApiProblem>[3],
): never => {
  throw new ApiProblem(status, code, detail, opts);
};

export const fromZod = (where: string, e: z.ZodError): ApiProblem =>
  new ApiProblem(400, "validation_failed", `invalid ${where}`, {
    errors: e.issues.slice(0, 50).map((i) => ({ path: [where, ...i.path.map(String)].join("."), message: i.message })),
  });

export function problemResponse(
  p: ApiProblem,
  requestId: string,
  instance: string,
  extraHeaders: Record<string, string> = {},
): Response {
  const body = {
    type: p.status === 500 ? "about:blank" : `urn:leadfair:problem:${p.code}`,
    title: TITLES[p.status] ?? "Error",
    status: p.status,
    ...(p.detail ? { detail: p.detail } : {}),
    instance,
    code: p.code,
    requestId,
    ...(p.errors ? { errors: p.errors } : {}),
  };
  return new Response(JSON.stringify(body), {
    status: p.status,
    headers: { "content-type": PROBLEM_CONTENT_TYPE, "cache-control": "no-store", ...extraHeaders, ...p.headers },
  });
}
