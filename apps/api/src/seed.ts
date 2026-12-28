// Dev seed: demo workspace "Demo GmbH" with the demo event and a booth-device API key.
// Idempotent; every run issues a fresh device key and revokes the previous ones.
//   node --env-file=.env apps/api/src/seed.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventConfig } from "@leadfair/domain";
import { newApiKey } from "./auth/apikeys.ts";
import { DEV_ISSUER } from "./auth/providers.ts";
import { createEvent } from "./repo.ts";
import { makeDb } from "./runtime.ts";

export const DEMO_TENANT = "00000000-0000-4000-8000-00000000d3e0";
const db = makeDb();
const ev = EventConfig.parse(JSON.parse(readFileSync(join(import.meta.dirname, "event.json"), "utf8")));
const ownerEmail = process.env.SEED_OWNER_EMAIL ?? "owner@demo.test";
const key = newApiKey();
await db.command({ tenantId: DEMO_TENANT, actor: { type: "system", id: "seed" } }, async (tx) => {
  const exists = (await tx.q("select 1 from tenant where id = $1", [DEMO_TENANT])).rowCount;
  if (!exists) {
    await tx.q("insert into tenant (id, name, residency) values ($1, 'Demo GmbH', 'eu')", [DEMO_TENANT]);
    await tx.audit("tenant.created", "tenant", DEMO_TENANT, { residency: "eu", seed: true });
  }
  const userId = (await tx.q("select ensure_user($1, $2, $3) as id", [DEV_ISSUER, ownerEmail, ownerEmail])).rows[0].id;
  const m = await tx.q(
    "insert into membership (tenant_id, user_id, role) values ($1, $2, 'owner') on conflict do nothing",
    [DEMO_TENANT, userId],
  );
  if (m.rowCount) await tx.audit("member.upserted", "membership", userId, { role: "owner" });
  if (!(await tx.q("select 1 from event where tenant_id = $1 and slug = $2", [DEMO_TENANT, ev.id])).rowCount) {
    await createEvent(tx, { slug: ev.id, name: ev.name, questionnaire: ev.questionnaire });
  }
  const revoked = await tx.q(
    "update api_key set revoked_at = now() where tenant_id = $1 and name = 'booth-device (seed)' and revoked_at is null returning id",
    [DEMO_TENANT],
  );
  for (const r of revoked.rows) await tx.audit("apikey.revoked", "api_key", r.id, { seed: true });
  const scopes = ["tenant.read", "event.read", "lead.capture", "lead.read", "lead.export", "extract.run"];
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await tx.q(
    "insert into api_key (tenant_id, id, name, secret_hash, scopes, created_by, expires_at) values ($1, $2, 'booth-device (seed)', $3, $4, 'system:seed', $5)",
    [DEMO_TENANT, key.id, key.secretHash, scopes, expiresAt],
  );
  await tx.audit("apikey.created", "api_key", key.id, { name: "booth-device (seed)", scopes, expiresAt });
});
await db.end();
console.log(JSON.stringify({ msg: "seeded", tenantId: DEMO_TENANT, owner: ownerEmail }));
// the web capture app is gone: the key is for scripted captures (Authorization: Bearer <key>)
console.log(`\nBooth device key with capture scopes (shown once):\n  ${key.key}\n`);
