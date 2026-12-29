# Security

## Report a problem

Please do not open a public issue. Report it privately:

- on GitHub: **Security** tab, **Report a vulnerability** (private reporting), or
- by e-mail to security@leadfair.example.

Say what you found, how to reproduce it and what an attacker could do with it. You get an answer within 7 days. We fix
confirmed problems as fast as we can and name you in the release notes if you want.

## Supported versions

Only the latest release gets security fixes. leadfair is young (0.x): update to the newest release.

## What leadfair is built for

leadfair stores personal data of trade-fair visitors. It is built for one organisation or a hosting provider that runs
it behind a TLS reverse proxy, with Postgres not reachable from the internet, an OpenID Connect identity provider for
staff sign-in and real secrets in the environment (`.env.example` lists them). The development settings (development
sign-in, the in-memory CRM, local mail) are refused when `NODE_ENV=production`.

In scope: the API, the worker, the console, the phone app and the connectors in this repository. Out of scope: your
own deployment and its configuration, third-party services (CRM vendors, model providers, PowerSync) and findings that
need a compromised server or phone.
