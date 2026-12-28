// /v1 events and questionnaires (SPEC-17). Event-scoped principals see only their events; a
// questionnaire is visible when one of the caller's events uses it.
import { z } from "zod";
import { inEventScope, visibleEvents } from "@leadfair/policy";
import * as api from "@leadfair/domain/api";
import { Questionnaire } from "@leadfair/domain";
import * as repo from "../repo.ts";
import { problem } from "./problem.ts";
import { defineOp, type AnyOp } from "./registry.ts";
import { decodeCursor, encodeCursor, type V1Deps } from "./shared.ts";

const EventParams = z.object({ eventId: api.ApiId }).strict();
const QuestionnaireParams = z.object({ questionnaireId: api.ApiId }).strict();
const ListQuery = z.object({ limit: api.Limit, cursor: api.Cursor.optional() }).strict();
const QuestionnaireQuery = z.object({ version: z.coerce.number().int().min(1).max(100_000).optional() }).strict();

const EVENT_SQL = `select e.id, e.slug, e.name, e.starts_on::text as starts_on, e.ends_on::text as ends_on, e.questionnaire_version_id,
  qv.questionnaire_id, e.created_at, e.created_at::text as ck from event e
  join questionnaire_version qv on qv.tenant_id = e.tenant_id and qv.id = e.questionnaire_version_id`;

const toEvent = (r: any): api.EventResource => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  startsOn: r.starts_on,
  endsOn: r.ends_on,
  questionnaireId: r.questionnaire_id,
  questionnaireVersionId: r.questionnaire_version_id,
  createdAt: new Date(r.created_at).toISOString(),
});

export function eventOps(d: V1Deps): AnyOp[] {
  const { db } = d;
  return [
    defineOp({
      method: "get",
      path: "/v1/events",
      operationId: "listEvents",
      summary: "List events",
      tags: ["events"],
      action: "event.read",
      query: ListQuery,
      responses: { 200: { description: "a page of events", schema: api.EventPage } },
      async handler({ p, query, json }) {
        const cur = query.cursor ? decodeCursor(query.cursor, "events") : null;
        const rows = await db.read(p.tenantId, (q) =>
          q.query(
            `${EVENT_SQL} where e.tenant_id = $1 and e.deleted_at is null and ($2::uuid[] is null or e.id = any($2))
               and ($3::timestamptz is null or (e.created_at, e.id) > ($3::timestamptz, $4::uuid))
             order by e.created_at, e.id limit $5`,
            [p.tenantId, visibleEvents(p), cur?.k ?? null, cur?.id ?? null, query.limit + 1],
          ),
        );
        const more = rows.rows.length > query.limit;
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return json(200, api.EventPage, {
          data: page.map(toEvent),
          nextCursor: more && last ? encodeCursor("events", last.ck, last.id) : null,
        });
      },
    }),
    defineOp({
      method: "post",
      path: "/v1/events",
      operationId: "createEvent",
      summary: "Create an event with its questionnaire",
      tags: ["events"],
      action: "event.create",
      body: api.EventCreate,
      responses: {
        201: { description: "the event", schema: api.EventResource, headers: ["Location"] },
        409: { description: "slug already used" },
      },
      async handler({ p, body, json, requestId }) {
        const ev = await db
          .command({ tenantId: p.tenantId, actor: p.actor, requestId }, async (tx) => {
            const e = await repo.createEvent(tx, body);
            return (await tx.q(`${EVENT_SQL} where e.tenant_id = $1 and e.id = $2`, [p.tenantId, e.id])).rows[0];
          })
          .catch((e) =>
            String(e.message).includes("event_tenant_id_slug_key")
              ? problem(409, "slug_taken", "an event with this slug exists")
              : Promise.reject(e),
          );
        return json(201, api.EventResource, toEvent(ev), { location: `/v1/events/${ev.id}` });
      },
    }),
    defineOp({
      method: "get",
      path: "/v1/events/{eventId}",
      operationId: "getEvent",
      summary: "Get an event",
      tags: ["events"],
      action: "event.read",
      params: EventParams,
      responses: {
        200: { description: "the event", schema: api.EventResource },
        404: { description: "no such event (or outside the caller's scope)" },
      },
      async handler({ p, params, json }) {
        if (!inEventScope(p, params.eventId)) problem(404, "not_found", "no such event");
        const r = await db.read(p.tenantId, (q) =>
          q.query(`${EVENT_SQL} where e.tenant_id = $1 and e.id = $2 and e.deleted_at is null`, [
            p.tenantId,
            params.eventId,
          ]),
        );
        if (!r.rows[0]) problem(404, "not_found", "no such event");
        return json(200, api.EventResource, toEvent(r.rows[0]));
      },
    }),
    defineOp({
      method: "get",
      path: "/v1/questionnaires",
      operationId: "listQuestionnaires",
      summary: "List the questionnaires of the caller's events (latest version each)",
      tags: ["questionnaires"],
      action: "event.read",
      query: ListQuery,
      responses: { 200: { description: "a page of questionnaires", schema: api.QuestionnairePage } },
      async handler({ p, query, json }) {
        const cur = query.cursor ? decodeCursor(query.cursor, "questionnaires") : null;
        const rows = await db.read(p.tenantId, (q) =>
          q.query(
            `select qn.id, qn.name, qn.created_at, qn.created_at::text as ck, qv.id as version_id, qv.version, qv.def,
                    array(select e.id from event e join questionnaire_version v on v.tenant_id = e.tenant_id and v.id = e.questionnaire_version_id
                          where e.tenant_id = qn.tenant_id and v.questionnaire_id = qn.id and e.deleted_at is null and ($2::uuid[] is null or e.id = any($2)) order by e.id) as event_ids
             from questionnaire qn
             join lateral (select id, version, def from questionnaire_version where tenant_id = qn.tenant_id and questionnaire_id = qn.id order by version desc limit 1) qv on true
             where qn.tenant_id = $1 and qn.deleted_at is null
               and exists (select 1 from event e join questionnaire_version v on v.tenant_id = e.tenant_id and v.id = e.questionnaire_version_id
                           where e.tenant_id = qn.tenant_id and v.questionnaire_id = qn.id and e.deleted_at is null and ($2::uuid[] is null or e.id = any($2)))
               and ($3::timestamptz is null or (qn.created_at, qn.id) > ($3::timestamptz, $4::uuid))
             order by qn.created_at, qn.id limit $5`,
            [p.tenantId, visibleEvents(p), cur?.k ?? null, cur?.id ?? null, query.limit + 1],
          ),
        );
        const more = rows.rows.length > query.limit;
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return json(200, api.QuestionnairePage, {
          data: page.map(toQuestionnaire),
          nextCursor: more && last ? encodeCursor("questionnaires", last.ck, last.id) : null,
        });
      },
    }),
    defineOp({
      method: "get",
      path: "/v1/questionnaires/{questionnaireId}",
      operationId: "getQuestionnaire",
      summary: "Get a questionnaire (latest version, or ?version=n)",
      tags: ["questionnaires"],
      action: "event.read",
      params: QuestionnaireParams,
      query: QuestionnaireQuery,
      responses: {
        200: { description: "the questionnaire version", schema: api.QuestionnaireResource },
        404: { description: "no such questionnaire or version" },
      },
      async handler({ p, params, query, json }) {
        const r = await db.read(p.tenantId, (q) =>
          q.query(
            `select qn.id, qn.name, qn.created_at, qv.id as version_id, qv.version, qv.def,
                    array(select e.id from event e join questionnaire_version v on v.tenant_id = e.tenant_id and v.id = e.questionnaire_version_id
                          where e.tenant_id = qn.tenant_id and v.questionnaire_id = qn.id and e.deleted_at is null and ($3::uuid[] is null or e.id = any($3)) order by e.id) as event_ids
             from questionnaire qn
             join questionnaire_version qv on qv.tenant_id = qn.tenant_id and qv.questionnaire_id = qn.id
             where qn.tenant_id = $1 and qn.id = $2 and qn.deleted_at is null and ($4::int is null or qv.version = $4)
             order by qv.version desc limit 1`,
            [p.tenantId, params.questionnaireId, visibleEvents(p), query.version ?? null],
          ),
        );
        const row = r.rows[0];
        // visible only through one of the caller's events
        if (!row || !(row.event_ids as string[]).length) problem(404, "not_found", "no such questionnaire");
        return json(200, api.QuestionnaireResource, toQuestionnaire(row));
      },
    }),
  ];
}

function toQuestionnaire(r: any): api.QuestionnaireResource {
  return {
    id: r.id,
    name: r.name,
    version: r.version,
    versionId: r.version_id,
    definition: Questionnaire.parse(r.def),
    eventIds: r.event_ids,
    createdAt: new Date(r.created_at).toISOString(),
  };
}
