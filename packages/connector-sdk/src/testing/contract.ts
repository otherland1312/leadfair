// Connector contract suite (ADR-012, SPEC-12 test hook): the cases every CRM adapter must pass.
// Modes (env CRM_CONTRACT_MODE):
//   replay (default)  recorded fixtures only, no network
//   record            run against CRM_CONTRACT_TARGET=simulator (default) or =sandbox, save fixtures
//   live              run against the vendor sandbox, save nothing (nightly job, needs credentials)
// Cases marked fixtureOnly need injected faults (429, expired token) and are skipped live.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc, type MappingDocInput } from "@leadfair/domain";
import type { Fetch } from "../http.ts";
import { MemoryJournal, syncLead, type SyncOutcome, type SyncRequest } from "../sync.ts";
import type { CanonicalLead } from "../mapping.ts";
import { activityMarker, dryRun } from "../mapping.ts";
import { ConnectorError } from "../errors.ts";
import type { CrmConnector, OAuthFlow, RemoteRef } from "../types.ts";
import { CassettePlayer, CassetteRecorder } from "./cassette.ts";

export type ContractMode = "replay" | "record" | "live";
export const contractMode = (): ContractMode => {
  const m = process.env.CRM_CONTRACT_MODE ?? "replay";
  if (m !== "replay" && m !== "record" && m !== "live")
    throw new Error(`CRM_CONTRACT_MODE must be replay|record|live, got ${m}`);
  return m;
};

/** Fault controls of the simulator; no-ops when replaying or live. */
export interface SimulatorControl {
  failNext(status: number, o?: { retryAfterSec?: number; times?: number }): void;
  expireToken(): void;
}
const NOOP: SimulatorControl = { failNext() {}, expireToken() {} };

export interface ContractEnv {
  mode: ContractMode;
  seed: string;
  now: string;
  fetch: Fetch;
}

export interface Connected {
  connector: CrmConnector;
  /** present when the connection was made through OAuth (replay/record against the simulator) */
  oauth?: { flow: OAuthFlow; tokens: { accessToken: string; refreshToken?: string } };
}

export interface ContractProfile {
  name: string;
  fixturesDir: string;
  /** env vars required for live runs */
  liveEnv: string[];
  template: MappingDocInput;
  connect(env: ContractEnv): Promise<Connected>;
  simulator(): { fetch: Fetch; control: SimulatorControl };
  /** connector-specific extra cases */
  extra?: (c: ContractCase) => void;
  /** wait after seeding records before searching (eventually consistent search index, HubSpot) */
  searchSettleMs?: number;
}

export interface CaseCtx {
  env: ContractEnv;
  connector: CrmConnector;
  oauth?: Connected["oauth"];
  control: SimulatorControl;
  mapping: MappingDoc;
  /** deterministic per seed */
  lead(n: number, over?: Partial<CanonicalLead["contact"]>): CanonicalLead;
  sync(req: SyncRequest, journal?: MemoryJournal): Promise<SyncOutcome>;
  /** records to archive after the case */
  track(ref: RemoteRef): void;
  /** wrap the connector so the response of the next matching call is lost after the CRM applied it */
  loseResponse(op: "create" | "createGraph"): CrmConnector;
  /** wait until seeded records are searchable (no wait when replaying) */
  settle(): Promise<void>;
}

export type ContractCase = (title: string, o: { fixtureOnly?: boolean }, fn: (c: CaseCtx) => Promise<void>) => void;

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/(req|tst)-[a-z]*-?\d+/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);

export function runContractSuite(p: ContractProfile) {
  const mode = contractMode();
  const missing = p.liveEnv.filter((k) => !process.env[k]);
  const mapping = MappingDoc.parse(p.template);

  const contractCase: ContractCase = (title, o, fn) => {
    const skip =
      mode === "live" &&
      (missing.length
        ? `pending: no sandbox credentials (${missing.join(", ")})`
        : o.fixtureOnly
          ? "fixture-only case (needs injected faults)"
          : false);
    test(`${p.name} contract: ${title}`, { skip }, async (t: TestContext) => {
      const file = join(p.fixturesDir, `${slug(title)}.json`);
      let env: ContractEnv;
      let control = NOOP;
      let player: CassettePlayer | undefined;
      let recorder: CassetteRecorder | undefined;
      let source: "sandbox" | "simulator" = "simulator";
      if (mode === "replay") {
        player = new CassettePlayer(file);
        env = { mode, seed: player.cassette.meta.seed, now: player.cassette.meta.now, fetch: player.fetch };
      } else {
        const toSandbox = mode === "live" || process.env.CRM_CONTRACT_TARGET === "sandbox";
        let target: Fetch = (u, i) => fetch(u, i);
        if (!toSandbox) {
          const sim = p.simulator();
          target = sim.fetch;
          control = sim.control;
        } else source = "sandbox";
        if (mode === "record") recorder = new CassetteRecorder(target);
        env = {
          mode,
          seed: randomBytes(4).toString("hex"),
          now: new Date().toISOString().replace(/\.\d+Z$/, ".000Z"),
          fetch: recorder ? recorder.fetch : target,
        };
      }
      const conn = await p.connect(env);
      const tracked: RemoteRef[] = [];
      const ctx: CaseCtx = {
        env,
        connector: conn.connector,
        ...(conn.oauth ? { oauth: conn.oauth } : {}),
        control,
        mapping,
        lead: (n, over = {}) => canonicalLead(env.seed, env.now, n, over),
        sync: (req, journal = new MemoryJournal()) =>
          syncLead({ connector: conn.connector, journal, mapping, now: () => new Date(env.now) }, req),
        track: (r) => tracked.push(r),
        loseResponse: (op) => loseOnce(conn.connector, op),
        settle: async () => {
          if (mode !== "replay" && p.searchSettleMs) await new Promise((r) => setTimeout(r, p.searchSettleMs));
        },
      };
      try {
        await fn(ctx);
      } finally {
        for (const r of tracked.reverse()) await conn.connector.archive(r.object, r.id).catch(() => {});
      }
      if (player)
        assert.equal(
          player.remaining(),
          0,
          `cassette ${file}: ${player.remaining()} recorded request(s) were not made`,
        );
      if (recorder)
        recorder.save(file, { name: `${p.name}: ${title}`, source, meta: { seed: env.seed, now: env.now } });
      t.diagnostic(`${mode}${recorder ? ` -> ${file}` : ""}`);
    });
  };

  // @relation(TST-002, REQ-F-002, scope=range_start)
  // -------------------------------------------------------------- the cases
  contractCase("schema discovery: objects, fields, types, picklists and required fields within 30 s", {}, async (c) => {
    const t0 = Date.now();
    const objects = [...new Set([...c.mapping.objects.map((o) => o.object), c.mapping.activity.object])];
    const s = await c.connector.describe(objects);
    // @relation(REQ-F-002, scope=range_start)
    assert.ok(Date.now() - t0 < 30_000, "discovery within 30 s");
    // @relation(REQ-F-002, scope=range_end)
    for (const o of c.mapping.objects) {
      const so = s.objects.find((x) => x.name === o.object);
      assert.ok(so, `${o.object} described`);
      assert.ok(so.fields.length >= 5, `${o.object}: fields listed`);
      for (const f of o.fields)
        assert.ok(
          so.fields.some((x) => x.name === f.target),
          `template target ${o.object}.${f.target} exists in the CRM`,
        );
      assert.ok(
        so.fields.some(
          (f) => f.type === "email" || f.name.toLowerCase().includes("email") || o.role === "organization",
        ),
        "typed fields",
      );
    }
    assert.ok(
      s.objects.some((o) => o.fields.some((f) => (f.picklist?.length ?? 0) > 0)),
      "picklist values are listed",
    );
  });
  // @relation(TST-002, REQ-F-002, scope=range_end)

  // @relation(TST-005, REQ-F-004, scope=range_start)
  contractCase("dry-run lists every invalid mapping per field: type, picklist, required", {}, async (c) => {
    const person = c.mapping.objects.find((o) => o.role === "person")!;
    const s = await c.connector.describe(c.mapping.objects.map((o) => o.object));
    const so = s.objects.find((o) => o.name === person.object)!;
    const numberField = so.fields.find((f) => f.type === "number" && f.createable);
    const picklist = so.fields.find(
      (f) => f.type === "picklist" && f.createable && (f.picklist?.length ?? 0) > 0 && f.restricted !== false,
    );
    const required = so.fields.filter((f) => f.required && f.createable).map((f) => f.name);
    const broken = MappingDoc.parse({
      ...c.mapping,
      objects: c.mapping.objects.map((o) =>
        o.role !== "person"
          ? o
          : {
              ...o,
              fields: [
                ...o.fields.filter((f) => !required.includes(f.target)),
                ...(numberField ? [{ target: numberField.name, source: "contact.email" }] : []),
                ...(picklist ? [{ target: picklist.name, source: "const", value: "not-a-picklist-value-xyz" }] : []),
                { target: "Does_Not_Exist_Field_xyz", source: "contact.city" },
              ],
            },
      ),
    });
    const r = dryRun(broken, s);
    assert.equal(r.ok, false, "publishing is blocked");
    const codes = (code: string) => r.issues.filter((i) => i.code === code).map((i) => i.field);
    if (numberField) assert.deepEqual(codes("type_mismatch"), [numberField.name]);
    if (picklist) assert.deepEqual(codes("picklist_value"), [picklist.name]);
    assert.deepEqual(codes("unknown_field"), ["Does_Not_Exist_Field_xyz"]);
    assert.deepEqual(
      codes("required_unmapped").sort(),
      [...required].sort(),
      "every required CRM field that is not mapped",
    );
    assert.equal(
      dryRun(c.mapping, s).ok,
      true,
      `the default template passes: ${JSON.stringify(dryRun(c.mapping, s).issues)}`,
    );
  });
  // @relation(TST-005, REQ-F-004, scope=range_end)

  // @relation(REQ-F-060, scope=range_start)
  contractCase(
    "push writes person, organization and an activity with the questionnaire summary and consent",
    {},
    async (c) => {
      const lead = c.lead(1);
      const r = await c.sync({ key: lead.id, lead });
      assert.equal(r.status, "synced");
      if (r.status !== "synced") return;
      c.track(r.person.ref);
      if (r.organization) c.track(r.organization.ref);
      assert.equal(r.person.action, "created");
      const om = c.mapping.objects.find((o) => o.role === "person")!;
      const rec = await c.connector.get(
        r.person.ref.object,
        r.person.ref.id,
        om.fields.map((f) => f.target),
      );
      assert.ok(rec);
      const emailField = om.fields.find((f) => f.source === "contact.email")!.target;
      assert.equal(String(rec.fields[emailField]).toLowerCase(), lead.contact.email!.toLowerCase());
      if (c.mapping.mode !== "lead") assert.ok(r.organization?.ref.id, "organization written");
      assert.ok(r.activity?.ref.id, "activity written");
      const again = await c.connector.findActivity(
        { person: r.person.ref, ...(r.organization ? { organization: r.organization.ref } : {}) },
        activityMarker(lead.id),
        c.mapping.activity.object,
      );
      assert.equal(again?.id, r.activity!.ref.id, "activity is findable by its marker (idempotent retry)");
    },
  );
  // @relation(REQ-F-060, scope=range_end)

  // @relation(TST-032, REQ-F-062, scope=range_start)
  contractCase("a lost create response is not repeated: the retry finds and links the record", {}, async (c) => {
    const lead = c.lead(2);
    const journal = new MemoryJournal();
    const flaky = c.loseResponse(c.connector.createGraph ? "createGraph" : "create");
    await assert.rejects(
      syncLead(
        { connector: flaky, journal, mapping: c.mapping, now: () => new Date(c.env.now) },
        { key: lead.id, lead },
      ),
      (e: unknown) => e instanceof ConnectorError && e.ambiguous,
    );
    const r = await c.sync({ key: lead.id, lead }, journal);
    assert.equal(r.status, "synced");
    if (r.status !== "synced") return;
    c.track(r.person.ref);
    if (r.organization) c.track(r.organization.ref);
    const om = c.mapping.objects.find((o) => o.role === "person")!;
    const emailField = om.fields.find((f) => f.source === "contact.email")!.target;
    const hits = await c.connector.search(
      om.object,
      { email: lead.contact.email },
      { fields: [emailField], matchFields: { email: emailField } },
    );
    assert.equal(hits.length, 1, "exactly one record for the lead after the retry");
    const replay = await c.sync({ key: lead.id, lead }, journal);
    assert.equal(replay.status === "synced" && replay.replayed, true, "a third run is a pure replay");
  });
  // @relation(TST-032, REQ-F-062, scope=range_end)

  // @relation(TST-033, REQ-F-063, scope=range_start)
  contractCase("complement only: non-empty CRM fields stay unchanged, empty ones are filled", {}, async (c) => {
    const om = c.mapping.objects.find((o) => o.role === "person")!;
    const t = (src: string) => om.fields.find((f) => f.source === src)!.target;
    const lead = c.lead(3, { jobTitle: "Incoming Title", phone: "+49 511 1234567" });
    const existing = await seedRecord(c, om, {
      "contact.email": lead.contact.email!,
      "contact.lastName": lead.contact.lastName!,
      "contact.company": lead.contact.company!,
      "contact.jobTitle": "Original Title",
    });
    const r = await c.sync({ key: lead.id, lead });
    assert.equal(r.status, "synced");
    if (r.status !== "synced") return;
    if (r.organization?.action === "created") c.track(r.organization.ref);
    assert.equal(r.person.ref.id, existing.id, "linked, not created");
    const rec = (await c.connector.get(om.object, existing.id, [
      t("contact.jobTitle"),
      t("contact.phone"),
      t("contact.firstName"),
    ]))!;
    assert.equal(rec.fields[t("contact.jobTitle")], "Original Title", "non-empty field unchanged");
    assert.ok(
      String(rec.fields[t("contact.phone")] ?? "")
        .replace(/\D/g, "")
        .endsWith("5111234567"),
      "empty phone filled",
    );
    assert.equal(rec.fields[t("contact.firstName")], lead.contact.firstName, "empty first name filled");
    assert.ok(!r.person.patched.includes(t("contact.jobTitle")));
  });
  // @relation(TST-033, REQ-F-063, scope=range_end)

  // @relation(REQ-F-061, scope=range_start)
  contractCase(
    "scored matching: same name at another company without e-mail goes to review, no write",
    {},
    async (c) => {
      const om = c.mapping.objects.find((o) => o.role === "person")!;
      const base = c.lead(4);
      const existing = await seedRecord(c, om, {
        "contact.firstName": base.contact.firstName!,
        "contact.lastName": base.contact.lastName!,
        "contact.email": base.contact.email!,
        "contact.company": "Former Employer AG",
      });
      await c.settle();
      const { email: _e, website: _w, ...rest } = base.contact;
      const lead = { ...base, id: `${base.id.slice(0, -1)}9`, contact: rest };
      const r = await c.sync({ key: lead.id, lead });
      assert.equal(r.status, "review", JSON.stringify(r));
      if (r.status !== "review") return;
      assert.equal(r.candidates[0]!.ref.id, existing.id);
      assert.ok(
        r.candidates[0]!.match.contributions.some((x) => x.field === "lastName" && x.level === "exact"),
        "explained score",
      );
    },
  );
  // @relation(REQ-F-061, scope=range_end)

  // @relation(REQ-F-064, scope=range_start)
  contractCase("a CRM validation error is not retryable and carries the CRM error text", {}, async (c) => {
    const lead = c.lead(5, { email: "not-an-email" });
    await assert.rejects(c.sync({ key: lead.id, lead }), (e: unknown) => {
      assert.ok(e instanceof ConnectorError, String(e));
      assert.equal(e.retryable, false);
      assert.ok(e.status && e.status >= 400 && e.status < 500, `status ${e.status}`);
      assert.match(e.message, /email/i);
      return true;
    });
  });
  // @relation(REQ-F-064, scope=range_end)

  contractCase(
    "rate limits: 429 is retryable with its wait time; the limit headers are read",
    { fixtureOnly: true },
    async (c) => {
      c.control.failNext(429, { retryAfterSec: 30 });
      const om = c.mapping.objects.find((o) => o.role === "person")!;
      await assert.rejects(
        c.connector.search(
          om.object,
          { email: "nobody@example.org" },
          {
            fields: [om.fields[0]!.target],
            matchFields: { email: om.fields.find((f) => f.source === "contact.email")!.target },
          },
        ),
        (e: unknown) => {
          assert.ok(e instanceof ConnectorError);
          assert.equal(e.retryable, true);
          assert.equal(e.rateLimited, true);
          assert.ok((e.retryAfterMs ?? 0) >= 1000, `retryAfterMs ${e.retryAfterMs}`);
          return true;
        },
      );
    },
  );

  // @relation(TST-002, REQ-F-002, scope=range_start)
  contractCase(
    "OAuth: an expired access token is refreshed once and the call repeated",
    { fixtureOnly: true },
    async (c) => {
      assert.ok(c.oauth, "connected through OAuth");
      c.control.expireToken();
      const om = c.mapping.objects.find((o) => o.role === "person")!;
      const s = await c.connector.describe([om.object]);
      assert.equal(s.objects.length, 1, "call succeeded after the refresh");
    },
  );
  // @relation(TST-002, REQ-F-002, scope=range_end)

  contractCase("batch: one e-mail lookup and one create call for many leads", {}, async (c) => {
    const b = c.connector.batch;
    assert.ok(b, "connector supports batch operations");
    const om = c.mapping.objects.find((o) => o.role === "person")!;
    const leads = [c.lead(6), c.lead(7), c.lead(8)];
    const fields = (l: CanonicalLead) =>
      Object.fromEntries(
        om.fields
          .filter((f) => f.source.startsWith("contact.") || f.source === "const")
          .map((f) => [
            f.target,
            f.source === "const"
              ? (f.value ?? "")
              : (l.contact[f.source.slice(8) as keyof CanonicalLead["contact"]] ?? null),
          ])
          .filter(([, v]) => v !== null && v !== ""),
      );
    const res = await b.createMany(
      om.object,
      leads.map((l) => ({ fields: fields(l) })),
    );
    for (const r of res) {
      assert.ok(r.ok, JSON.stringify(r));
      if (r.ok) c.track(r.ref);
    }
    const emailField = om.fields.find((f) => f.source === "contact.email")!.target;
    const found = await b.searchByEmail(om.object, [...leads.map((l) => l.contact.email!), "absent@example.org"], {
      fields: [emailField],
      matchFields: { email: emailField },
    });
    for (const l of leads) assert.equal(found.get(l.contact.email!.toLowerCase())?.length, 1, l.contact.email);
    assert.equal(found.get("absent@example.org")?.length ?? 0, 0);
  });

  p.extra?.(contractCase);

  // @relation(TST-002, TST-032, TST-033, scope=range_start)
  // Visible pending marker for the nightly sandbox run (live part).
  if (mode !== "live") {
    test(
      `${p.name} contract: live sandbox run`,
      {
        skip: missing.length
          ? `pending: no sandbox credentials (set ${missing.join(", ")} and CRM_CONTRACT_MODE=live)`
          : "pending: run with CRM_CONTRACT_MODE=live",
      },
      () => {},
    );
  }
  // @relation(TST-002, TST-032, TST-033, scope=range_end)
}

/** Create a record directly (not through the sync): mapped sources from `values`, constants for the rest. */
async function seedRecord(c: CaseCtx, om: MappingDoc["objects"][number], values: Record<string, string>) {
  const fields: Record<string, string> = {};
  for (const f of om.fields) {
    if (values[f.source] !== undefined) fields[f.target] = values[f.source]!;
    else if (f.source === "const" && f.value !== undefined) fields[f.target] = f.value;
  }
  const ref = await c.connector.create(om.object, fields);
  c.track(ref);
  return ref;
}

/** Wrap a connector: the next `op` call reaches the CRM, then its response is lost. */
function loseOnce(c: CrmConnector, op: "create" | "createGraph"): CrmConnector {
  let armed = true;
  return new Proxy(c, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== op || typeof v !== "function") return typeof v === "function" ? v.bind(target) : v;
      return async (...args: unknown[]) => {
        const out = await v.apply(target, args);
        if (armed) {
          armed = false;
          throw new ConnectorError(`${op}: connection lost after the request was sent (injected)`, true, undefined, {
            code: "TIMEOUT",
            ambiguous: true,
          });
        }
        return out;
      };
    },
  });
}

const FIRST = ["Erika", "Jürgen", "Anna", "Thomas", "Ömer", "Sophie", "Lukas", "Mia", "Felix"];
const LAST = ["Mustermann", "Müller", "Schmidt", "Weber", "Yılmaz", "Fischer", "Wagner", "Becker", "Hoffmann"];
const COMPANY = [
  "Acme Antriebe GmbH",
  "Nordlicht Robotik AG",
  "Weserbogen Systems GmbH",
  "Elbtal Sensorik KG",
  "Harz Automation SE",
  "Leine Logistik GmbH",
  "Deister Hydraulik AG",
  "Solling Software GmbH",
  "Ith Industrietechnik GmbH",
];

/** A pronounceable word for k (deterministic): building block of distinct company names. */
export function fakeWord(k: number, salt = 3): string {
  return word(k, salt);
}
function word(k: number, salt: number): string {
  const C = "bdfgklmnprstvz";
  const V = "aeiou";
  let x = k * 7919 + salt;
  let w = "";
  for (let i = 0; i < 3; i++) {
    w += C[x % C.length]! + V[Math.floor(x / C.length) % V.length]!;
    x = Math.floor(x / (C.length * V.length)) + i * 13;
  }
  return w[0]!.toUpperCase() + w.slice(1);
}

/** Deterministic canonical lead for a seed (replay must produce identical requests). */
export function canonicalLead(
  seed: string,
  now: string,
  n: number,
  over: Partial<CanonicalLead["contact"]> = {},
): CanonicalLead {
  const h = Number.parseInt(seed.slice(0, 6), 16) || 7;
  const i = (h + n) % FIRST.length;
  // every n gets its own company (two independent words): identical names at different companies are
  // namesakes for the resolver, so generated leads never merge (names drop digits when normalised)
  const company = `${word(n, 3)} ${word(n, 11)} ${COMPANY[i]!.split(" ").pop()}`;
  const domain = `${company.split(" ").slice(0, 2).join("").toLowerCase()}-${seed.slice(0, 4)}.example.org`;
  const id = `${seed.padEnd(8, "0").slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const contact = {
    firstName: FIRST[i]!,
    // unique per n within the same first name + company group (see distinctSurname)
    lastName: `${LAST[i]!}${n}`,
    email: `ct-${seed}-${n}@${domain}`,
    company: `${company.replace(/ (GmbH|AG|KG|SE)$/, "")} ${seed.slice(0, 4)} ${company.split(" ").pop()}`,
    jobTitle: "Head of Engineering",
    website: `https://www.${domain}`,
    city: "Hannover",
    country: "Germany",
    ...over,
  };
  for (const [k, v] of Object.entries(contact)) if (v === undefined) delete (contact as Record<string, unknown>)[k];
  return {
    id,
    contact,
    answers: { interest: ["Drives", "Sensors"], budget: true, timeline: "< 3 months" },
    questions: [
      { id: "interest", label: "Interest", type: "multi", options: ["Drives", "Sensors", "Software"] },
      { id: "budget", label: "Budget approved", type: "boolean" },
      { id: "timeline", label: "Timeline", type: "single", options: ["< 3 months", "3-12 months", "later"] },
    ],
    lead: { source: "card", score: 80, capturedAt: now, capturedBy: "booth-1", completedAt: now },
    event: { id: "00000000-0000-4000-8000-000000000001", name: "Contract Messe", startsOn: now.slice(0, 10) },
    consent: { marketingEmail: true, capturedAt: now, noticeVersion: "v1" },
    answerSummary: "Interest: Drives, Sensors\nBudget approved: yes\nTimeline: < 3 months",
    activityBody: `Lead captured at Contract Messe (${now.slice(0, 10)}) by booth-1, source: card\nLead score: 80/100\nMarketing email consent: yes (${now}, notice v1)\n\nInterest: Drives, Sensors\nBudget approved: yes\nTimeline: < 3 months`,
  };
}
