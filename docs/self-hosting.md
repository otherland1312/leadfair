# Self-hosting LeadFair

This page is for running LeadFair for your own organisation. For development on your machine see
[development.md](development.md). Every environment variable is listed and explained in
[`.env.example`](../.env.example). This page names the ones you must decide on.

## What you run

| Part | What it does | Notes |
|---|---|---|
| Postgres 17 | all data, row-level security per workspace | needs `wal_level = logical` for the sync database |
| API (`apps/api/src/server.ts`) | REST API, console, OAuth callbacks, incoming webhooks | one process per host, see "Limits" |
| Worker (`apps/api/src/worker.ts`) | CRM push, extraction backfill, mail, webhook delivery, retention | can also run inside the API process |
| PowerSync | streams the device-visible data to the phones | self-hosted container, configuration in `infra/powersync` |
| Identity provider | staff sign-in for the console and the phone (OpenID Connect) | tested with Zitadel |
| TLS reverse proxy | HTTPS for the API, the console and PowerSync | must set HSTS, LeadFair does not |
| Mail | double opt-in and follow-up mail from your domain | SMTP relay |
| LLM | card reading | optional: without it, staff type or confirm the fields |

The container image (`Dockerfile`) contains the API, the worker and the built console. `deploy/docker-compose.yml` is a
production-like starting point: OIDC sign-in, no development sign-in, every port on 127.0.0.1 except the reverse proxy,
and separate `worker` and `migrate` services. The `docker-compose.yml` in the root is for development only.

## Editions

`EDITION=selfhosted` (the default) has no licence gate: every feature works without a payment, and the billing pages
are hidden. `EDITION=hosted` turns on Stripe billing, seats and event passes. It is meant for the hosted service.

## Steps

1. **Secrets.** Copy `.env.example` to `.env` and run `pnpm setup:env`. It fills every secret with a generated value
   in the right format. Keep `.env` out of version control and back up `LEADFAIR_MASTER_KEY`: it protects CRM tokens,
   second-factor seeds, signing keys and hashes, and data sealed with it cannot be read without it.
2. **Database.** Create the roles and the database once with `pnpm db:bootstrap`, then apply the migrations with
   `pnpm db:migrate` on every update (the `migrate` service does this in the compose file). The API connects as
   `leadfair_app`, which is bound by row-level security. `leadfair_owner` owns the schema, `leadfair_jobs` the job
   queue.
3. **Sync.** Set `wal_level = logical`, restart Postgres, then run `pnpm sync:setup`. It creates the separate sync
   database (`<LEADFAIR_DB>_sync`) that PowerSync reads and caps the WAL a replication slot may keep. Start PowerSync
   with `infra/powersync/powersync.yaml` and give the API and PowerSync the same `POWERSYNC_JWT_SECRET`.
4. **Sign-in.** Set `AUTH_MODE=oidc`, `OIDC_ISSUER`, `OIDC_AUDIENCE` and `OIDC_CONSOLE_CLIENT_ID`. Booth staff can also
   join an event with an invite link or a join QR code and get a LeadFair session without an account at the identity
   provider ([identity-zitadel.md](identity-zitadel.md) explains the threat model).
5. **Public URLs.** Set `PUBLIC_API_URL` and `CONSOLE_PUBLIC_URL`. Both are required in production.
6. **CRM.** Create OAuth apps at HubSpot and Salesforce (below) and set their client ids and secrets. Set
   `CRM_FALLBACK=none`, so leads wait until a workspace connects its CRM.
7. **Mail.** Set `MAIL_PROVIDER=smtp-relay` with `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`,
   `SMTP_RELAY_ALLOWED_HOSTS` and `MAIL_FROM_ADDRESS` (the relay needs STARTTLS, for example Amazon SES SMTP in
   `eu-central-1` or an EU mail provider). LeadFair signs with DKIM itself. Each workspace verifies its own sending
   domain with the DKIM, SPF and DMARC records the console shows.
8. **LLM (optional).** `LLM_MODE=live` with `LLM_ENABLE_BEDROCK=true` uses Amazon Bedrock in `eu-central-1` through
   the AWS credential chain. The direct Anthropic route is for development and is refused in production for EU
   workspaces.
9. **Phone app.** Build it with your API URL and your app-link host: [apps/mobile/README.md](../apps/mobile/README.md).

Check the running server with `GET /api/health` (process alive) and `GET /api/ready` (database reachable).

## Connect HubSpot and Salesforce

Connections are made per workspace by an owner or admin in the console. The server needs one OAuth app per CRM, with
the redirect URL `OAUTH_REDIRECT_URI`.

- **HubSpot:** a public app with the scopes `oauth crm.objects.contacts.read crm.objects.contacts.write
  crm.objects.companies.read crm.objects.companies.write crm.schemas.contacts.read crm.schemas.companies.read`. Add
  `crm.schemas.contacts.write crm.schemas.companies.write` so LeadFair can create its `leadfair_id` property, which
  makes writes idempotent. Without it the push matches by search and waits for HubSpot's search index after a lost
  write before it creates again.
- **Salesforce:** an External Client App or Connected App with the scopes `api refresh_token`, PKCE required. For
  idempotent upserts add a unique external-id text field `Leadfair_Id__c` to Lead, Contact and Account. Without it the
  push falls back to matching. Login hosts are limited to `login.salesforce.com`, `test.salesforce.com` and My Domains.

After connecting, LeadFair writes a test record, reads it back and removes it. Leads captured before the connection go
out in one batched backfill. Each mapped field has a policy: `fill_empty` (the default), `overwrite` or `never`.

## Limits

- Rate limits for the API and sign-in are kept in memory per process. With more than one API process each one counts
  on its own. Run one API process, or rate-limit at the proxy.
- Pools are sized per process (`PG_POOL_MAX`, `JOB_CONCURRENCY`). Plan about `PG_POOL_MAX + JOB_CONCURRENCY + 2`
  Postgres connections per process, plus PowerSync's.
- Back up Postgres and `.env`. The sync database can be rebuilt with `pnpm sync:setup` and `select sync.rebuild()` as
  the owner.
- OpenTelemetry tracing is available (`OTEL_ENABLED=true`). Dashboards are not part of the repository.
