# Identity for booth staff without Zitadel: threat model

Booth staff are often temporary and sign in on shared phones, so they do not get a Zitadel account. They sign in
through links and codes issued by the LeadFair API instead (ADR-025). This page lists the threats to those flows and
the controls and tests that answer them.

Scope: e-mail sign-in links (`lfl_`), personal invite links (`lfi_`), the event join QR (`lfj_`), Core sessions
(`lfs_`) and TOTP for owners and admins who sign in by e-mail link. Company login (Zitadel OIDC and its MFA) is out of
scope here.

| Asset / flow | Threat | Control | Test |
|---|---|---|---|
| All tokens | guessing, theft from the database | 256-bit secrets, sha256 only, id + hash lookups through SECURITY DEFINER functions | `apps/api/src/auth/identity.test.ts`, TST-070 cross-tenant probes |
| E-mail link | reuse, enumeration, mail-scanner use, login CSRF | single use, 15 min, same 202 for every address, 5/h per address; peek before use; console and phone confirm the account first | `tests/identity/identity.int.test.ts`, `tests/identity/join-session-guards.int.test.ts`, `tests/console/identity.spec.ts` |
| Invite link | forwarding, race past the cap, account switch on a shared phone | personal, ≤ 10 uses (atomic), resend revokes, confirm screen names account / event / workspace | `tests/identity/join-session-guards.int.test.ts`; Maestro flow `us122-invite` |
| Join QR | photographed or forwarded QR reads visitor data | pending members capture only, approval in one tap, 30 min / 50 uses, stopping the QR ends pending joins | `tests/identity/join-session-guards.int.test.ts`, `tests/console/identity.spec.ts`; Maestro flow `us121-join` |
| Session | second workspace breaks or hijacks it; lost phone; removed member | bound to one workspace; wipe revokes; removal and "sign out anyway" make it upload-only; refresh refused when ending | `tests/identity/join-session-guards.int.test.ts`, `tests/identity/drain-cutoff.int.test.ts` |
| TOTP | brute force across addresses, lost phone | per-identity lockout in the DB (5 tries, then 15 min, doubling), replay guard, recovery codes, audited owner reset | `tests/identity/join-session-guards.int.test.ts` |
| Platform mail | phishing via workspace names, spam | fixed subject, defused names, per-request / per-day / per-member limits | `tests/identity/join-session-guards.int.test.ts` |
| Public endpoints | sign-in DoS | limits per kind and address (IPv6 per /64), no global bucket | `tests/identity/join-session-guards.int.test.ts` |

The Maestro flows (`us121-join`, `us122-invite` and the other sign-in flows) live under `apps/mobile/e2e/`.

## Open points

- An external penetration test of `/api/auth/*`.
- Per-recipient throttling and bounce handling for sign-in and invite mails.
- An admin action to reassign leads that a removed member's phone still holds.
