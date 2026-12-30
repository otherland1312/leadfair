// @relation(US-202-AC3, scope=file)
// unit: the native card detector (pure Java core of apps/mobile/modules/card-capture)
// on the card fixture set: every card's crop has IoU >= 0.9 with its labelled corners, and no
// "card" is found in the card-free scenes. Plus the capture state machine (hold, blur, re-arm, no
// edges, overlay hysteresis and smoothing) and the capture replay harness with its metric thresholds. Compiled and run on the host JDK (no Gradle, no Android): the same code ships in the app.
// Needs a JDK 17+ (JAVA_HOME, PATH, or ~/opt/jdk-17*); CI installs one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const MOD = join(import.meta.dirname, "../../../apps/mobile/modules/card-capture");
const CORE = join(MOD, "android/src/main/java/app/leadfair/cardcapture/core");
const CHECKS = join(MOD, "android/src/test/java/app/leadfair/cardcapture/core");

function jdkBin(tool: "java" | "javac"): string {
  const homes = [
    process.env.JAVA_HOME,
    ...(() => {
      const opt = join(homedir(), "opt");
      return existsSync(opt)
        ? readdirSync(opt)
            .filter((d) => /^jdk-?(1[7-9]|2\d)/.test(d))
            .map((d) => join(opt, d))
        : [];
    })(),
  ].filter((h): h is string => !!h);
  for (const h of homes) if (existsSync(join(h, "bin", tool))) return join(h, "bin", tool);
  return tool; // PATH
}

const out = mkdtempSync(join(tmpdir(), "lc-crop-"));
const outDir = () => out;
let compiled = false;
function compile() {
  if (compiled) return;
  const files = [
    ...readdirSync(CORE).map((f) => join(CORE, f)),
    ...readdirSync(CHECKS).map((f) => join(CHECKS, f)),
  ].filter((f) => f.endsWith(".java"));
  execFileSync(jdkBin("javac"), ["-d", out, ...files], { stdio: "pipe" });
  compiled = true;
}

test.after(() => rmSync(out, { recursive: true, force: true }));

// @relation(US-202-AC3, scope=range_start)
test("crop IoU >= 0.9 on every labelled fixture card (cluttered backgrounds, thumb, perspective), no false card in empty scenes", () => {
  compile();
  let stdout;
  try {
    stdout = execFileSync(
      jdkBin("java"),
      ["-cp", out, "app.leadfair.cardcapture.core.QuadFixtureCheck", join(MOD, "fixtures")],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (e) {
    stdout = String((e as { stdout?: string }).stdout ?? e);
  }
  const summary = JSON.parse(stdout.trim().split("\n").pop()!) as {
    cards: number;
    below: number;
    minIou: number;
    meanIou: number;
    emptyFalse: number;
    empties: number;
  };
  assert.ok(summary.cards >= 20, `fixture cards: ${summary.cards}`);
  assert.equal(summary.below, 0, stdout);
  assert.ok(summary.minIou >= 0.9, `min IoU ${summary.minIou}`);
  assert.equal(summary.emptyFalse, 0, "no card found in card-free scenes");
});
// @relation(US-202-AC3, scope=range_end)

// @relation(US-202-AC3, scope=range_start)
test("HELD-OUT set (never tuned on): auto-capture recall >= 90 % over dim, glossy, far, rot90, rot180, two cards, in hand; <= 10 % false captures on phones, tablets, notepads, badge holders", () => {
  compile();
  const out = execFileSync(
    jdkBin("java"),
    ["-cp", outDir(), "app.leadfair.cardcapture.core.QuadHeldoutCheck", join(MOD, "fixtures/heldout")],
    { encoding: "utf8" },
  );
  const r = JSON.parse(out.trim().split("\n").pop()!) as Record<
    string,
    { n: number; fireHit: number; fireWrong: number; stillHit: number }
  >;
  let n = 0,
    hit = 0,
    freeN = 0,
    falseCap = 0;
  for (const [cat, v] of Object.entries(r)) {
    if (cat.startsWith("free-")) {
      freeN += v.n;
      falseCap += v.fireWrong;
    } else {
      n += v.n;
      hit += v.fireHit;
      assert.equal(v.fireWrong, 0, `${cat}: a wrong quad was captured`);
    }
  }
  console.log(out);
  assert.ok(hit / n >= 0.9, `auto-capture recall ${hit}/${n}`);
  assert.ok(falseCap / freeN <= 0.1, `false captures ${falseCap}/${freeN}`);
});
// @relation(US-202-AC3, scope=range_end)

// @relation(US-202, scope=range_start)
test("capture state machine: one capture per card after a still, sharp 400 ms hold; no capture while moving, drifting or blurred; one capture across a 330 ms dropout; 20 cards in a row; no-edges after 3 s; flicker fix (One-Euro, show-after-2 / keep-400 ms hysteresis, IoU track continuity, corner order, fade, gate before lock, unlock hysteresis)", () => {
  compile();
  const r = execFileSync(
    jdkBin("java"),
    ["-cp", out, "app.leadfair.cardcapture.core.CaptureTrackerCheck", join(MOD, "fixtures")],
    { encoding: "utf8" },
  );
  assert.doesNotMatch(r, /FAIL/, r);
});
// @relation(US-202, scope=range_end)

// A device test on a Pixel 9a showed the card border flickering for some time before it caught the card. The
// replay harness runs the live detector + overlay/auto-capture state machine over synthetic hand-held sequences
// built from the tuning fixtures (never the held-out set) at 15 analysed frames/s, for the earlier overlay logic
// ("before") and CaptureTracker ("after") on identical detections.
test("capture replay: flicker <= 0.5/s before lock, lock p90 <= 600 ms for a still card at desk light, jitter <= 3 px, no false lock on empty scenes, crop IoU not worse", () => {
  compile();
  const stdout = execFileSync(
    jdkBin("java"),
    ["-cp", out, "app.leadfair.cardcapture.core.ReplayHarness", "synth", join(MOD, "fixtures"), "--fps", "15"],
    { encoding: "utf8", maxBuffer: 16 << 20 },
  );
  console.log(
    stdout
      .split("\n")
      .filter((l) => !l.startsWith("{"))
      .join("\n"),
  );
  type M = {
    n: number;
    locked: number;
    lockMedianMs: number;
    lockP90Ms: number;
    flickerPerS: number;
    colourFlips: number;
    jitterPx: number | null;
    falseLocks: number;
  };
  const j = JSON.parse(stdout.trim().split("\n").pop()!) as Record<string, { before: M; after: M }> & {
    iouBoth: { n: number; before: number; after: number };
  };
  const desk = j["DESK-still"]!.after,
    cards = j["ALL-cards"]!,
    empty = j["ALL-empty"]!.after;
  assert.ok(cards.after.flickerPerS <= 0.5, `flicker ${cards.after.flickerPerS}/s`);
  assert.equal(desk.locked, desk.n, "every still desk-light card locks");
  assert.ok(desk.lockP90Ms >= 0 && desk.lockP90Ms <= 600, `lock p90 ${desk.lockP90Ms} ms`);
  assert.ok(j.still!.after.jitterPx !== null && j.still!.after.jitterPx <= 3, `jitter ${j.still!.after.jitterPx} px`);
  assert.equal(empty.falseLocks, 0, "no lock or capture on card-free scenes");
  assert.ok(cards.after.locked >= cards.before.locked, `locked ${cards.after.locked} < ${cards.before.locked}`);
  assert.ok(cards.after.colourFlips < cards.before.colourFlips, "fewer colour flips than before");
  assert.ok(
    j.iouBoth.n >= 20 && j.iouBoth.after >= j.iouBoth.before - 0.002,
    `crop IoU ${j.iouBoth.after} vs ${j.iouBoth.before}`,
  );
});
