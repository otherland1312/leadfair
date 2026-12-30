// Story gate: fixture stories, fixture JUnit. A false pass is the worst failure, so most cases here
// assert that something is NOT counted. Story ids in this file are fixtures (the gate's source scan skips tools/trace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  flowTagErrors,
  junitCases,
  satisfies,
  staticTags,
  storyGate,
  storyTag,
  tagsOf,
  type Baseline,
  type Case,
  type GateInput,
} from "./stories-gate.ts";
import {
  buildFiles,
  contentHash,
  parseStories,
  validateStoriesFile,
  type DecisionsFile,
  type StoriesFile,
} from "./stories-sync.ts";
import { validateUsability } from "./usability.ts";
import { idsIn } from "./markers.ts";

/** Marker text built from pieces, so that StrictDoc and the gates do not read the fixtures as markers. */
const REL = "@" + "relation";

/** A fixture story as in stories.sdoc: a composite [[STORY]] holding one [CRITERION] per acceptance criterion. For
 *  short fixtures, `rest` may end with the criteria as "ACCEPTANCE: >>> AC1 [level] text ... <<<", one paragraph each. */
const story = (id: string, title: string, rest: string) => {
  const acc = /ACCEPTANCE: >>>\n([\s\S]*?)\n<<<$/.exec(rest);
  const fields = acc ? rest.slice(0, acc.index).replace(/\n$/, "") : rest;
  const crit = (acc?.[1] ?? "")
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((p) => {
      const m = /^AC(\d+) \[([a-z0-9-]+)\] ([\s\S]+)$/.exec(p)!;
      return criterion(`${id}-AC${m[1]}`, m[2]!, m[3]!, id);
    });
  return `[[STORY]]\nUID: ${id}\nTITLE: ${title}\nSTATEMENT: >>>\nAs X, I want Y.\n<<<\n${fields}\n${crit.join("")}\n[[/STORY]]\n`;
};
const criterion = (uid: string, level: string, text: string, parent: string | null) =>
  `\n[CRITERION]\nUID: ${uid}\nLEVEL: ${level}\nSTATEMENT: >>>\n${text}\n<<<\n` +
  (parent ? `RELATIONS:\n- TYPE: Parent\n  VALUE: ${parent}\n` : "");
const US102 = story(
  "US-102",
  "Sync rules",
  "PRIORITY: MVP\nROUND: now\nSTATUS: partial\nUI: no\nACCEPTANCE: >>>\nAC1 [int] Rows equal the RLS set.\n\nAC2 [unit] Pure function.\n<<<",
);
const MD = [
  "[DOCUMENT]\nTITLE: fixture\n",
  "[[SECTION]]\nTITLE: Before the fair\n",
  story(
    "US-101",
    "Create the event",
    "PRIORITY: MVP\nROUND: now\nSTATUS: done\nUI: yes\nACCEPTANCE: >>>\nAC1 [e2e-web] Given a new event, then it is created.\n\n" +
      "AC2 [int] The API stores it.\n\nAC3 [unit] shared conformance suite\n\nAC4 [device-lab] It is fast.\n<<<",
  ),
  US102,
  story(
    "US-103",
    "Later thing",
    "PRIORITY: post-MVP\nROUND: R+1\nSTATUS: missing\nUI: yes\nDECIDED_BY: D2\nACCEPTANCE: >>>\nAC1 [e2e-device] Given a phone,\nthen it works.\n<<<",
  ),
  story(
    "US-104b",
    "Pilot thing",
    "PRIORITY: MVP\nROUND: pilot\nSTATUS: missing\nUI: no\nACCEPTANCE: >>>\nAC1 [int] Something.\n<<<",
  ),
  story("US-105", "DEPRECATED (merged into US-101)", "MERGED_INTO: US-101"),
  "[[/SECTION]]\n",
].join("\n");
const DEC =
  "[DOCUMENT]\nTITLE: d\n\n[DECISION]\nUID: D1\nTITLE: a\nSTATEMENT: a\n\n[DECISION]\nUID: D2\nTITLE: b\nSTATEMENT: b\n";

const files = (md = MD) => buildFiles(md, DEC);
const base = (over: Partial<GateInput> = {}): GateInput => {
  const f = files();
  return {
    stories: f.stories,
    decisions: f.decisions,
    usability: {},
    baseline: null,
    cases: [],
    tags: [],
    mode: "branch",
    ...over,
  };
};
/** A JUnit case and the UIDs that the markers around its test give it (here: the ids written in the fixture name). */
const kase = (name: string, level: Case["level"], status: Case["status"]): Case => ({
  name,
  level,
  status,
  uids: idsIn(name),
});
const pass = (name: string, level: Case["level"]): Case => kase(name, level, "pass");
const all101 = (lvl: { e2e?: Case["level"] } = {}) => [
  pass("US-101/AC1 web", lvl.e2e ?? "e2e-web"),
  pass("US-101/AC2 api", "int"),
  pass("US-101/AC3 unit", "unit"),
];
const all102 = () => [pass("US-102/AC1 rls", "int"), pass("US-102/AC2 fn", "unit")];
const UX_OK = { "US-101": { result: "pass" as const, date: "2026-11-01" } };

test("criteria: one [CRITERION] per acceptance criterion inside its [[STORY]], numbered in order, known levels only", () => {
  const head = "PRIORITY: MVP\nROUND: now\nSTATUS: done\nUI: no";
  const wrap = (crit: string) =>
    `[[STORY]]\nUID: US-301\nTITLE: t\nSTATEMENT: >>>\nAs X.\n<<<\n${head}\n${crit}\n[[/STORY]]\n`;
  const ok = wrap(
    criterion("US-301-AC1", "e2e-web", "Given A,\nthen B.", "US-301") +
      criterion("US-301-AC2", "unit", "shared suite", "US-301") +
      criterion("US-301-AC3", "int", "C holds.", "US-301"),
  );
  assert.deepEqual(parseStories(ok)["US-301"]!.acs, [
    { n: 1, level: "e2e-web", text: "Given A, then B." },
    { n: 2, level: "unit", text: "shared suite" },
    { n: 3, level: "int", text: "C holds." },
  ]);
  const bad = (crit: string, re: RegExp) => assert.throws(() => parseStories(wrap(crit)), re);
  bad("", /no acceptance criteria/);
  bad(criterion("US-301-AC1", "int", "a", "US-301") + criterion("US-301-AC3", "int", "b", "US-301"), /out of order/);
  bad(criterion("US-301-AC1", "manual", "a", "US-301"), /unknown level/);
  bad(criterion("US-302-AC1", "int", "a", "US-301"), /must read US-301-AC<n>/);
  bad(criterion("US-301-AC1", "int", "a", null), /Parent relation/);
  bad(criterion("US-301-AC1", "int", "a", "US-307"), /Parent relation/);
  assert.throws(
    () => parseStories(ok + criterion("US-301-AC4", "int", "loose", "US-301")),
    /not inside a \[\[STORY\]\]/,
  );
});

test("parse: rounds, deferral decision ids, deprecated stories, ui flag", () => {
  const s = parseStories(MD);
  assert.deepEqual(Object.keys(s), ["US-101", "US-102", "US-103", "US-104b", "US-105"]);
  assert.deepEqual(
    [s["US-101"]!.round, s["US-101"]!.status, s["US-101"]!.acs.length, s["US-101"]!.ui],
    ["now", "done", 4, true],
  );
  assert.deepEqual([s["US-102"]!.round, s["US-102"]!.deferred_by, s["US-102"]!.ui], ["now", null, false]);
  assert.deepEqual(
    [s["US-103"]!.round, s["US-103"]!.deferred_by, s["US-103"]!.acs[0]!.text],
    ["R+1", "D2", "Given a phone, then it works."],
  );
  assert.deepEqual([s["US-104b"]!.round, s["US-104b"]!.deferred_by], ["pilot", null]);
  assert.deepEqual([s["US-105"]!.deprecated, s["US-105"]!.merged_into], [true, "US-101"]);
  assert.throws(
    () => parseStories(story("US-200", "x", "ROUND: soon\nSTATUS: done\nACCEPTANCE: >>>\nAC1 [int] a\n<<<")),
    /ROUND/,
  );
});

test("stories.json: content hash catches hand edits; regeneration is deterministic", () => {
  const f = files();
  assert.deepEqual(validateStoriesFile(f.stories, f.decisions), []);
  assert.deepEqual(JSON.stringify(files().stories), JSON.stringify(f.stories));
  const edited: StoriesFile = JSON.parse(JSON.stringify(f.stories));
  edited.stories["US-102"]!.round = "R+1";
  assert.ok(validateStoriesFile(edited).some((e) => /hash mismatch/.test(e)));
  edited.content_sha256 = contentHash(edited.stories);
  edited.stories["US-102"]!.deferred_by = "D77";
  edited.content_sha256 = contentHash(edited.stories);
  assert.ok(validateStoriesFile(edited, f.decisions).some((e) => /D77 is not in decisions/.test(e)));
});

test("tags: criterion and story UIDs of the markers; suffix letters; other UIDs are no story tags", () => {
  assert.deepEqual(storyTag("US-101-AC2"), { story: "US-101", ac: 2 });
  assert.deepEqual(storyTag("US-104b-AC1"), { story: "US-104b", ac: 1 });
  assert.deepEqual(storyTag("US-102"), { story: "US-102", ac: null });
  assert.equal(storyTag("REQ-F-001"), null);
  assert.equal(storyTag("US-101/AC2"), null, "the old tag form is no UID");
  assert.deepEqual(tagsOf(["TST-001", "US-102-AC1"]), [{ story: "US-102", ac: 1 }]);
});

test("a case proves only the UIDs of its markers: an id in its name counts for nothing", () => {
  const named: Case = { name: "US-101/AC1 web", level: "e2e-web", status: "pass" };
  const r = storyGate(base({ cases: [named, ...all101().slice(1), ...all102()], usability: UX_OK }));
  assert.ok(
    r.errors.some((e) => e.startsWith("(G2) US-101/AC1 [e2e-web]: no tagged test")),
    r.errors.join("\n"),
  );
});

test("JUnit: node (suite names apply to cases, file -> level), Playwright, Maestro status attributes", () => {
  const node = `<testsuites><testsuite name="US-101/AC2 suite"><testcase name="a" file="/r/tests/x.int.test.ts"/><testcase name="b" file="/r/p/y.test.ts" failure="x"><failure message="x"/></testcase><testcase name="c" file="/r/p/y.test.ts"><skipped/></testcase></testsuite><testcase name="top &amp; US-102/AC2" file="/r/p/z.test.ts"/></testsuites>`;
  const c = junitCases(node);
  assert.deepEqual(c[0]!.path, ["US-101/AC2 suite", "a"], "the suite names and the own name, for markers.ts");
  assert.deepEqual(
    c.map((x) => [x.name, x.level, x.status]),
    [
      ["US-101/AC2 suite > a", "int", "pass"],
      ["US-101/AC2 suite > b", "unit", "fail"],
      ["US-101/AC2 suite > c", "unit", "skip"],
      ["top & US-102/AC2", "unit", "pass"],
    ],
  );
  const arrow = junitCases(
    `<testsuites><testsuite name="no consent -> no follow-up"><testcase name="US-102/AC1 a -> b" file="/r/t/x.int.test.ts"/></testsuite></testsuites>`,
  );
  assert.deepEqual(
    arrow.map((x) => [x.name, x.level]),
    [["no consent -> no follow-up > US-102/AC1 a -> b", "int"]],
    "raw > in attribute values",
  );
  const pw = `<testsuites><testsuite name="setup.spec.ts"><testcase name="US-101/AC1 create" classname="setup.spec.ts"></testcase><testcase name="US-101/AC1 other"><failure message="t"/></testcase></testsuite></testsuites>`;
  assert.equal(junitCases(pw)[0]!.classname, "setup.spec.ts");
  assert.deepEqual(
    junitCases(
      `<testsuites><testsuite name="a.spec.ts"><testcase name="group › title" classname="a.spec.ts"/></testsuite></testsuites>`,
    )[0]!.path,
    ["a.spec.ts", "group", "title"],
    "Playwright joins describe and title with ›",
  );
  assert.deepEqual(
    junitCases(pw, "e2e-web").map((x) => [x.level, x.status]),
    [
      ["e2e-web", "pass"],
      ["e2e-web", "fail"],
    ],
  );
  const maestro = `<testsuites><testsuite name="Test Suite"><testcase id="f1" name="US-103/AC1 ok" classname="f1" status="SUCCESS"/><testcase id="f2" name="x" status="ERROR"><failure>boom</failure></testcase><testcase id="f3" name="y" status="ERROR"/></testsuite></testsuites>`;
  assert.deepEqual(
    junitCases(maestro, "e2e-device").map((x) => x.status),
    ["pass", "fail", "fail"],
  );
});

test("levels: higher satisfies lower; web and device branches never satisfy each other", () => {
  assert.ok(satisfies("int", "unit") && satisfies("e2e-web", "int") && satisfies("device-lab", "e2e-device"));
  assert.ok(
    !satisfies("unit", "int") &&
      !satisfies("int", "e2e-web") &&
      !satisfies("e2e-web", "e2e-device") &&
      !satisfies("e2e-device", "e2e-web") &&
      !satisfies("device-lab", "e2e-web"),
  );
});

test("G2: everything covered at the right level -> green; device-lab ACs never gate", () => {
  const r = storyGate(base({ cases: [...all101(), ...all102()], usability: UX_OK }));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(
    r.rows.map((x) => [x.id, x.green]),
    [
      ["US-101", true],
      ["US-102", true],
    ],
  );
  assert.deepEqual(
    r.deviceLab.map((a) => a.key),
    ["US-101/AC4"],
  );
});

test("G2 false-pass guards: lower level, wrong branch, bare tag, static tag without a result, a non-now tag", () => {
  const cases = [
    pass("US-101/AC1 at int only", "int"),
    pass("US-101 bare tag", "e2e-web"),
    pass("US-101/AC2 api", "int"),
    pass("US-101/AC3 u", "unit"),
    ...all102(),
  ];
  const r = storyGate(base({ cases, usability: UX_OK }));
  assert.ok(
    r.errors.some((e) => e.startsWith("(G2) US-101/AC1 [e2e-web]: only passing below")),
    r.errors.join("\n"),
  );
  const r2 = storyGate(
    base({ cases: [pass("US-101/AC1 phone", "e2e-device"), ...all101().slice(1), ...all102()], usability: UX_OK }),
  );
  assert.ok(
    r2.errors.some((e) => e.startsWith("(G2) US-101/AC1")),
    "a device run does not prove a console AC",
  );
  const r3 = storyGate(
    base({
      cases: [...all101().slice(1), ...all102()],
      tags: [{ file: "tests/console/a.spec.ts", story: "US-101", ac: 1 }],
      usability: UX_OK,
    }),
  );
  assert.ok(r3.errors.some((e) => e === "(G2) US-101/AC1 [e2e-web]: tagged but no JUnit result at e2e-web"));
  assert.equal(r3.rows[0]!.green, false);
  const r4 = storyGate(
    base({ cases: [...all101(), ...all102(), pass("US-103/AC1 later", "e2e-device")], usability: UX_OK }),
  );
  assert.deepEqual(r4.errors, [], "G8: tags of non-now stories never fail");
  assert.equal(r4.nonNowTags.length, 1);
});

test("G1 unknown story or AC number in a marker; G3 failing or skipped tagged case", () => {
  const ghost = ["US", "999"].join("-");
  const r = storyGate(
    base({
      cases: [...all101(), ...all102()],
      tags: [
        { file: "a.test.ts", story: "US-105", ac: 1 },
        { file: "b.test.ts", story: ghost, ac: 1 },
        { file: "c.test.ts", story: "US-102", ac: 9 },
      ],
      usability: UX_OK,
    }),
  );
  assert.ok(r.errors.some((e) => e.startsWith("(G1)") && e.includes(`unknown story ${ghost}`)));
  assert.ok(r.errors.some((e) => e.startsWith("(G1)") && e.includes("US-102 has no AC9")));
  assert.ok(
    r.errors.some((e) => e === "(G1) a.test.ts: US-105 has no AC1"),
    "deprecated stories have no ACs",
  );
  const f = kase("US-102/AC2 flaky", "unit", "fail");
  const s = kase("US-102/AC2 skipped", "unit", "skip");
  const r2 = storyGate(base({ cases: [...all101(), ...all102(), f, s], usability: UX_OK }));
  assert.ok(r2.errors.some((e) => e.startsWith("(G3) US-102/AC2: case failed")));
  assert.ok(r2.errors.some((e) => e.startsWith("(G3) US-102/AC2: case skipped")));
  assert.equal(r2.rows[1]!.acs[1]!.state, "failing", "one passing case does not outweigh a failing one");
  const bare = storyGate(
    base({
      cases: [...all101(), ...all102(), kase("US-102 bare but failing", "int", "fail")],
      usability: UX_OK,
    }),
  );
  assert.ok(
    bare.errors.some((e) => e.startsWith("(G3) US-102: case failed")),
    "a bare tag never covers, but its failure still counts",
  );
});

test("G4: leaving now needs a decision id in decisions.json; deletion is never allowed", () => {
  const prev = files().stories;
  const moved = (id: string) =>
    files(MD.replace("ROUND: now\nSTATUS: partial", `ROUND: R+1\nSTATUS: partial${id ? `\nDECIDED_BY: ${id}` : ""}`));
  const noId = moved("");
  const r = storyGate(base({ stories: noId.stories, base: { stories: prev }, cases: all101(), usability: UX_OK }));
  assert.ok(
    r.errors.some((e) => e.startsWith("(G4) US-102 left round=now")),
    r.errors.join("\n"),
  );
  const unknown = moved("D9");
  assert.ok(
    storyGate(
      base({ stories: unknown.stories, base: { stories: prev }, cases: all101(), usability: UX_OK }),
    ).errors.some((e) => e.startsWith("(G4) US-102")),
  );
  const ok = moved("D1");
  assert.deepEqual(
    storyGate(base({ stories: ok.stories, base: { stories: prev }, cases: all101(), usability: UX_OK })).errors,
    [],
  );
  const gone = files(MD.replace(US102, ""));
  assert.ok(
    storyGate(base({ stories: gone.stories, base: { stories: prev }, cases: all101(), usability: UX_OK })).errors.some(
      (e) => e.startsWith("(G4) US-102 was a now-story and was deleted"),
    ),
  );
  const dep = (d: string) =>
    files(
      MD.replace(
        US102,
        story("US-102", "DEPRECATED (merged into US-101)", `MERGED_INTO: US-101${d ? `\nDECIDED_BY: ${d}` : ""}`),
      ),
    );
  assert.ok(
    storyGate(
      base({ stories: dep("").stories, base: { stories: prev }, cases: all101(), usability: UX_OK }),
    ).errors.some((e) => e.startsWith("(G4) US-102 left round=now (DEPRECATED)")),
  );
  assert.deepEqual(
    storyGate(base({ stories: dep("D1").stories, base: { stories: prev }, cases: all101(), usability: UX_OK })).errors,
    [],
  );
  // without a base ref, the committed baseline's now list is the reference
  const bl: Baseline = { now_stories: ["US-101", "US-102"], acs: [], usability: [] };
  assert.ok(
    storyGate(base({ stories: noId.stories, baseline: bl, cases: all101(), usability: UX_OK })).errors.some((e) =>
      e.startsWith("(G4) US-102"),
    ),
  );
});

test("baseline: allow-listed failures pass in branch mode, never in release mode; a passing entry must be removed", () => {
  const bl: Baseline = { now_stories: ["US-101", "US-102"], acs: ["US-102/AC1", "US-102/AC2"], usability: ["US-101"] };
  const r = storyGate(base({ baseline: bl, cases: all101() }));
  assert.deepEqual(r.errors, []);
  assert.equal(r.rows[1]!.acs[0]!.allowed, true);
  const m = storyGate(base({ baseline: bl, cases: all101(), mode: "release" }));
  assert.ok(m.errors.some((e) => e.startsWith("(G2) US-102/AC1")));
  assert.ok(m.errors.some((e) => e.startsWith("(G6) US-101")));
  const stale = storyGate(base({ baseline: bl, cases: [...all101(), pass("US-102/AC2 now done", "unit")] }));
  assert.ok(stale.errors.some((e) => e.startsWith("(baseline) US-102/AC2 now passes")));
  const junk = storyGate(base({ baseline: { ...bl, acs: [...bl.acs, "US-103/AC1", "US-101/AC4"] }, cases: all101() }));
  assert.ok(junk.errors.some((e) => e.startsWith("(baseline) US-103/AC1 is not a gating now-AC")));
  assert.ok(
    junk.errors.some((e) => e.startsWith("(baseline) US-101/AC4 is not a gating now-AC")),
    "device-lab ACs are not gating",
  );
});

test("baseline ratchet against the base branch: may only shrink, except for ACs that are new to now", () => {
  const prevStories = files().stories;
  const prevBl: Baseline = { now_stories: ["US-101", "US-102"], acs: ["US-102/AC1"], usability: [] };
  const grown: Baseline = {
    now_stories: ["US-101", "US-102"],
    acs: ["US-102/AC1", "US-102/AC2"],
    usability: ["US-101"],
  };
  const r = storyGate(base({ baseline: grown, base: { stories: prevStories, baseline: prevBl }, cases: all101() }));
  assert.ok(r.errors.some((e) => e.startsWith("(baseline) US-102/AC2 was added")));
  assert.ok(r.errors.some((e) => e.startsWith("(baseline) usability US-101 was added")));
  // US-104b pulled into now (with a new AC): its failing AC may join the allow-list
  const pulled = files(MD.replace("ROUND: pilot", "ROUND: now"));
  const bl2: Baseline = {
    now_stories: ["US-101", "US-102", "US-104b"],
    acs: ["US-102/AC1", "US-102/AC2", "US-104b/AC1"],
    usability: [],
  };
  const r2 = storyGate(
    base({
      stories: pulled.stories,
      baseline: bl2,
      base: { stories: prevStories, baseline: { ...prevBl, acs: ["US-102/AC1", "US-102/AC2"] } },
      cases: all101(),
      usability: UX_OK,
    }),
  );
  assert.deepEqual(r2.errors, []);
});

test("G6 usability: no record fails; open-blocker fails a branch merge; open-major passes a branch merge but not a release", () => {
  const cases = [...all101(), ...all102()];
  assert.ok(
    storyGate(base({ cases })).errors.some(
      (e) => e === "(G6) US-101: no usability record in requirements/usability.json",
    ),
  );
  const rec = (result: "pass" | "open-major" | "open-blocker") => ({ "US-101": { result, date: "2026-11-01" } });
  assert.ok(
    storyGate(base({ cases, usability: rec("open-blocker") })).errors.some((e) =>
      e.startsWith("(G6) US-101: usability record is open-blocker"),
    ),
  );
  assert.deepEqual(storyGate(base({ cases, usability: rec("open-major") })).errors, []);
  assert.ok(
    storyGate(base({ cases, usability: rec("open-major"), mode: "release" })).errors.some((e) =>
      e.startsWith("(G6) US-101"),
    ),
  );
  assert.equal(
    storyGate(base({ cases, usability: rec("pass") })).rows[1]!.usability,
    null,
    "non-ui stories need no record",
  );
});

test("G5 status honesty: warning on a branch merge, error on a release", () => {
  const r = storyGate(
    base({
      cases: all101(),
      usability: UX_OK,
      baseline: { now_stories: [], acs: ["US-102/AC1", "US-102/AC2"], usability: [] },
    }),
  );
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  const lie = storyGate(
    base({
      cases: all101().slice(1),
      usability: UX_OK,
      baseline: { now_stories: [], acs: ["US-101/AC1", "US-102/AC1", "US-102/AC2"], usability: [] },
    }),
  );
  assert.ok(lie.warnings.some((w) => w.startsWith("(G5) US-101: status=done but AC1")));
  const stale = storyGate(base({ cases: [...all101(), ...all102()], usability: UX_OK, mode: "release" }));
  assert.ok(stale.errors.some((e) => e.startsWith("(G5) US-102: all gating ACs pass but status=partial")));
});

test("usability.json validator: fields, enums, dates, findings consistent with the result", () => {
  const f = files().stories;
  const good = {
    $comment: "x",
    "US-101": { result: "pass", date: "2026-11-01", findings: { blocker: 0, major: 0, minor: 3 } },
  } as const;
  assert.deepEqual(validateUsability(good, f), []);
  const bad = {
    "US-102": { result: "pass", date: "2026-11-01" },
    "US-101": { result: "ok", date: "01.11.2026", extra: 1 },
  };
  const e = validateUsability(bad as never, f);
  assert.ok(e.includes("US-102: not a ui story (no usability record expected)"));
  assert.ok(
    e.some((x) => x.includes("unknown field extra")) &&
      e.some((x) => x.includes("result must be")) &&
      e.some((x) => x.includes("YYYY-MM-DD")),
  );
  const contradicts = {
    "US-101": { result: "pass", date: "2026-11-01", findings: { blocker: 1, major: 0, minor: 0 } },
  } as const;
  assert.ok(validateUsability(contradicts, f).some((x) => x.includes("contradicts")));
  assert.ok(
    validateUsability({ "US-101": { result: "pass", date: "2999-01-01" } }, f).some((x) => x.includes("future")),
  );
});

test("Maestro flows: a flow with a story marker needs a name:; ids in name: or tags: are refused", () => {
  const ok = `# ${REL}(US-101-AC1, scope=file)\nappId: a\nname: "works"\ntags:\n  - e2e-device\n---\n- launchApp\n`;
  assert.deepEqual(flowTagErrors("f.yaml", ok), []);
  assert.ok(
    flowTagErrors("f.yaml", `# ${REL}(US-101-AC1, scope=file)\nappId: a\n---\n- launchApp\n`).some((e) =>
      e.includes("needs a name:"),
    ),
  );
  assert.ok(
    flowTagErrors("f.yaml", 'appId: a\nname: "US-101/AC1 works"\n---\n').some((e) => e.includes("links nothing")),
  );
  assert.ok(
    flowTagErrors("f.yaml", "appId: a\nname: x\ntags:\n  - US-101/AC1\n---\n").some((e) => e.includes("links nothing")),
  );
  assert.deepEqual(
    flowTagErrors("f.yaml", "appId: a\nname: x\n---\n- runFlow: US-249-tap.yaml\n"),
    [],
    "a file name is no id",
  );
});

test("source scan: the markers of test files and e2e flows only; tools/trace fixtures are skipped", () => {
  const d = mkdtempSync(join(tmpdir(), "lc-stories-"));
  const put = (p: string, c: string) => (
    mkdirSync(join(d, p, ".."), { recursive: true }),
    writeFileSync(join(d, p), c)
  );
  put(
    "tests/a.int.test.ts",
    `// ${REL}(US-101-AC2, scope=range_start)\ntest("x")\n// ${REL}(US-101-AC2, scope=range_end)\n`,
  );
  put("tests/console/b.spec.ts", `// ${REL}(US-101-AC1, REQ-F-001, scope=file)\ntest("y")`);
  put("apps/mobile/e2e/c.yaml", `# ${REL}(US-102-AC1, scope=file)\nname: "z"`);
  put("tests/d.int.test.ts", 'test("US-101/AC3 an id in a name is no link")');
  put("apps/api/src/x.ts", `// ${REL}(US-101-AC3, scope=file)`);
  put("tools/trace/fixture.test.ts", `// ${REL}(US-101-AC3, scope=file)`);
  assert.deepEqual(
    staticTags(d)
      .map((t) => `${t.file} ${t.story}/AC${t.ac}`)
      .sort(),
    ["apps/mobile/e2e/c.yaml US-102/AC1", "tests/a.int.test.ts US-101/AC2", "tests/console/b.spec.ts US-101/AC1"],
  );
});

test("committed registry: stories.json valid and hashed, baseline only lists now-ACs", () => {
  const root = join(import.meta.dirname, "../..");
  const rd = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));
  const stories = rd("requirements/stories.json") as StoriesFile;
  const decisions = rd("requirements/decisions.json") as DecisionsFile;
  assert.deepEqual(validateStoriesFile(stories, decisions), []);
  const now = Object.entries(stories.stories)
    .filter(([, s]) => !s.deprecated && s.round === "now")
    .map(([id]) => id)
    .sort();
  assert.deepEqual(validateUsability(rd("requirements/usability.json"), stories), []);
  const bl = rd("requirements/stories-baseline.json") as Baseline;
  const nowAcs = new Set(
    now.flatMap((id) => stories.stories[id]!.acs.filter((a) => a.level !== "device-lab").map((a) => `${id}/AC${a.n}`)),
  );
  for (const k of bl.acs) assert.ok(nowAcs.has(k), k);
  assert.deepEqual([...bl.now_stories].sort(), now);
});
