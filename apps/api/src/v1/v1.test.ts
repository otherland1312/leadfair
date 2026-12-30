// @relation(REQ-F-080, TST-040, REQ-NF-075, scope=file)
// Public API units (SPEC-17): complement-semantics merge, cursors, token buckets, problem details,
// OpenAPI document integrity and drift against docs/api.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import type { Lead } from "@leadfair/domain";
import { EventCreate, LeadPatch, LeadCreate, LeadListQuery } from "@leadfair/domain/api";
import { renderDocs } from "./docs.ts";
import { mergePatch } from "./leads.ts";
import { ApiProblem, problemResponse } from "./problem.ts";
import { TokenBuckets } from "../http/ratelimit.ts";
import { decodeCursor, encodeCursor } from "./shared.ts";
import { offlineSpec } from "./spec.ts";

const base: Lead = {
  id: "00000000-0000-4000-8000-000000000001",
  eventId: "e",
  source: "manual",
  contact: { lastName: "Keep", email: "" },
  answers: { a: "x" },
  capturedBy: "b",
  capturedAt: "2026-11-27T00:00:00Z",
};
const fields = fc.constantFrom("firstName", "lastName", "email", "company", "city");
const val = fc.option(fc.string({ minLength: 0, maxLength: 5 }), { nil: null });

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("lead update semantics", () => {
  test("fill_empty never changes a non-empty value; overwrite sets exactly what was sent (property)", () => {
    fc.assert(
      fc.property(fc.dictionary(fields, val), fc.dictionary(fields, fc.string({ maxLength: 4 })), (patch, start) => {
        const cur: Lead = { ...base, contact: start };
        const fill = mergePatch(cur, LeadPatch.parse({ contact: patch }));
        for (const [k, v] of Object.entries(start))
          if (v !== "") assert.equal((fill.next.contact as any)[k], v, `fill_empty kept ${k}`);
        for (const p of [...fill.applied, ...fill.skipped]) assert.ok(p.slice(8) in patch, p);
        const over = mergePatch(cur, LeadPatch.parse({ policy: "overwrite", contact: patch }));
        for (const [k, v] of Object.entries(patch)) {
          const got = (over.next.contact as any)[k];
          if (v === null) assert.ok(got === undefined || got === "", `overwrite cleared ${k}`);
          else assert.equal(got, v, `overwrite ${k}`);
        }
        assert.deepEqual(over.skipped, []);
      }),
      { numRuns: 500 },
    );
  });

  test("answers and notes follow the same policy; consent is not part of a patch", () => {
    const r = mergePatch(base, LeadPatch.parse({ answers: { a: "y", b: true }, notes: "n" }));
    assert.deepEqual(r.next.answers, { a: "x", b: true });
    assert.deepEqual(r.applied.sort(), ["answers.b", "notes"]);
    assert.deepEqual(r.skipped, ["answers.a"]);
    const c = { marketingEmail: true, capturedAt: "2026-11-27T10:00:00Z", noticeVersion: "v1" };
    assert.equal(LeadPatch.safeParse({ consent: c }).success, false);
    const kept = mergePatch(
      { ...base, consent: { ...c, marketingEmail: false } },
      LeadPatch.parse({ notes: "x", policy: "overwrite" }),
    );
    assert.equal(kept.next.consent?.marketingEmail, false, "the booth's consent record is untouched");
    assert.deepEqual(
      mergePatch(base, LeadPatch.parse({ contact: { lastName: "Keep" } })).applied,
      [],
      "equal values are no-ops",
    );
  });

  test("the patch body is strict and bounded", () => {
    assert.equal(LeadPatch.safeParse({ cardImage: "x" }).success, false);
    assert.equal(LeadPatch.safeParse({ contact: { email: "x".repeat(501) } }).success, false);
    assert.equal(LeadPatch.safeParse({ complete: false }).success, false);
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("cursors and problems", () => {
  test("cursor round trip; tampered, foreign-scope and garbage cursors are refused", () => {
    const c = encodeCursor(
      "leads:-capturedAt",
      "2026-11-27 10:00:00.123456+00",
      "00000000-0000-4000-8000-000000000001",
    );
    assert.deepEqual(decodeCursor(c, "leads:-capturedAt"), {
      k: "2026-11-27 10:00:00.123456+00",
      id: "00000000-0000-4000-8000-000000000001",
    });
    for (const bad of [c.slice(0, -3), "abc", encodeCursor("leads:-capturedAt", "1; drop table lead", "x")])
      assert.throws(() => decodeCursor(bad, "leads:-capturedAt"), ApiProblem);
    assert.throws(() => decodeCursor(c, "events"), ApiProblem);
  });

  test("problem+json shape; 500s say nothing internal", async () => {
    const r = problemResponse(
      new ApiProblem(422, "invalid_answers", "answers do not fit", { errors: [{ path: "answers.x", message: "m" }] }),
      "req-1",
      "/v1/leads",
    );
    assert.equal(r.headers.get("content-type"), "application/problem+json");
    assert.deepEqual(await r.json(), {
      type: "urn:leadfair:problem:invalid_answers",
      title: "Unprocessable Content",
      status: 422,
      detail: "answers do not fit",
      instance: "/v1/leads",
      code: "invalid_answers",
      requestId: "req-1",
      errors: [{ path: "answers.x", message: "m" }],
    });
    assert.equal(
      ((await problemResponse(new ApiProblem(500, "internal_error"), "r", "/v1/x").json()) as any).type,
      "about:blank",
    );
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(REQ-NF-075, scope=range_start)
describe("token buckets", () => {
  test("never more than capacity + rate x elapsed requests (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 500 }), { minLength: 1, maxLength: 200 }),
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 1, max: 30 }),
        (steps, capacity, rate) => {
          let now = 0;
          const b = new TokenBuckets(() => now);
          let allowed = 0;
          for (const dt of steps) {
            now += dt;
            if (b.take("k", { capacity, ratePerSec: rate }).allowed) allowed++;
          }
          assert.ok(allowed <= capacity + (now / 1000) * rate + 1e-9);
        },
      ),
    );
    const b = new TokenBuckets(() => 0);
    const p = { capacity: 2, ratePerSec: 1 };
    b.take("a", p);
    b.take("a", p);
    const r = b.take("a", p);
    assert.deepEqual([r.allowed, r.retryAfterSec, b.take("b", p).allowed], [false, 1, true]);
  });
});
// @relation(REQ-NF-075, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("OpenAPI document", () => {
  const spec = offlineSpec() as any;
  test("3.1, every $ref resolves, every operation has an id, a tag, a 2xx and a 500; secured ops declare a scope", () => {
    assert.equal(spec.openapi, "3.1.0");
    const refs = new Set<string>();
    JSON.stringify(spec, (k, v) => (k === "$ref" ? (refs.add(v), v) : v));
    for (const r of refs) {
      const [, kind, name] = /^#\/components\/(schemas|headers)\/(.+)$/.exec(r) ?? [];
      assert.ok(kind && spec.components[kind][name!], `dangling ${r}`);
    }
    for (const [path, item] of Object.entries(spec.paths as Record<string, Record<string, any>>)) {
      for (const [m, op] of Object.entries(item)) {
        assert.ok(op.operationId && op.tags.length, `${m} ${path}`);
        assert.ok(
          Object.keys(op.responses).some((s) => s.startsWith("2")) && op.responses["500"],
          `${m} ${path} responses`,
        );
        if (op.security.length)
          assert.ok(
            (op["x-required-scope"] || op["x-required-auth"]) && op.responses["401"] && op.responses["429"],
            `${m} ${path} auth responses`,
          );
        for (const p of op.parameters.filter((x: any) => x.in === "path"))
          assert.ok(path.includes(`{${p.name}}`), `${p.name} in ${path}`);
      }
    }
    assert.ok(!JSON.stringify(spec).includes("$defs"), "all named schemas are components");
  });

  test("request bodies are closed (additionalProperties false) and strings bounded", () => {
    for (const name of ["LeadCreate", "LeadPatch", "ExportCreate", "WebhookCreate", "WebhookUpdate"]) {
      const s = spec.components.schemas[name];
      assert.equal(s.additionalProperties, false, name);
    }
    const unbounded: string[] = [];
    const walk = (s: any, at: string) => {
      if (!s || typeof s !== "object") return;
      if (
        s.type === "string" &&
        s.maxLength === undefined &&
        !s.format &&
        !s.enum &&
        s.const === undefined &&
        !s.pattern
      )
        unbounded.push(at);
      for (const [k, v] of Object.entries(s)) walk(v, `${at}.${k}`);
    };
    for (const name of ["LeadCreate", "LeadPatch", "WebhookCreate", "WebhookUpdate", "ExportCreate"])
      walk(spec.components.schemas[name], name);
    assert.deepEqual(unbounded, [], "unbounded request strings");
  });

  test("docs/api/openapi.json and index.html are up to date (node tools/api/build-docs.ts)", () => {
    const dir = join(import.meta.dirname, "../../../../docs/api");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "openapi.json"), "utf8")), JSON.parse(JSON.stringify(spec)));
    assert.equal(readFileSync(join(dir, "index.html"), "utf8"), renderDocs(spec));
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("input primitives match the documented schema (Schemathesis findings)", () => {
  test("timestamps: any RFC 3339 offset is normalised to UTC; blank, garbage and pre-1970 years are refused", () => {
    assert.equal(
      LeadListQuery.parse({ capturedTo: "2000-01-01T00:00:00+16:00" }).capturedTo,
      "1999-12-31T08:00:00.000Z",
    );
    assert.equal(
      LeadListQuery.parse({ updatedSince: "2026-11-28T10:00:00.5-23:59" }).updatedSince,
      "2026-11-29T09:59:00.500Z",
    );
    for (const bad of ["", "x", "0000-01-01T00:00:00Z", "1969-12-31T23:59:59Z", "2026-02-30T00:00:00Z"])
      assert.equal(LeadListQuery.safeParse({ updatedSince: bad }).success, false, bad);
  });
  test("event names: trimmed, and whitespace-only values are refused", () => {
    const q = JSON.parse(readFileSync(join(import.meta.dirname, "../event.json"), "utf8")).questionnaire;
    const base = { slug: "s", questionnaire: q };
    assert.equal(EventCreate.parse({ ...base, name: "  Messe " }).name, "Messe");
    for (const bad of ["\r", " \t ", "\ufeff", "\u3000"])
      assert.equal(EventCreate.safeParse({ ...base, name: bad }).success, false, JSON.stringify(bad));
  });
  test("consent and capturedBy are not accepted from API clients", () => {
    const ev = "00000000-0000-4000-8000-0000000000e1";
    assert.equal(LeadCreate.safeParse({ eventId: ev, capturedBy: "Ann" }).success, false);
    assert.equal(
      LeadCreate.safeParse({
        eventId: ev,
        consent: { marketingEmail: true, capturedAt: "2026-11-28T00:00:00Z", noticeVersion: "v1" },
      }).success,
      false,
    );
    assert.equal(
      LeadPatch.safeParse({
        consent: { marketingEmail: true, capturedAt: "2026-11-28T00:00:00Z", noticeVersion: "v1" },
      }).success,
      false,
    );
  });
  test("422 (e.g. U+0000 in a body) is documented on every operation with a JSON body", () => {
    const doc = offlineSpec() as {
      paths: Record<string, Record<string, { requestBody?: unknown; responses: Record<string, unknown> }>>;
    };
    for (const [path, ops] of Object.entries(doc.paths))
      for (const [m, op] of Object.entries(ops))
        if (op.requestBody && path !== "/v1/oauth/token") assert.ok(op.responses["422"], `${m} ${path} documents 422`);
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)
