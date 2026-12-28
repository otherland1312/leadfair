# Self-hosting LeadFair

This folder runs LeadFair on one host with Docker Compose. The self-hosted edition has every
feature and no licence checks.

| Service | What it does | Reachable at |
|---|---|---|
| `proxy` | Caddy: TLS (Let's Encrypt), reverse proxy | ports 80 and 443 (public) |
| `api` | API, console and public pages | `https://LEADFAIR_DOMAIN`, `127.0.0.1:8787` |
| `worker` | Jobs: CRM push, card reading, e-mail, webhooks | internal |
| `migrate` | Roles, schema and sync databases; runs on every start, then exits | internal |
| `db` | PostgreSQL 17 with logical replication | `127.0.0.1:5432` |
| `powersync` | Offline sync for the mobile app | `https://SYNC_DOMAIN`, `127.0.0.1:8792` |
| `zitadel` | Optional OIDC provider (`--profile idp`) | `https://AUTH_DOMAIN` |

## Requirements

- A Linux host with Docker Engine 24 or later and the Compose plugin.
- DNS records for `LEADFAIR_DOMAIN` and `SYNC_DOMAIN` (and `AUTH_DOMAIN` with Zitadel) that point
  to the host. Ports 80 and 443 must be open.
- An OIDC provider for sign-in. Zitadel is included; any other OIDC provider also works.
- For business-card reading: access to an EU LLM route (AWS Bedrock in an EU region).
- For e-mail: an SMTP relay.

## First start

From the repository root:

```sh
pnpm setup:env --example deploy/env.example --out deploy/.env   # generates every secret
$EDITOR deploy/.env                                              # domains, OIDC, CRM apps, mail
cd deploy
docker compose build
docker compose up -d                  # add --profile idp to run Zitadel too
docker compose ps                     # api: healthy; migrate: exited (0)
```

Without Node.js on the host, copy `env.example` to `.env` and replace each `<generate:...>`
value yourself, for example with `openssl rand -base64 32` (keys) and `openssl rand -hex 16`
(passwords). `ZITADEL_MASTERKEY` must be exactly 32 characters.

Then:

1. In the OIDC provider, create a web application for the console. Set its client id as
   `OIDC_CONSOLE_CLIENT_ID` and the API audience as `OIDC_AUDIENCE`. Redirect URI:
   `https://LEADFAIR_DOMAIN/console/`.
2. Sign in at `https://LEADFAIR_DOMAIN/console/` and create the first workspace.
3. Connect the CRM. HubSpot and Salesforce need an OAuth app with the redirect URI
   `https://LEADFAIR_DOMAIN/console/integrations/callback`.

## Keys and backups

`LEADFAIR_MASTER_KEY` encrypts the CRM tokens, the MFA seeds, the DKIM keys and the badge-provider
secrets, and it derives the hash keys. Keep a copy of `.env` outside the host. If you lose the
master key, every CRM connection must be made again and every user must set up MFA again.

Back up the database with `docker compose exec db pg_dumpall -U postgres > backup.sql`.

## Updates

```sh
git pull
docker compose build
docker compose up -d      # migrate applies new migrations before api and worker start
```

## Checks

`deploy/smoke.sh` builds the image and boots it in production mode against a temporary
PostgreSQL. It checks health, readiness, the console, the Docker health check and the production
guards (no dev sign-in, master key required).
