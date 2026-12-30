// @relation(TST-040, REQ-F-080, scope=file)
// Contract + property tests of /v1 against its own OpenAPI document (SPEC-17 test
// hook; the Schemathesis run is `pnpm test:contract`, this is the TypeScript fuzzer that runs in
// every integration build). For every operation, fast-check generates requests from the document's
// JSON Schemas (valid ones, and invalid ones by mutation) and checks each response:
//   - never a 5xx                                  (not_a_server_error)
//   - the status is documented for the operation   (status_code_conformance)
//   - the content type is the documented one       (content_type_conformance)
//   - the body matches the documented schema       (response_schema_conformance)
//   - invalid input is refused with a 4xx          (negative_data_rejection)
//   - every documented response header is present on 2xx (ETag, Location, RateLimit-*)
// Real ids of the tenant are mixed into the generated ids so handlers run, not only 404 paths.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fc from "fast-check";
import * as api from "@leadfair/domain/api";
import { API_KEY_SCOPES } from "@leadfair/policy";
import { harness, type Harness } from "../helpers/harness.ts";
import { Receiver } from "../helpers/webhooks.ts";
import { tokenOperation, v1Operations } from "../../apps/api/src/v1/index.ts";
import type { V1Deps } from "../../apps/api/src/v1/shared.ts";

type Json = Record<string, any>;
const RUNS = Number(process.env.CONTRACT_RUNS ?? 25);

let h: Harness;
let rx: Receiver;
let spec: Json;
let ws: Awaited<ReturnType<Harness["workspace"]>>;
let fullKey = "";
let keyId = "";
const ids: Record<string, string[]> = {
  leadId: [],
  eventId: [],
  questionnaireId: [],
  exportId: [],
  webhookId: [],
  deliveryId: [],
};
const defs = new Map(
  v1Operations({} as V1Deps, { tokenOp: tokenOperation(async () => new Response()), spec: () => null }).map((o) => [
    o.operationId,
    o,
  ]),
);

before(async () => {
  h = await harness();
  rx = await new Receiver().start();
  ws = await h.workspace("Contract");
  const k = (
    await h.call("POST", "/api/api-keys", {
      token: ws.ownerToken,
      body: { name: "contract", scopes: [...API_KEY_SCOPES] },
    })
  ).json;
  fullKey = k.key;
  keyId = k.id;
  spec = (await h.call("GET", "/v1/openapi.json")).json;
  // seed real resources
  for (let i = 0; i < 3; i++) {
    const l = await h.call("POST", "/v1/leads", {
      token: fullKey,
      body: { eventId: ws.eventId, contact: { lastName: `Seed${i}` } },
      headers: { "idempotency-key": randomUUID() },
    });
    ids.leadId!.push(l.json.id);
  }
  const ev = (await h.call("GET", `/v1/events/${ws.eventId}`, { token: fullKey })).json;
  ids.eventId!.push(ws.eventId);
  ids.questionnaireId!.push(ev.questionnaireId);
  const sub = await h.call("POST", "/v1/webhooks", {
    token: fullKey,
    body: { url: rx.url, eventTypes: ["lead.created", "export.ready"] },
  });
  ids.webhookId!.push(sub.json.id);
  const e = await h.call("POST", "/v1/exports", { token: fullKey, body: { format: "csv" } });
  ids.exportId!.push(e.json.id);
  const l = await h.call("POST", "/v1/leads", {
    token: fullKey,
    body: { eventId: ws.eventId },
    headers: { "idempotency-key": randomUUID() },
  });
  ids.leadId!.push(l.json.id);
  const d = await h.until(
    async () => (await h.call("GET", `/v1/webhooks/${sub.json.id}/deliveries`, { token: fullKey })).json.data[0],
  );
  ids.deliveryId!.push(d.id);
});
after(async () => {
  await rx?.stop();
  await h?.stop();
});

// ---------------------------------------------------------------- JSON Schema -> fast-check
function resolve(s: Json): Json {
  return s.$ref ? resolve(spec.components.schemas[s.$ref.split("/").pop()]) : s;
}
const SAFE_URLS = () => [rx.url, `${rx.url}?x=1`, "https://127.0.0.1/hook", "ftp://example.test/x"];

function arb(s0: Json, name = "", depth = 0): fc.Arbitrary<unknown> {
  const s = resolve(s0);
  // steer some fields towards values that reach the handlers (real event, empty answers)
  if (name === "eventId" && s.type === "string")
    return fc.oneof({ weight: 4, arbitrary: fc.constant(ws.eventId) }, { weight: 1, arbitrary: fc.uuid() });
  if (name === "answers" && depth > 0)
    return fc.oneof({ weight: 3, arbitrary: fc.constant({}) }, { weight: 1, arbitrary: arbPlain(s, name, depth) });
  return arbPlain(s, name, depth);
}

function arbPlain(s: Json, name: string, depth: number): fc.Arbitrary<unknown> {
  if (s.anyOf || s.oneOf) return fc.oneof(...(s.anyOf ?? s.oneOf).map((x: Json) => arb(x, name, depth + 1)));
  if (s.const !== undefined) return fc.constant(s.const);
  if (s.enum) return fc.constantFrom(...s.enum);
  if (Array.isArray(s.type)) return fc.oneof(...s.type.map((t: string) => arb({ ...s, type: t }, name, depth + 1)));
  switch (s.type) {
    case "null":
      return fc.constant(null);
    case "boolean":
      return fc.boolean();
    case "integer":
      return fc.integer({ min: s.minimum ?? -1000, max: s.maximum ?? 100_000 });
    case "number":
      return fc.double({ min: s.minimum ?? -1e6, max: s.maximum ?? 1e6, noNaN: true, noDefaultInfinity: true });
    case "string": {
      if (name === "url" || s.format === "uri") return fc.constantFrom(...SAFE_URLS());
      if (s.format === "uuid") return fc.oneof(fc.uuid(), fc.constantFrom(...Object.values(ids).flat()));
      if (s.format === "date-time")
        return fc
          .date({ min: new Date("2020-01-01"), max: new Date("2030-01-01"), noInvalidDate: true })
          .map((d) => d.toISOString());
      if (s.format === "date")
        return fc
          .date({ min: new Date("2020-01-01"), max: new Date("2030-01-01"), noInvalidDate: true })
          .map((d) => d.toISOString().slice(0, 10));
      const max = Math.min(s.maxLength ?? 40, 40);
      const min = Math.min(s.minLength ?? 0, max);
      if (s.pattern)
        return fc
          .stringMatching(new RegExp(s.pattern))
          .filter((x) => x.length >= (s.minLength ?? 0) && x.length <= (s.maxLength ?? Infinity));
      return fc.string({ minLength: min, maxLength: max });
    }
    case "array": {
      const items = arb(s.items ?? {}, name, depth + 1);
      const maxLength = Math.min(s.maxItems ?? 3, 3);
      return s.uniqueItems
        ? fc.uniqueArray(items, { minLength: s.minItems ?? 0, maxLength, selector: (x) => JSON.stringify(x) })
        : fc.array(items, { minLength: Math.min(s.minItems ?? 0, maxLength), maxLength });
    }
    case "object": {
      if (depth > 6) return fc.constant({});
      if (s.properties) {
        const req: string[] = s.required ?? [];
        return fc.record(
          Object.fromEntries(
            Object.entries(s.properties as Record<string, Json>).map(([k, v]) => [k, arb(v, k, depth + 1)]),
          ),
          { requiredKeys: req as never[] },
        );
      }
      if (s.additionalProperties && typeof s.additionalProperties === "object")
        return fc.dictionary(fc.string({ minLength: 1, maxLength: 8 }), arb(s.additionalProperties, name, depth + 1), {
          maxKeys: 3,
        });
      return fc.constant({});
    }
    default:
      return fc.anything({ maxDepth: 1 });
  }
}

/** A schema-invalid variant of a valid body (or undefined when there is no way to break it). */
function breakBody(schema: Json, body: unknown, pick: number): unknown {
  const s = resolve(schema);
  if (s.type !== "object" || !s.properties || typeof body !== "object" || !body) return undefined;
  const props = Object.keys(s.properties);
  const req: string[] = s.required ?? [];
  const mode = pick % 3;
  if (mode === 0) return { ...(body as Json), [`unknown_${pick}`]: 1 }; // closed objects refuse extras
  if (mode === 1 && req.length) {
    const copy = { ...(body as Json) };
    delete copy[req[pick % req.length]!];
    return copy;
  }
  const k = props[pick % props.length]!;
  const t = resolve(s.properties[k]);
  const wrong =
    t.type === "string" || (Array.isArray(t.type) && t.type.includes("string"))
      ? { nested: true }
      : "not-a-valid-value-\u0000";
  return { ...(body as Json), [k]: wrong };
}

// ---------------------------------------------------------------- the checks
const HEADER_OK = (headers: Headers, names: string[]) => names.filter((n) => !headers.has(n.toLowerCase()));

async function send(path: string, method: string, op: Json, params: Json, query: Json, body: unknown, token: string) {
  let p = path;
  for (const [k, v] of Object.entries(params)) p = p.replace(`{${k}}`, encodeURIComponent(String(v)));
  const qs = new URLSearchParams(
    Object.entries(query)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, String(v)]),
  ).toString();
  const url = `${p}${qs ? `?${qs}` : ""}`;
  const headers: Record<string, string> = {};
  if (op.security?.length) headers.authorization = `Bearer ${token}`;
  for (const prm of op.parameters ?? []) {
    if (prm.in !== "header") continue;
    if (prm.name === "Idempotency-Key") headers["idempotency-key"] = randomUUID();
    if (prm.name === "If-Match") headers["if-match"] = "*";
  }
  const ct = op.requestBody ? Object.keys(op.requestBody.content)[0]! : null;
  let payload: string | undefined;
  if (ct && body !== undefined) {
    headers["content-type"] = ct;
    payload =
      ct === "application/x-www-form-urlencoded"
        ? new URLSearchParams(Object.entries(body as Json).map(([k, v]) => [k, String(v)])).toString()
        : JSON.stringify(body);
  }
  const res = await h.app.request(url, { method: method.toUpperCase(), headers, body: payload });
  const text = await res.text();
  return { res, text, url };
}

function conform(opId: string, op: Json, r: { res: Response; text: string; url: string }) {
  const status = r.res.status;
  const where = `${opId} ${r.url} -> ${status} ${r.text.slice(0, 300)}`;
  // a console route behind /v1 may answer "not configured on this server" (billing without Stripe, OAuth
  // without client ids): 501/503, documented. Every other 5xx is a failure.
  assert.ok(status < 500 || (op["x-console-route"] && [501, 503].includes(status)), `server error: ${where}`);
  const documented = op.responses[String(status)];
  assert.ok(documented, `undocumented status: ${where}`);
  const ct = (r.res.headers.get("content-type") ?? "").split(";")[0]!;
  const declared = documented.content ? Object.keys(documented.content) : [];
  if (declared.length)
    assert.ok(
      declared.includes(ct) || declared.includes("application/octet-stream"),
      `content type ${ct} not in ${declared}: ${where}`,
    );
  const def = defs.get(opId)!;
  const zs =
    def.responses[status]?.schema ?? (status >= 400 && !def.responses[status]?.contentType ? api.Problem : undefined);
  if (zs && ct.endsWith("json")) {
    const parsed = zs.safeParse(JSON.parse(r.text));
    assert.ok(
      parsed.success,
      `response schema: ${where}\n${parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 3))}`,
    );
  }
  if (status < 300) {
    const missing = HEADER_OK(
      r.res.headers,
      Object.keys(documented.headers ?? {}).filter((n) => n !== "Idempotent-Replayed" && n !== "Retry-After"),
    );
    assert.deepEqual(missing, [], `documented headers missing: ${where}`);
  }
}

// @relation(TST-040, REQ-F-080, scope=range_start)
test("every operation: generated valid and invalid requests conform to the OpenAPI document", async () => {
  const ops: [string, string, Json][] = [];
  for (const [path, item] of Object.entries(spec.paths as Record<string, Json>))
    for (const [m, op] of Object.entries(item)) ops.push([path, m, op]);
  // deletes last: they remove the seeded resources; the console routes behind /v1 after the API's own
  // operations (their erasures and deletions remove seeded leads and with them their webhook deliveries)
  ops.sort(
    (a, b) =>
      Number(Boolean(a[2]["x-console-route"])) - Number(Boolean(b[2]["x-console-route"])) ||
      Number(a[1] === "delete") - Number(b[1] === "delete"),
  );
  assert.ok(ops.length >= 27, `operations: ${ops.length}`);
  const tally: Record<string, Record<number, number>> = {};
  for (const [path, method, op] of ops) {
    const params = (op.parameters ?? []) as Json[];
    const obj = (where: string) => {
      const ps = params.filter((x) => x.in === where);
      return fc.record(
        Object.fromEntries(
          ps.map((x) => [
            x.name,
            x.in === "path" && ids[x.name]
              ? fc.oneof(
                  { weight: 3, arbitrary: fc.constantFrom(...ids[x.name]!) },
                  { weight: 1, arbitrary: arb(x.schema, x.name) },
                )
              : arb(x.schema, x.name),
          ]),
        ),
        { requiredKeys: ps.filter((x) => x.required).map((x) => x.name) as never[] },
      );
    };
    const bodySchema = op.requestBody ? (Object.values(op.requestBody.content)[0] as Json).schema : null;
    // valid bodies are mixed in where random ones almost never pass the domain rules (real event,
    // answers that fit the questionnaire), so the happy paths run too
    const valid: Record<string, fc.Arbitrary<unknown>> = {
      issueToken: fc.constant({ grant_type: "client_credentials", client_id: keyId, client_secret: fullKey }),
      createLead: fc.record({
        eventId: fc.constant(ws.eventId),
        contact: fc.record({ lastName: fc.string({ minLength: 1, maxLength: 20 }) }),
        notes: fc.string({ maxLength: 50 }),
      }),
      updateLead: fc.record({
        policy: fc.constantFrom("fill_empty", "overwrite"),
        contact: fc.record({ city: fc.string({ minLength: 1, maxLength: 20 }) }),
        notes: fc.string({ maxLength: 50 }),
      }),
    };
    const bodyArb =
      valid[op.operationId] && bodySchema
        ? fc.oneof(valid[op.operationId]!, arb(bodySchema))
        : bodySchema
          ? arb(bodySchema)
          : fc.constant(undefined);
    await fc.assert(
      fc.asyncProperty(
        obj("path"),
        obj("query"),
        bodyArb,
        fc.boolean(),
        fc.nat(),
        async (pp, qq, body, useOwner, pick) => {
          const token = useOwner ? ws.ownerToken : fullKey;
          // earlier operations may have disabled the seeded subscription (PATCH status=disabled)
          if (op.operationId === "redeliverWebhook" || op.operationId === "verifyWebhook")
            await h.call("PATCH", `/v1/webhooks/${ids.webhookId![0]}`, {
              token: fullKey,
              body: { status: "active", url: rx.url },
            });
          const r = await send(path, method, op, pp, qq, body, token);
          conform(op.operationId, op, r);
          (tally[op.operationId] ??= {})[r.res.status] = ((tally[op.operationId] ??= {})[r.res.status] ?? 0) + 1;
          if (bodySchema && op.operationId !== "issueToken") {
            const broken = breakBody(bodySchema, body, pick);
            if (broken !== undefined) {
              const b = await send(path, method, op, pp, qq, broken, token);
              conform(op.operationId, op, b);
              assert.ok(
                b.res.status >= 400 && b.res.status < 500,
                `invalid body accepted: ${op.operationId} ${JSON.stringify(broken).slice(0, 200)} -> ${b.res.status}`,
              );
            }
          }
        },
      ),
      { numRuns: RUNS, seed: Number(process.env.CONTRACT_SEED ?? 4242) },
    );
  }
  // the generator reaches the handlers, not only validation and 404s
  const reached = Object.entries(tally)
    .filter(([, s]) => Object.keys(s).some((x) => Number(x) < 300))
    .map(([k]) => k);
  console.log(JSON.stringify({ operations: ops.length, runsPerOperation: RUNS, operationsWith2xx: reached.length }));
  if (process.env.CONTRACT_TALLY) console.log(JSON.stringify(tally));
  // the console routes behind /v1 get their happy path from a realistic request each
  // (tests/office/v1-console.int.test.ts)
  const own = ops.filter(([, , o]) => !o["x-console-route"]).map(([, , o]) => o.operationId as string);
  assert.ok(
    own.every((x) => reached.includes(x)),
    `operations that never succeeded: ${own.filter((x) => !reached.includes(x)).join(", ")}`,
  );
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
test("unsupported methods answer 405 with Allow; unknown paths 404; both problem+json", async () => {
  for (const [path, item] of Object.entries(spec.paths as Record<string, Json>)) {
    const concrete = path.replace(/\{\w+\}/g, randomUUID());
    for (const m of ["put", "delete", "patch", "post", "get"].filter((x) => !(x in item))) {
      const r = await h.app.request(concrete, {
        method: m.toUpperCase(),
        headers: { authorization: `Bearer ${fullKey}` },
      });
      assert.equal(r.status, 405, `${m} ${path}`);
      assert.ok(r.headers.get("allow"), `${m} ${path} Allow`);
      assert.match(r.headers.get("content-type")!, /problem\+json/);
    }
  }
});
// @relation(TST-040, REQ-F-080, scope=range_end)
