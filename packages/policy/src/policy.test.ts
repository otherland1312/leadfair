// @relation(TST-045, REQ-F-097, scope=file)
// Permission matrix, each role x each action, against an independently
// written expectation table (not derived from the GRANTS table it checks).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIONS,
  ROLES,
  actionsOf,
  can,
  canAppendNote,
  canEditNote,
  teamViewEvents,
  type Action,
  type Role,
} from "./index.ts";

// Columns: O=owner A=admin E=event_manager B=booth_staff X=expert R=reviewer V=viewer I=integration ("x" = allow)
const MATRIX: Record<Action, string> = {
  //                      O A E B X R V I
  "tenant.read": "x x x x x x x x",
  "member.read": "x x x . . . . .",
  "member.manage": "x x . . . . . .",
  "member.manage_owner": "x . . . . . . .",
  "apikey.manage": "x x . . . . . .",
  "audit.read": "x x . . . . . .",
  "event.create": "x x x . . . . .",
  "event.read": "x x x x x x x x",
  "event.update": "x x x . . . . .",
  "lead.capture": "x x x x x . . x",
  "lead.read": "x x x x . x x x",
  "lead.update": "x x x . . x . .",
  "lead.export": "x x x . . . . x",
  "lead.sync_retry": "x x x . . . . .",
  "extract.run": "x x x x x . . x",
  "crm.inspect": "x x . . . . . .",
  "integration.read": "x x . . . . . .",
  "integration.manage": "x x . . . . . .",
  "review.read": "x x x . . x . .",
  "review.decide": "x x x . . x . .",
  "sync.read": "x x x . . . . .",
  "billing.read": "x x x . . . . .",
  "billing.manage": "x x . . . . . .",
  "privacy.manage": "x x . . . . . .",
  "followup.manage": "x x x . . . . .",
  "followup.send": "x x x x . . . .",
  "analytics.read": "x x x . . x x .",
  "webhook.read": "x x . . . . . x",
  "webhook.manage": "x x . . . . . x",
  // @relation(US-416, US-210a-AC6, scope=range_start)
  "team.read": "x x x x x x x .",
  // @relation(US-416, US-210a-AC6, scope=range_end)
  "note.append": "x x x x x . . .",
  "console.access": "x x x . . x x .",
  "consent_text.read": "x x x x x x x x",
  // @relation(US-249, US-210, US-229, US-261, US-248-AC4, US-346, US-352, scope=range_start)
  // Push to every human member (mentions and key-account alerts reach read-only roles
  // too; device keys have no person behind them), account label for the capturing roles
  // rule and channel setup for managers, colleague's Teams address by admins, draft for the
  // conversation-owning console roles (like followup.send), report and costs for owners/admins/event manager
  "push.register": "x x x x x x x .",
  // @relation(US-249, US-210, US-229, US-261, US-248-AC4, US-346, US-352, scope=range_end)
  "account.read": "x x x x x . . .",
  "keyaccount.manage": "x x x . . . . .",
  "teams.manage": "x x x . . . . .",
  "member.teams_address": "x x . . . . . .",
  "draft.create": "x x x x . . . .",
  "report.read": "x x x . . . x .", // the read-only head of sales reads the report (team figures; no cost)
  "event.cost.manage": "x x x . . . . .",
};
const ORDER: Role[] = ["owner", "admin", "event_manager", "booth_staff", "expert", "reviewer", "viewer", "integration"];

// @relation(TST-045, REQ-F-097, US-416-AC1, scope=range_start)
test("role x action matrix (incl. team view, note append, console access, follow-up send) matches the expected table", () => {
  assert.deepEqual(Object.keys(MATRIX).sort(), [...ACTIONS].sort(), "matrix covers every action");
  assert.deepEqual([...ORDER].sort(), [...ROLES].sort(), "matrix covers every role");
  for (const action of ACTIONS) {
    const cells = MATRIX[action].split(" ");
    ORDER.forEach((role, i) => {
      const subject = {
        kind: role === "integration" ? "apikey" : "user",
        role,
        eventScopes: null,
        mfa: true,
        scopes: [...ACTIONS],
      } as const;
      const d = can(subject, action);
      assert.equal(d.allow, cells[i] === "x", `${role} ${action}: expected ${cells[i] === "x" ? "allow" : "deny"}`);
    });
  }
});
// @relation(TST-045, REQ-F-097, US-416-AC1, scope=range_end)

// @relation(TST-045, REQ-F-097, scope=range_start)
test("event scoping: scoped roles see only their events, owner/admin see all", () => {
  for (const role of ["event_manager", "booth_staff", "reviewer", "viewer"] as const) {
    const s = { kind: "user", role, eventScopes: ["ev-a"], mfa: true } as const;
    assert.equal(can(s, "lead.read", { eventId: "ev-a" }).allow, true, role);
    assert.deepEqual(can(s, "lead.read", { eventId: "ev-b" }), { allow: false, reason: "event_scope" }, role);
  }
  for (const role of ["owner", "admin"] as const) {
    assert.equal(
      can({ kind: "user", role, eventScopes: ["ev-a"], mfa: true }, "lead.read", { eventId: "ev-b" }).allow,
      true,
      role,
    );
  }
  const key = {
    kind: "apikey",
    role: "integration",
    eventScopes: ["ev-a"],
    mfa: false,
    scopes: ["lead.capture"],
  } as const;
  assert.equal(can(key, "lead.capture", { eventId: "ev-b" }).allow, false);
});
// @relation(TST-045, REQ-F-097, scope=range_end)

// @relation(TST-045, REQ-F-097, scope=range_start)
test("API keys are limited to their scopes", () => {
  const key = { kind: "apikey", role: "integration", eventScopes: null, mfa: false, scopes: ["lead.read"] } as const;
  assert.equal(can(key, "lead.read").allow, true);
  assert.deepEqual(can(key, "lead.capture"), { allow: false, reason: "key_scope" });
  assert.deepEqual(
    can({ ...key, scopes: ["audit.read"] }, "audit.read"),
    { allow: false, reason: "role" },
    "a scope cannot widen the role",
  );
});
// @relation(TST-045, REQ-F-097, scope=range_end)

// @relation(TST-072, REQ-NF-045, scope=range_start)
test("owner and admin without MFA are denied everything", () => {
  for (const role of ["owner", "admin"] as const) {
    for (const a of ACTIONS)
      assert.deepEqual(can({ kind: "user", role, eventScopes: null, mfa: false }, a), {
        allow: false,
        reason: "mfa_required",
      });
  }
  assert.equal(
    can({ kind: "user", role: "booth_staff", eventScopes: null, mfa: false }, "lead.capture").allow,
    true,
    "MFA is required for admin roles only (MVP)",
  );
});
// @relation(TST-072, REQ-NF-045, scope=range_end)

// @relation(US-416-AC1, US-210a-AC6, scope=range_start)
test("note log: team roles append in their events, reviewer and read-only only read; capturers append to their own", () => {
  const conv = { eventId: "ev-a", capturedByPrincipal: "user:jonas" };
  const user = (role: Role, scopes: string[] | null = ["ev-a"]) =>
    ({ kind: "user", role, eventScopes: scopes, mfa: true }) as const;
  for (const r of ["booth_staff", "expert", "event_manager"] as const) {
    assert.equal(
      canAppendNote(user(r), "user:me", conv),
      true,
      `${r} appends to a colleague's conversation of its event`,
    );
    assert.equal(canAppendNote(user(r, ["ev-b"]), "user:me", conv), false, `${r} not in another event`);
  }
  for (const r of ["reviewer", "viewer"] as const) {
    assert.equal(canAppendNote(user(r), "user:me", conv), false, `${r} reads only`);
    assert.equal(can(user(r), "team.read", { eventId: "ev-a" }).allow, true, `${r} reads the team view`);
  }
  const key = { kind: "apikey", role: "integration", eventScopes: null, mfa: false, scopes: ["lead.capture"] } as const;
  assert.equal(
    canAppendNote(key, "apikey:k1", { eventId: "ev-a", capturedByPrincipal: "apikey:k1" }),
    true,
    "a device key appends to its own conversation",
  );
  assert.equal(canAppendNote(key, "apikey:k1", conv), false, "but not to a colleague's");
  assert.equal(canEditNote("user:me", "user:me"), true);
  assert.equal(canEditNote("user:me", "user:jonas"), false, "authors edit only their own entries, managers included");
});
// @relation(US-416-AC1, US-210a-AC6, scope=range_end)

// @relation(US-414, US-216, scope=range_start)
test("team view events: users with team.read in scope; API keys never", () => {
  assert.deepEqual(teamViewEvents({ kind: "user", role: "booth_staff", eventScopes: ["a"], mfa: false }, ["a", "b"]), [
    "a",
  ]);
  assert.deepEqual(teamViewEvents({ kind: "user", role: "owner", eventScopes: null, mfa: true }, ["a", "b"]), [
    "a",
    "b",
  ]);
  assert.deepEqual(
    teamViewEvents({ kind: "apikey", role: "integration", eventScopes: null, mfa: false, scopes: ["team.read"] }, [
      "a",
    ]),
    [],
  );
  assert.ok(
    !actionsOf({ kind: "user", role: "booth_staff", eventScopes: null, mfa: false }).includes("console.access"),
    "booth staff have no console access",
  );
  assert.ok(
    actionsOf({ kind: "user", role: "event_manager", eventScopes: null, mfa: false }).includes("console.access"),
  );
});
// @relation(US-414, US-216, scope=range_end)

// @relation(US-249-AC1, US-229-AC2, US-261-AC1, US-352-AC2, scope=range_start)
test("booth signal and account actions: event-scoped where they touch one event; API keys can never be granted them", () => {
  const em = { kind: "user", role: "event_manager", eventScopes: ["ev-a"], mfa: false } as const;
  for (const a of [
    "account.read",
    "keyaccount.manage",
    "teams.manage",
    "draft.create",
    "report.read",
    "event.cost.manage",
  ] as const) {
    assert.equal(can(em, a, { eventId: "ev-a" }).allow, true, `${a} in own event`);
    assert.deepEqual(
      can(em, a, { eventId: "ev-b" }),
      { allow: false, reason: "event_scope" },
      `${a} not in another event`,
    );
  }
  const staff = { kind: "user", role: "booth_staff", eventScopes: ["ev-a"], mfa: false } as const;
  assert.equal(
    can(staff, "push.register", { eventId: "ev-b" }).allow,
    true,
    "push tokens belong to the device session, not to one event",
  );
  assert.equal(
    can(staff, "member.teams_address").allow,
    false,
    "colleagues' Teams addresses are set by admins only (own address via the profile)",
  );
  const key = { kind: "apikey", role: "integration", eventScopes: null, mfa: false, scopes: [...ACTIONS] } as const;
  for (const a of [
    "push.register",
    "account.read",
    "keyaccount.manage",
    "teams.manage",
    "member.teams_address",
    "draft.create",
    "report.read",
    "event.cost.manage",
  ] as const) {
    assert.deepEqual(can(key, a), { allow: false, reason: "role" }, `apikey ${a}`);
  }
});
// @relation(US-249-AC1, US-229-AC2, US-261-AC1, US-352-AC2, scope=range_end)
