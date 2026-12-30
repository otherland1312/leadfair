// @relation(US-122, scope=file)
// "Send me a new link". The server answers 202 `{ sent: true }` whether or not the address is known
// (no account enumeration), so the phone may say "sent" only when that answer arrived. No network, no answer
// within the deadline, a gateway error or a page that is not the API's answer all mean "No connection to the
// server — try again" (never a silent "sent"). Pure: unit-tested with a fetch double.
import { HttpError } from "@leadfair/capture-core";
import { withDeadline, type SessionApi } from "./client.ts";

export type LinkOutcome = "sent" | "noConnection" | "busy";

export async function requestSignInLink(
  api: Pick<SessionApi, "post">,
  email: string,
  language: "de" | "en",
  deadlineMs = 10_000,
): Promise<LinkOutcome> {
  try {
    const r = await withDeadline(
      api.post<{ sent?: unknown } | null>("/api/auth/link", { email: email.trim(), language, purpose: "app" }),
      deadlineMs,
      "link",
    );
    return r && r.sent === true ? "sent" : "noConnection";
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) return "busy";
    return "noConnection";
  }
}
