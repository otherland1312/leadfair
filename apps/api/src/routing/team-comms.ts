// @relation(US-248, US-248-AC4, scope=file)
// call, WhatsApp or Teams a colleague, and note the call.
//   PUT  /api/me/profile {phone}                   the member's OWN phone number (E.164) for this workspace; nobody else
//                                                  sets it (privacy: numbers only from the member's own profile)
//   GET  /api/workspace/contact-buttons            which buttons the phones show (phone | teams | whatsapp; default phone + teams)
//   PUT  /api/workspace/contact-buttons {buttons}  owners / admins (member.manage)
//   POST /api/notes/promises {leadId, text}        promises found in a call note, PROPOSED as tasks (EU LLM route, or the
//                                                  rule-based proposer in mock mode); nothing is created here
//   POST /api/leads/:id/tasks {text, dueOn, noteId} the user confirmed one proposal: a task for the conversation's owner
//   GET  /api/leads/:id/tasks
//   GET  /api/teams/addresses: every member's Teams address (member.read): mode default
//                                                  (the sign-in e-mail) | custom | off, and the effective address
//   PUT  /api/teams/addresses/:userId {teamsAddress} a workspace admin sets / corrects a colleague's (member.teams_address)
//   GET|PUT /api/teams/address/me {teamsAddress}   the member's own (profile); string = set, null = sign-in e-mail, false = none;
//                                                  own: the sign-in e-mail or a workspace sign-in domain, unique
//   POST /api/teams/addresses/replace-domain {from, to}  admins: defaults -> <name>@<to>
// The app never records or reads calls and asks for no call-log permission: the note is the user's own text, the
// "approx. duration" is the time away from the app.
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import { can, type Action } from "@leadfair/policy";
import type { Principal } from "../auth/principal.ts";
import type { RouteHelpers } from "../crm/routes.ts";
import * as repo from "../repo.ts";
import { TASKS, type LLMClient, type TenantRouting } from "@leadfair/llm-gateway";
import {
  addressMode,
  ReplaceDomainBody,
  TEAMS_ADDRESS_RE,
  TEAMS_ADDRESS_SQL,
  TeamsAddressBody,
} from "../teams/address.ts";
import type { App, Ctx } from "../http/index.ts";

export const CONTACT_BUTTONS = ["phone", "teams", "whatsapp"] as const;
export type ContactButton = (typeof CONTACT_BUTTONS)[number];
export const DEFAULT_CONTACT_BUTTONS: ContactButton[] = ["phone", "teams"];

export async function contactButtons(q: Queryable, tenantId: string): Promise<ContactButton[]> {
  const s = (await q.query("select settings -> 'contactButtons' as b from tenant where id = $1", [tenantId])).rows[0]
    ?.b;
  return Array.isArray(s) ? CONTACT_BUTTONS.filter((b) => s.includes(b)) : DEFAULT_CONTACT_BUTTONS;
}

export const ProfileBody = z
  .object({
    phone: z
      .string()
      .trim()
      .regex(/^\+[1-9][0-9]{6,14}$/, "phone in international form, e.g. +4915112345678")
      .nullable(),
  })
  .strict();
export const ContactButtonsBody = z.object({ buttons: z.array(z.enum(CONTACT_BUTTONS)).max(3) }).strict();
export const PromisesBody = z
  .object({
    leadId: z.string().uuid(),
    text: z.string().trim().min(1).max(5000),
    lang: z.enum(["de", "en"]).optional(),
  })
  .strict();
export const LeadTaskBody = z
  .object({
    text: z.string().trim().min(1).max(300),
    dueOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    noteId: z.string().uuid().nullable().optional(),
  })
  .strict();

export interface Proposal {
  text: string;
  dueOn: string | null;
}
/** Finds promises in a note. The live one calls the EU LLM route; the rule-based one serves mock mode and tests. */
export interface PromiseProposer {
  propose(text: string, o: { tenant: TenantRouting; lang: "de" | "en"; today: string }): Promise<Proposal[]>;
}

const PROMISES_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["promises"],
  properties: {
    promises: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "dueOn"],
        properties: { text: { type: "string" }, dueOn: { type: ["string", "null"] } },
      },
    },
  },
};

/** The EU LLM route (task note.promises); any failure falls back to the rule-based proposer. */
export class LlmPromiseProposer implements PromiseProposer {
  private readonly client: LLMClient;
  private readonly fallback = new RulePromiseProposer();
  constructor(client: LLMClient) {
    this.client = client;
  }
  async propose(text: string, o: { tenant: TenantRouting; lang: "de" | "en"; today: string }): Promise<Proposal[]> {
    const cfg = TASKS["note.promises"];
    try {
      const r = await this.client.complete({
        task: "note.promises",
        promptVersion: cfg.promptVersion,
        model: cfg.model,
        system:
          "You read a trade-fair salesperson's own note after a call with a colleague. List only concrete promises made to the visitor or the colleague (send an offer, documents, a sample, call back, visit), each as a short imperative task in the note's language, with a due date (YYYY-MM-DD) only when the note names one. No invented tasks. Answer as JSON.",
        user: [{ type: "text", text: `Today: ${o.today}\nNote:\n${text}` }],
        outputSchema: PROMISES_SCHEMA,
        maxTokens: cfg.maxTokens,
        effort: cfg.effort,
        thinking: cfg.thinking,
        tenant: o.tenant,
        timeoutMs: cfg.timeoutMs,
      });
      const j = JSON.parse(r.text) as { promises?: { text?: unknown; dueOn?: unknown }[] };
      return (j.promises ?? [])
        .filter((x) => typeof x.text === "string" && x.text.trim())
        .map((x) => ({
          text: String(x.text).trim().slice(0, 300),
          dueOn: typeof x.dueOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.dueOn) ? x.dueOn : null,
        }));
    } catch {
      return this.fallback.propose(text, o);
    }
  }
}

const PROMISE =
  /\b(send|sende|schick\w*|offer|angebot|quote|call (?:him|her|them|back)|ruf\w* .*\ban|zurückrufen|rückruf|visit|besuch\w*|sample|muster|documents?|unterlagen|datasheet|datenblatt|demo|termin|meeting)\b/i;
const WEEKDAYS: Record<string, number> = {
  monday: 1,
  montag: 1,
  tuesday: 2,
  dienstag: 2,
  wednesday: 3,
  mittwoch: 3,
  thursday: 4,
  donnerstag: 4,
  friday: 5,
  freitag: 5,
};

/** Rule-based proposer (mock mode, offline tests): one proposal per sentence with a promise verb; simple dates. */
export class RulePromiseProposer implements PromiseProposer {
  async propose(text: string, o: { today: string }): Promise<Proposal[]> {
    const out: Proposal[] = [];
    for (const raw of text.split(/(?<=[.!?;\n])\s*/)) {
      const s = raw.replace(/^[-•*\s]+/, "").trim();
      if (!s || !PROMISE.test(s)) continue;
      out.push({ text: s.replace(/[.;]+$/, "").slice(0, 300), dueOn: dueOf(s, o.today) });
      if (out.length >= 5) break;
    }
    return out;
  }
}

export function dueOf(s: string, today: string): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(s);
  if (iso) return iso[1]!;
  const de = /\b(\d{1,2})\.(\d{1,2})\.(\d{4})?\b/.exec(s);
  const base = new Date(`${today}T12:00:00Z`);
  if (de) {
    const y = de[3] ? Number(de[3]) : base.getUTCFullYear();
    const d = new Date(Date.UTC(y, Number(de[2]) - 1, Number(de[1]), 12));
    if (!de[3] && d < base) d.setUTCFullYear(y + 1);
    return d.toISOString().slice(0, 10);
  }
  const wd = Object.entries(WEEKDAYS).find(([k]) => new RegExp(`\\b${k}\\b`, "i").test(s));
  if (wd) {
    const d = new Date(base);
    const diff = (wd[1] - d.getUTCDay() + 7) % 7 || 7;
    d.setUTCDate(d.getUTCDate() + diff);
    return d.toISOString().slice(0, 10);
  }
  if (/\b(tomorrow|morgen)\b/i.test(s)) {
    const d = new Date(base);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }
  return null;
}

export function registerTeamCommsRoutes(app: App, d: { db: Db; promises: PromiseProposer }, h: RouteHelpers) {
  const { db } = d;
  const { need, body, fail, ctxOf } = h;
  const userOf = (p: Principal) => (/^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null);

  app.put("/api/me/profile", async (c) => {
    const p = need(c, "tenant.read");
    const uid = userOf(p);
    if (!uid) fail(403, "only people have a profile");
    const b = await body(c, ProfileBody);
    await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q("update membership set phone = $3 where tenant_id = $1 and user_id = $2", [
        p.tenantId,
        uid,
        b.phone,
      ]);
      if (!r.rowCount) fail(404, "not a member");
      await tx.audit("member.phone_set", "membership", uid!, { set: b.phone !== null });
    });
    return c.json({ phone: b.phone });
  });

  app.get("/api/me/profile", async (c) => {
    const p = need(c, "tenant.read");
    const uid = userOf(p);
    const r = uid
      ? (
          await db.read(p.tenantId, (q) =>
            q.query("select phone from membership where tenant_id = $1 and user_id = $2", [p.tenantId, uid]),
          )
        ).rows[0]
      : null;
    return c.json({ phone: r?.phone ?? null });
  });

  // @relation(US-248-AC4, scope=range_start)
  // ----------: Teams addresses ----------
  const addressRows = (q: Queryable, tenantId: string, userId: string | null) =>
    q.query(
      `select m.user_id, u.display_name, u.email, m.teams_address, m.teams_address_off, ${TEAMS_ADDRESS_SQL} as effective
       from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and ($2::uuid is null or m.user_id = $2) order by coalesce(u.display_name, u.email)`,
      [tenantId, userId],
    );
  // @relation(US-248-AC4, scope=range_end)
  const addressOut = (r: any) => ({
    userId: r.user_id,
    mode: addressMode(r),
    teamsAddress: r.effective ?? null,
    signInEmail: r.email ?? null,
  });
  /**
   * The effective address must be unique among the workspace's members; a member
   * setting their OWN address may only use their sign-in e-mail or an address in a domain the workspace already uses
   * for member sign-ins (anything else: an owner / admin sets it). Admins may set any address.
   */
  const setAddress = async (
    c: Ctx,
    p: Principal,
    userId: string,
    v: string | null | false,
    self: boolean,
    admin = !self,
  ) =>
    db.command(ctxOf(c, p), async (tx) => {
      const cur = (
        await tx.q(
          "select lower(u.email) as email from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.user_id = $2",
          [p.tenantId, userId],
        )
      ).rows[0];
      if (!cur) fail(404, "not a member");
      const effective =
        v === false
          ? null
          : typeof v === "string"
            ? v
            : cur.email && TEAMS_ADDRESS_RE.test(cur.email)
              ? cur.email
              : null;
      if (typeof v === "string" && !admin && v !== cur.email) {
        const domain = v.split("@")[1]!;
        const used = (
          await tx.q(
            "select 1 from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.pending_since is null and (m.access_until is null or m.access_until > now()) and lower(split_part(u.email, '@', 2)) = $2 limit 1",
            [p.tenantId, domain],
          )
        ).rowCount;
        if (!used)
          fail(403, "teams_address_needs_admin", {
            hint: "an address outside the workspace's sign-in domains is set by an owner or admin",
          });
      }
      if (effective) {
        const taken = (
          await tx.q(
            `select 1 from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.user_id <> $2 and ${TEAMS_ADDRESS_SQL} = $3 limit 1`,
            [p.tenantId, userId, effective],
          )
        ).rowCount;
        if (taken) fail(409, "teams_address_taken");
      }
      const r = await tx.q(
        "update membership set teams_address = $3, teams_address_off = $4 where tenant_id = $1 and user_id = $2 returning user_id",
        [p.tenantId, userId, typeof v === "string" ? v : null, v === false],
      );
      if (!r.rowCount) fail(404, "not a member");
      const mode = v === false ? "off" : v === null ? "default" : "custom";
      await tx.audit("member.teams_address_set", "membership", userId, {
        mode,
        by: self ? "self" : "admin",
        ...(typeof v === "string" ? { domain: v.split("@")[1] } : {}),
      });
      return addressOut((await addressRows(tx.client, p.tenantId, userId)).rows[0]);
    });

  app.get("/api/teams/addresses", async (c) => {
    const p = need(c, "member.read");
    return c.json((await db.read(p.tenantId, (q) => addressRows(q, p.tenantId, null))).rows.map(addressOut));
  });

  app.put("/api/teams/addresses/:userId", async (c) => {
    const p = need(c, "member.teams_address");
    const userId = c.req.param("userId")!;
    if (!repo.isUuid(userId)) fail(404, "not a member");
    const b = await body(c, TeamsAddressBody);
    return c.json(await setAddress(c, p, userId, b.teamsAddress, userOf(p) === userId, true));
  });

  // where the sign-in domain differs from the Teams (UPN) domain, an admin moves every member still on the
  // sign-in default to <same name>@<Teams domain> in one step; addresses set by hand stay. Audited per member.
  app.post("/api/teams/addresses/replace-domain", async (c) => {
    const p = need(c, "member.teams_address");
    const b = await body(c, ReplaceDomainBody);
    const changed = await db.command(ctxOf(c, p), async (tx) => {
      const rows = (
        await tx.q(
          "select m.user_id, lower(u.email) as email from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.teams_address is null and not m.teams_address_off and lower(split_part(u.email, '@', 2)) = $2",
          [p.tenantId, b.from],
        )
      ).rows;
      let n = 0;
      for (const r of rows) {
        const next = `${String(r.email).split("@")[0]}@${b.to}`;
        if (!TEAMS_ADDRESS_RE.test(next)) continue;
        if (
          (
            await tx.q(
              `select 1 from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.user_id <> $2 and ${TEAMS_ADDRESS_SQL} = $3 limit 1`,
              [p.tenantId, r.user_id, next],
            )
          ).rowCount
        )
          continue;
        await tx.q("update membership set teams_address = $3 where tenant_id = $1 and user_id = $2", [
          p.tenantId,
          r.user_id,
          next,
        ]);
        await tx.audit("member.teams_address_set", "membership", r.user_id, {
          mode: "custom",
          by: "admin",
          domain: b.to,
          replacedDomain: b.from,
        });
        n++;
      }
      return n;
    });
    return c.json({ changed });
  });

  app.get("/api/teams/address/me", async (c) => {
    const p = need(c, "tenant.read");
    const uid = userOf(p);
    if (!uid) fail(403, "only people have a profile");
    const r = (await db.read(p.tenantId, (q) => addressRows(q, p.tenantId, uid))).rows[0];
    if (!r) fail(404, "not a member");
    return c.json(addressOut(r));
  });

  app.put("/api/teams/address/me", async (c) => {
    const p = need(c, "tenant.read");
    const uid = userOf(p);
    if (!uid) fail(403, "only people have a profile");
    const b = await body(c, TeamsAddressBody);
    return c.json(await setAddress(c, p, uid!, b.teamsAddress, true));
  });

  app.get("/api/workspace/contact-buttons", async (c) => {
    const p = need(c, "tenant.read");
    return c.json({ buttons: await db.read(p.tenantId, (q) => contactButtons(q, p.tenantId)) });
  });

  app.put("/api/workspace/contact-buttons", async (c) => {
    const p = need(c, "member.manage");
    const b = await body(c, ContactButtonsBody);
    const buttons = CONTACT_BUTTONS.filter((x) => b.buttons.includes(x));
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        "update tenant set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('contactButtons', $2::jsonb) where id = $1",
        [p.tenantId, JSON.stringify(buttons)],
      );
      await tx.audit("workspace.contact_buttons", "tenant", p.tenantId, { buttons });
    });
    return c.json({ buttons });
  });

  /** the conversation, if the caller may work on it from the phone (event team: team.read, or its capturer) */
  const leadFor = async (c: Ctx, id: string, action: Action) => {
    const p = need(c, action);
    if (!repo.isUuid(id)) fail(404, "not found");
    const l = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select id, event_id, owner_user_id, captured_by_principal from lead where tenant_id = $1 and id = $2 and deleted_at is null and erased_at is null",
          [p.tenantId, id],
        ),
      )
    ).rows[0];
    if (!l) fail(404, "not found");
    const ok =
      can(p, "team.read", { eventId: l.event_id }).allow ||
      (can(p, "lead.capture", { eventId: l.event_id }).allow && l.captured_by_principal === p.ref);
    if (!ok) fail(404, "not found");
    return { p, l };
  };

  app.post("/api/notes/promises", async (c) => {
    const b = await body(c, PromisesBody);
    const { p } = await leadFor(c, b.leadId, "lead.capture");
    const today = new Date().toISOString().slice(0, 10);
    const tenant = (await db.read(p.tenantId, (q) => repo.getTenant(q, p.tenantId)))!;
    const proposals = await d.promises.propose(b.text, {
      tenant: { id: p.tenantId, residency: tenant.residency, nonEuOptIn: tenant.nonEuOptIn },
      lang: b.lang ?? "en",
      today,
    });
    // proposals only: nothing is stored or created until the user confirms one (POST /api/leads/:id/tasks)
    return c.json({ proposals: proposals.slice(0, 5) });
  });

  app.post("/api/leads/:id/tasks", async (c) => {
    const b = await body(c, LeadTaskBody);
    const { p, l } = await leadFor(c, c.req.param("id")!, "lead.capture");
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q(
        "insert into lead_task (tenant_id, lead_id, owner_user_id, text, due_on, source, note_id, created_by) values ($1, $2, $3, $4, $5, 'call_note', $6, $7) returning id",
        [p.tenantId, l.id, l.owner_user_id, b.text, b.dueOn ?? null, b.noteId ?? null, p.ref],
      );
      await tx.audit("lead.task_confirmed", "lead", l.id, {
        taskId: r.rows[0].id,
        owner: l.owner_user_id,
        due: b.dueOn ?? null,
        source: "call_note",
      });
      return { id: r.rows[0].id as string, ownerUserId: l.owner_user_id as string | null };
    });
    return c.json(out, 201);
  });

  app.get("/api/leads/:id/tasks", async (c) => {
    const { p, l } = await leadFor(c, c.req.param("id")!, "event.read");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, owner_user_id, text, due_on, created_at, done_at from lead_task where tenant_id = $1 and lead_id = $2 order by created_at",
        [p.tenantId, l.id],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        id: x.id,
        ownerUserId: x.owner_user_id,
        text: x.text,
        dueOn: x.due_on
          ? String(x.due_on instanceof Date ? x.due_on.toISOString().slice(0, 10) : x.due_on).slice(0, 10)
          : null,
        createdAt: x.created_at,
        doneAt: x.done_at,
      })),
    );
  });
}
