# Public API and webhooks

The public API is versioned under `/v1` and has the same permissions as the console ([ADR-036](adr/036-api-parity-with-the-console.md)).

Reference: `GET /v1/docs` (static HTML) and `GET /v1/openapi.json` (OpenAPI 3.1, generated from the
domain schemas; a copy is in `docs/api/`, rebuilt by `node tools/api/build-docs.ts` and checked for drift
by the unit tests). Errors are RFC 9457 problem details; lists use opaque cursors.

```bash
# an owner or admin issues a workspace API key (shown once); scopes = policy actions
curl -X POST localhost:8787/api/api-keys -H "authorization: Bearer $OWNER" -H 'content-type: application/json' \
  -d '{"name":"crm-bridge","scopes":["lead.read","lead.capture","webhook.manage"]}'   # -> {id, key: "lfk_..."}

# use the key directly ...
curl localhost:8787/v1/leads?limit=50 -H "authorization: Bearer $KEY"
# ... or trade it for a 1 h OAuth 2.1 access token (client credentials, optional scope narrowing)
curl -X POST localhost:8787/v1/oauth/token -d grant_type=client_credentials \
  -d client_id=$KEY_ID -d client_secret=$KEY -d scope=lead.read                      # -> {access_token: "lfat_...", ...}

# creates take an Idempotency-Key; updates need If-Match with the lead's ETag ("v<revision>": content,
# status and CRM state). Consent is read-only here (captured at the booth); capturedAt within 90 days.
curl -X POST localhost:8787/v1/leads -H "authorization: Bearer $KEY" -H "idempotency-key: $(uuidgen)" \
  -H 'content-type: application/json' -d '{"eventId":"...","contact":{"lastName":"Muster","email":"m@example.com"}}'
curl -X PATCH localhost:8787/v1/leads/$ID -H "authorization: Bearer $KEY" -H 'if-match: "v3"' \
  -H 'content-type: application/json' -d '{"contact":{"phone":"+49 511 123"}}'          # fill_empty by default

# change feed in commit order: keep nextCursor (always set) and poll with it
curl "localhost:8787/v1/leads?sort=updatedAt&cursor=$CURSOR" -H "authorization: Bearer $KEY"

# subscribe to events: lead.created, lead.completed, lead.review_required, lead.synced, lead.sync_failed, export.ready
# (lead.* needs lead.read, export.ready lead.export). The endpoint first gets a signed
# {"type":"webhook.verification","data":{"challenge":"..."}} and must answer 2xx with {"challenge":"..."};
# until then status is "unverified" (retry: POST /v1/webhooks/{id}/verify).
curl -X POST localhost:8787/v1/webhooks -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/hooks/leadfair","eventTypes":["lead.created","lead.synced"]}'  # -> {id, status, secret: "whsec_..."}
```

Deliveries follow Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`;
one signature per secret still inside its rotation overlap). Payloads are thin (ids, states, `version` =
the lead's revision, the resource URL; fetch the lead through `/v1`). A 2xx within 5 s counts; otherwise
retries back off 10 s x 3^n (cap 1 h, +-25 %) for 24 h, then the delivery is dead (`GET
/v1/webhooks/{id}/deliveries?status=dead`, redeliver with `POST .../deliveries/{deliveryId}/redeliver`).
410 Gone or 5 dead letters in a row disable the subscription (re-enable with PATCH; events emitted while
it was disabled are not kept). Targets must be public HTTPS addresses on port 443 or 8443
(`packages/egress`: checked on save and on every connect, DNS pinned). An API key sees and manages only
the subscriptions it created (owner/admin all; URL query strings only for the creator); revoking the key
disables them. Deliveries run in their own worker pool, rate-limited per workspace; a maintenance job
(every minute) re-enqueues deliveries whose job died, purges expired export files and applies retention.
Verify a delivery (Node.js):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

// secret = "whsec_..." from POST /v1/webhooks; body = the raw request body (string)
export function verify(secret, headers, body, toleranceSec = 300) {
  const id = headers["webhook-id"], ts = headers["webhook-timestamp"], sigs = headers["webhook-signature"];
  if (!id || !ts || !sigs || Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSec) return false;
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest();
  return sigs.split(" ").some((s) => {
    const [v, b64] = s.split(",");
    const got = Buffer.from(b64 ?? "", "base64");
    return v === "v1" && got.length === expected.length && timingSafeEqual(got, expected);
  });
}
```

| Variable | Default | Meaning |
|---|---|---|
| `OAUTH_TOKEN_SECRET` | random per process (local only) | HS256 key for `lfat_` access tokens, >= 32 random characters; **required** with `NODE_ENV=production` or any `LEADFAIR_ENV` other than dev/local/test |
| `OAUTH_TOKEN_TTL_SEC` | 3600 | access token lifetime |
| `API_RATE_BURST` / `API_RATE_PER_SEC` | 50 / 10 | token bucket per API key (per API process) |
| `API_TENANT_RATE_BURST` / `API_TENANT_RATE_PER_SEC` | 500 / 100 | token bucket per workspace |
| `WEBHOOK_TIMEOUT_MS` | 5000 | total deadline of one delivery (DNS, connect, TLS, response head) |
| `WEBHOOK_CONCURRENCY` | 4 | slots of the webhook worker pool (separate from `JOB_CONCURRENCY`, which the CRM push uses) |
| `WEBHOOK_RETENTION_DAYS` | 30 | finished deliveries, their attempts and webhook outbox rows are deleted after this |
| `WEBHOOK_EGRESS_ALLOW_HTTP` / `WEBHOOK_EGRESS_ALLOW_PRIVATE` | false | local development only (http and private targets); refused in production |
| `PUBLIC_API_URL` | request origin (dev) | base URL in the OpenAPI `servers` entry, the OAuth metadata and the tokens' issuer; **required** in production |
| `JOB_NAMESPACE` | `lf` | graphile-worker job namespace (keeps parallel test runs and worktrees apart) |

