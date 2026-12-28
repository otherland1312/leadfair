// Design-system guards (XG-VA-1..3, XG-SM-2, XG-SM-4): rule unit tests + the repo against the ratchet baseline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lintCss, lintSource } from "./rules.ts";
import {
  baselineAt,
  baselineGrowth,
  changedFiles,
  countByFile,
  lintRepo,
  loadBaseline,
  overBaseline,
  excused,
} from "./run.ts";

const rules = (src: string, screen = false) => lintSource("x.tsx", src, { screen }).map((f) => f.rule);

test("XG-VA-1 token lint: raw colours and raw sizes fail, token references and 0 pass", () => {
  assert.deepEqual(rules(`<View style={{ backgroundColor: "#FF0000" }} />`), ["raw-color"]);
  assert.deepEqual(rules(`<View style={{ color: "rgba(0,0,0,.5)" }} />`), ["raw-color"]);
  assert.deepEqual(rules(`<View style={{ padding: 12, margin: 0 }} />`), ["raw-size"]);
  assert.deepEqual(rules(`<Text style={{ fontSize: 17 }} />`), ["raw-size"]);
  assert.deepEqual(rules(`<Icon name="x" size={20} color={c} />`), ["raw-size"]);
  assert.deepEqual(rules(`<View style={{ padding: t.space[3], gap: t.touch.gap, width: "100%" }} />`), []);
  assert.deepEqual(rules(`// ds-lint-allow raw-size: hairline from the platform\n<View style={{ height: 1 }} />`), []);
});

test("raw-icon / icon-align: glyphs only via <Icon>; an <Icon> beside a <Text> in a row declares alignTo", () => {
  assert.deepEqual(rules(`<Ionicons name="x" size={s.icon.md} color={c} />`), ["raw-icon"]);
  assert.deepEqual(
    lintSource("src/components/Icon.tsx", `<Ionicons name={p.name} />`, { screen: false, iconBase: true }),
    [],
  );
  // the Team search shape: icon and input/text siblings in one row
  const row = (icon: string) =>
    `<View style={{ flexDirection: "row", alignItems: "center" }}>\n  ${icon}\n  <Text style={x}>{label}</Text>\n</View>`;
  assert.deepEqual(rules(row(`<Icon name="search" size={s.icon.md} color={c} />`)), ["icon-align"]);
  assert.deepEqual(rules(row(`<Icon name="search" size={s.icon.md} color={c} alignTo="body" />`)), []);
  // same line, conditional sibling
  assert.deepEqual(rules(`{on ? <Icon name="checkmark" size={s.icon.md} color={c} /> : null}<Text>{l}</Text>`), [
    "icon-align",
  ]);
  // tuning: the other branch of a ternary is not a sibling; a column (icon above caption) is not a row
  assert.deepEqual(rules(`{me ? <Icon name="person" size={s.icon.md} color={c} /> : <Text style={x}>{i}</Text>}`), []);
  assert.deepEqual(
    rules(
      `<PressableBase style={{ flex: 1, alignItems: "center" }}>\n  <Icon name="trash" size={s.icon.md} color={c} />\n  <Text style={x}>{d}</Text>\n</PressableBase>`,
    ),
    [],
  );
});

test("XG-SM-2 / XG-SM-4: raw Pressable and spinners fail outside the base component / allow-list", () => {
  assert.deepEqual(rules(`<Pressable onPress={go}>`), ["raw-pressable"]);
  assert.deepEqual(rules(`<TouchableOpacity onPress={go}>`), ["raw-pressable"]);
  assert.deepEqual(
    lintSource("PressableBase.tsx", `<Pressable onPress={go}>`, { screen: false, pressableBase: true }),
    [],
  );
  assert.deepEqual(rules(`<ActivityIndicator />`), ["spinner"]);
  assert.deepEqual(rules(`{/* ds-lint-allow spinner: button busy state */}\n<ActivityIndicator />`), []);
});

test("hermes-intl: Intl APIs Hermes lacks fail in phone code; Collator/DateTimeFormat/NumberFormat pass", () => {
  const phone = (src: string) => lintSource("a.ts", src, { screen: false, phone: true }).map((f) => f.rule);
  assert.deepEqual(phone("new Intl.PluralRules(lang)"), ["hermes-intl"]);
  assert.deepEqual(phone("new Intl.RelativeTimeFormat(lang)"), ["hermes-intl"]);
  assert.deepEqual(phone("new Intl.NumberFormat(l); new Intl.DateTimeFormat(l); new Intl.Collator(l)"), []);
  assert.deepEqual(
    lintSource("a.ts", "new Intl.PluralRules(l)", { screen: false }).map((f) => f.rule),
    [],
    "console/web code may use it",
  );
});

test("string lint and primary-button audit", () => {
  assert.deepEqual(rules(`<Text style={s}>Complete lead</Text>`), ["literal-string"]);
  assert.deepEqual(rules(`<Text style={s}>{t("consent.complete")}</Text>`), []);
  assert.deepEqual(rules(`const x: Record<string, Promise<void>> = {};`), [], "generics are not JSX text");
  assert.deepEqual(rules(`<option value="de">Deutsch</option>`), [], "endonyms");
  assert.deepEqual(
    rules(`<Button label={a} onPress={f} />\n<Button label={b} variant="secondary" onPress={g} />`, true),
    [],
  );
  assert.deepEqual(rules(`<Button label={a} onPress={f} />\n<Button label={b} onPress={g} />`, true), [
    "primary-button",
  ]);
});

test("font budget counts px, not token names: md and type.phone.body are one size", () => {
  const px = (src: string) =>
    lintSource("s.tsx", src, {
      screen: true,
      fontPx: new Map(
        src.includes("lg")
          ? [
              [13, "xs"],
              [15, "sm"],
              [17, "md"],
              [20, "lg"],
              [24, "xl"],
            ]
          : [
              [13, "xs"],
              [15, "sm"],
              [17, "md"],
              [24, "xl"],
            ],
      ),
    }).map((f) => f.rule);
  assert.deepEqual(px(`font(t, "md") typeRole(t, "body")`), []);
  assert.deepEqual(px(`font(t, "lg")`), ["font-budget"]);
});

test("XG-VA-2 font-size budget: at most 4 distinct sizes per screen", () => {
  const four = `font(t, "xl") font(t, "md") font(t, "sm") font(t, "xs") font(t, "md", "bold")`;
  assert.deepEqual(rules(four, true), []);
  assert.deepEqual(rules(`${four} font(t, "2xl")`, true), ["font-budget"]);
  assert.deepEqual(rules(`${four} font(t, "2xl")`, false), [], "components are not screens");
});

test("XG-VA-1 stylesheet lint: colours and lengths only through var(--lc-*)", () => {
  assert.deepEqual(
    lintCss("a.css", ".a { color: #fff; padding: 12px; }").map((f) => f.rule),
    ["raw-color", "raw-size"],
  );
  assert.deepEqual(lintCss("a.css", ".a { color: var(--lc-color-text); padding: var(--lc-space-3); margin: 0; }"), []);
  assert.deepEqual(lintCss("a.css", "@media (max-width: 760px) {"), []);
});

test("ratchet: stale counts fail, changed files lose their allowance, growth is detected", () => {
  const f = (file: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ file, line: i + 1, rule: "raw-pressable" as const, message: "x" }));
  const base = { "a.tsx": { "raw-pressable": 3 } };
  assert.equal(overBaseline(f("a.tsx", 3), base).length, 0);
  assert.equal(overBaseline(f("a.tsx", 4), base).length, 1, "a new finding fails");
  assert.match(
    overBaseline(f("a.tsx", 1), base)[0]!.message,
    /stale baseline: 1 findings, baseline allows 3/,
    "fixed findings must be removed from the baseline",
  );
  assert.equal(
    overBaseline(f("a.tsx", 1), base, new Set(["a.tsx"])).length,
    1,
    "a file changed on the branch has no allowance",
  );
  assert.deepEqual(baselineGrowth({ "a.tsx": { "raw-pressable": 4 } }, base), ["a.tsx [raw-pressable] 3 -> 4"]);
  assert.deepEqual(baselineGrowth({ "a.tsx": { "raw-pressable": 2 } }, base), []);
  assert.deepEqual(baselineGrowth({ "b.tsx": { spinner: 1 } }, base), ["b.tsx [spinner] 0 -> 1"]);
});

test("a file touched only by a mechanical commit (.git-blame-ignore-revs) is not a changed file", () => {
  const set = (...f: string[]) => new Set(f);
  // the formatter touched a, b and c; b also changed before it, c after it (working tree included)
  assert.deepEqual([...excused(set("a.css", "b.tsx", "c.ts"), set("b.tsx"), set("c.ts"))], ["a.css"]);
});

const BASE = process.env.DS_LINT_BASE ?? "master";

test("repo: no design-system findings beyond lint-baseline.json; files changed since the base ref are clean", () => {
  const bad = overBaseline(lintRepo(), loadBaseline(), changedFiles(BASE));
  assert.deepEqual(
    bad.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.message}`),
    [],
  );
});

test("repo: lint-baseline.json never grows compared with the base ref", () => {
  assert.deepEqual(baselineGrowth(loadBaseline(), baselineAt(BASE)), []);
  assert.deepEqual(countByFile([]), {});
});
