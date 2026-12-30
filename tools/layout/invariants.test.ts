// Layout invariant checker on synthetic probes (density 2.625 = the Pixel 7 emulator): each rule fires on the bug it is
// for and stays quiet on the layouts that looked like it during the first device run (tuning cases).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkAll,
  centring,
  opticalCentreY,
  overlaps,
  rowAlign,
  shownNodes,
  textCut,
  touchTargets,
  type Probe,
  type ProbeNode,
  type TextInfo,
} from "./invariants.ts";
import { junit } from "./report.ts";
import { crop, decodePng, encodePng } from "./png.ts";
import { junitCases } from "../trace/stories-gate.ts";

const D = 2.625;
let next = 0;
function node(p: number, b: [number, number, number, number], extra: Partial<ProbeNode> = {}): ProbeNode {
  return { i: next++, p, d: 0, win: 0, cls: "View", b, vis: b, ...extra };
}
function text(s: string, baseline: number, extra: Partial<TextInfo> = {}): TextInfo {
  return {
    text: s,
    boxH: 58,
    boxW: 600,
    lines: 1,
    ellipsized: 0,
    layoutH: 58,
    lineW: 300,
    lineX: [0, 300],
    baseline,
    xh: 24,
    caph: 32,
    ink: [-34, 10],
    ...extra,
  };
}
const ICON = "";
function probe(nodes: ProbeNode[]): Probe {
  return { density: D, screen: [1080, 2400], nodes };
}
function reset() {
  next = 0;
}

test("row-align: the Team search case (placeholder 2.3 dp below the magnifier) fails, the fixed one passes", () => {
  reset();
  const root = node(-1, [0, 0, 1080, 2400]);
  const row = node(0, [42, 313, 1038, 460], { bg: true });
  // magnifier: ink -42..2 around baseline 47 in a 55 px box at y 359 -> centre 386
  const icon = node(1, [78, 359, 131, 414], { cls: "Text", tv: text(ICON, 47, { ink: [-42, 2], xh: 28, caph: 38 }) });
  // placeholder (hint) baseline 74 in the EditText at y 330, x-height 24 -> centre 392 (2.3 dp low)
  const input = node(1, [152, 330, 1032, 443], {
    cls: "EditText",
    id: "team-search",
    edit: true,
    click: true,
    tv: text("", 74, { hint: "Search name or company" }),
  });
  const bad = rowAlign(probe([root, row, icon, input]));
  assert.equal(bad.length, 1);
  assert.equal(bad[0]!.rule, "row-align");
  assert.equal(bad[0]!.measured, 2.3);
  assert.deepEqual(bad[0]!.elements, ["Text#2", "team-search"]);
  // fixed: centre 387 (0.4 dp)
  input.tv = text("", 69, { hint: "Search name or company" });
  assert.deepEqual(rowAlign(probe([root, row, icon, input])), []);
});

test("optical centre: x-height middle for lower-case text, cap middle for caps, ink middle for icon glyphs", () => {
  reset();
  assert.equal(opticalCentreY(node(-1, [0, 100, 10, 160], { tv: text("note", 45) })), 100 + 45 - 12);
  assert.equal(opticalCentreY(node(-1, [0, 100, 10, 160], { tv: text("OK 4", 45) })), 100 + 45 - 16);
  assert.equal(opticalCentreY(node(-1, [0, 100, 10, 160], { tv: text(ICON, 47, { ink: [-42, 2] }) })), 100 + 47 - 20);
});

test("row-align tuning: badges, stacked title + sub line, text above in another row and scroll-cut rows are not rows", () => {
  reset();
  const root = node(-1, [0, 0, 1080, 2400]);
  const tab = node(0, [0, 2190, 467, 2337], { click: true });
  const icon = node(1, [207, 2211, 260, 2266], { tv: text(ICON, 47, { ink: [-42, 2] }) });
  const badge = node(1, [249, 2190, 301, 2235], { bg: true });
  const count = node(1, [264, 2190, 285, 2235], { tv: text("4", 34, { lineX: [0, 20] }) });
  // theme row: checkmark centred on a title + sub line block
  const row = node(0, [42, 600, 1038, 760], { click: true });
  const title = node(5, [200, 612, 900, 670], { tv: text("System", 45) });
  const sub = node(5, [200, 680, 900, 733], { tv: text("Follows the phone", 40, { xh: 22 }) });
  const check = node(5, [960, 635, 1034, 712], { tv: text(ICON, 66, { ink: [-58, 2] }) });
  // team row meta: time above, note icon + count beside each other below
  const meta = node(0, [800, 900, 960, 1012]);
  const time = node(9, [804, 909, 954, 954], { tv: text("11:37 AM", 34, { xh: 19 }) });
  const noteIcon = node(9, [809, 971, 846, 1010], { tv: text(ICON, 33, { ink: [-30, 3] }) });
  const notes = node(9, [856, 965, 954, 1010], { tv: text("1 note", 34, { xh: 19 }) });
  // a row cut by the scroll viewport: its sub line is hidden, so no verdict
  const cutRow = node(0, [42, 2100, 1038, 2260], { click: true, scroll: true });
  const cutTitle = node(13, [200, 2112, 900, 2170], { scroll: true, tv: text("Light", 45) });
  const cutCheck = node(13, [960, 2135, 1034, 2212], {
    scroll: true,
    vis: [960, 2135, 1034, 2187],
    tv: text(ICON, 66, { ink: [-58, 2] }),
  });
  assert.deepEqual(
    rowAlign(
      probe([
        root,
        tab,
        icon,
        badge,
        count,
        row,
        title,
        sub,
        check,
        meta,
        time,
        noteIcon,
        notes,
        cutRow,
        cutTitle,
        cutCheck,
      ]),
    ),
    [],
  );
});

test("centre: center-screen and center (content rows) intents", () => {
  reset();
  const root = node(-1, [0, 0, 1080, 2400]);
  const shutter = node(0, [431, 1800, 649, 2018], { nid: "lc-layout:center-screen,lc-layout:center", click: true });
  const glyph = node(1, [503, 1872, 577, 1949], { tv: text(ICON, 66, { lineX: [0, 74] }) });
  assert.deepEqual(centring(probe([root, shutter, glyph])), []);
  // the dock bug: the shutter 58 px left of the centre line
  shutter.b = [373, 1800, 591, 2018];
  shutter.vis = shutter.b;
  glyph.b = [445, 1872, 519, 1949];
  glyph.vis = glyph.b;
  const v = centring(probe([root, shutter, glyph]));
  assert.equal(v.length, 1);
  assert.equal(v[0]!.measured, -22.1);
  // a button whose icon + label row is pushed right
  reset();
  const r2 = node(-1, [0, 0, 1080, 2400]);
  const btn = node(0, [42, 500, 1038, 647], { nid: "lc-layout:center", click: true });
  const bi = node(1, [400, 546, 453, 601], { tv: text(ICON, 47, { lineX: [0, 53] }) });
  const bl = node(1, [474, 545, 680, 603], { tv: text("Save", 45, { lineX: [0, 206] }) });
  assert.deepEqual(centring(probe([r2, btn, bi, bl])), []);
  bl.tv!.lineX = [30, 236]; // text drawn 30 px into its box
  assert.equal(centring(probe([r2, btn, bi, bl])).length, 1);
});

test("text-cut: ellipsis, a clipped last line, horizontal overflow, an ancestor's clip; trunc intent allows ellipsis", () => {
  reset();
  const root = node(-1, [0, 0, 1080, 2400]);
  const el = node(0, [42, 100, 500, 158], { tv: text("Kessler Antriebe 14 GmbH und Söhne", 45, { ellipsized: 9 }) });
  const clip = node(0, [42, 200, 300, 258], {
    tv: text("Speichern und weiter", 45, { lines: 2, layoutH: 116, boxH: 58, boxW: 258, lineW: 250, lineX: [0, 250] }),
  });
  const wide = node(0, [42, 300, 300, 358], { tv: text("Fira label", 45, { lineW: 290, boxW: 258 }) });
  const box = node(0, [42, 400, 300, 440]);
  const cut = node(4, [42, 400, 300, 458], { vis: [42, 400, 300, 440], tv: text("Cut by parent", 45) });
  const ok = node(0, [42, 500, 500, 558], {
    nid: "lc-layout:trunc",
    tv: text("Long user name", 45, { ellipsized: 3 }),
  });
  const scrolled = node(0, [42, 2300, 500, 2460], {
    scroll: true,
    vis: [42, 2300, 500, 2400],
    tv: text("Row under the fold", 45),
  });
  // tuning: a wrapped line's trailing space counts in getLineWidth, not in what is drawn (editorial DE consent text)
  const para = node(0, [91, 900, 996, 1059], {
    tv: text("Ja, ich möchte … Diese Einwilligung", 40, {
      lines: 3,
      boxW: 905,
      lineW: 913.4,
      lineX: [0, 903],
      layoutH: 159,
      boxH: 159,
    }),
  });
  const v = textCut(probe([root, el, clip, wide, box, cut, ok, scrolled, para]));
  assert.deepEqual(
    v.map((x) => x.elements[0]),
    ["View#1", "View#2", "View#3", "View#5"],
  );
});

test("touch: < 48 dp fails, hit slop counts; overlap: partial fails, layered (swipe action behind its row) passes", () => {
  reset();
  const root = node(-1, [0, 0, 1080, 2400]);
  const small = node(0, [10, 10, 120, 123], { click: true }); // 43 dp tall
  const slop = node(0, [200, 10, 400, 110], { click: true, slop: [0, 10, 0, 10] }); // 38 dp + 2 * 3.8 dp
  assert.equal(touchTargets(probe([root, small, slop])).length, 2);
  slop.slop = [0, 14, 0, 14];
  assert.equal(touchTargets(probe([root, small, slop])).length, 1);
  reset();
  const r = node(-1, [0, 0, 1080, 2400]);
  const a = node(0, [0, 100, 540, 247], { click: true });
  const b = node(0, [520, 100, 1080, 247], { click: true }); // 20 px shared strip
  assert.equal(overlaps(probe([r, a, b])).length, 1);
  b.b = [540, 100, 1080, 247];
  b.vis = b.b;
  assert.equal(overlaps(probe([r, a, b])).length, 0);
});

test("shown: an open modal hides the screen under it; an opaque view drawn later hides what it covers", () => {
  reset();
  const root = node(-1, [0, 0, 1080, 2400]);
  const under = node(0, [0, 100, 1080, 247], { click: true });
  const action = node(1, [849, 100, 1080, 247], { click: true }); // swipe action, inside `under`'s parent chain? no: sibling below
  const row = node(0, [0, 100, 1080, 247], { opaque: true, bg: true });
  const rowBtn = node(3, [0, 100, 954, 247], { click: true });
  const s = shownNodes(probe([root, under, action, row, rowBtn])).map((n) => n.i);
  assert.ok(!s.includes(1) && !s.includes(2), `covered: ${s}`);
  const sheet = node(0, [0, 1600, 1080, 2400], { win: 1, click: true, tv: text("Delete", 45) });
  assert.deepEqual(
    shownNodes(probe([root, under, action, row, rowBtn, sheet])).map((n) => n.i),
    [5],
  );
});

// the fixture results carry story ids as data, like the layout run
// @relation(skip, scope=range_start)
test("JUnit: one case per screen x theme x language, bare story tag, e2e-device level for the gate", () => {
  reset();
  const xml = junit(
    [
      { screen: "team", theme: "editorial", lang: "de", story: "US-216", violations: [], ms: 1200 },
      {
        screen: "camera",
        theme: "light",
        lang: "en",
        story: "US-214",
        violations: [
          { rule: "centre", elements: ["scan-button"], measured: -22.1, limit: 1.5, message: "off centre", boxes: [] },
        ],
        ms: 900,
      },
    ],
    [{ theme: "light", lang: "en", ok: true, missing: [] }],
    "apps/mobile/e2e/layout/tour.yaml",
  );
  const cases = junitCases(xml);
  assert.equal(cases.length, 3);
  assert.equal(cases[0]!.name, "layout-device > layout team [editorial/de] layout invariants US-216");
  assert.equal(cases[0]!.level, "e2e-device");
  assert.equal(cases[1]!.status, "fail");
  assert.equal(cases[2]!.status, "pass");
});
// @relation(skip, scope=range_end)

test("checkAll on a clean probe is empty; png crop round-trips", () => {
  reset();
  assert.deepEqual(checkAll(probe([node(-1, [0, 0, 1080, 2400])])), []);
  const img = { width: 4, height: 3, data: new Uint8Array(48).map((_, k) => (k * 7) & 255) };
  const back = decodePng(encodePng(img));
  assert.deepEqual([...back.data], [...img.data]);
  const c = crop(back, [1, 1, 3, 3]);
  assert.equal(c.width, 2);
  assert.deepEqual([...c.data.slice(0, 4)], [...img.data.slice(20, 24)]);
});
