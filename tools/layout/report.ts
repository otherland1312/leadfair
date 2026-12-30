// Layout check results -> JUnit for the story gate and a Markdown report.
// One case per screen x theme x language: `layout <screen> [<theme>/<lang>] layout invariants <story>`. The story
// in the name is for people. The story gate reads the case's file (the tour flow) and the StrictDoc marker of that
// flow: the stories of all toured screens, no criterion. So the layout never counts as coverage, but a failing case
// fails the gate for these stories while they are "now" (G3). Level: e2e-device.
import type { Violation } from "./invariants.ts";

export interface ScreenResult {
  screen: string;
  theme: string;
  lang: string;
  story?: string;
  violations: (Violation & { crop?: string })[];
  probe?: string;
  ms: number;
}

export interface FlowResult {
  theme: string;
  lang: string;
  ok: boolean;
  error?: string;
  missing: string[];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const caseName = (r: { screen: string; theme: string; lang: string; story?: string }) =>
  `layout ${r.screen} [${r.theme}/${r.lang}] layout invariants${r.story ? ` ${r.story}` : ""}`;

export const violationLine = (v: Violation & { crop?: string }) =>
  `${v.rule}: ${v.elements.join(" + ")}: ${v.message} (measured ${v.measured})${v.crop ? ` -> ${v.crop}` : ""}`;

export function junit(results: ScreenResult[], flows: FlowResult[], file: string): string {
  const cases: string[] = [];
  for (const r of results) {
    const t = (r.ms / 1000).toFixed(2);
    const head = `    <testcase classname="layout.${esc(r.theme)}.${esc(r.lang)}" name="${esc(caseName(r))}" file="${esc(file)}" time="${t}"`;
    if (!r.violations.length) cases.push(`${head}/>`);
    else
      cases.push(
        `${head}>\n      <failure message="${esc(`${r.violations.length} layout violation(s)`)}">${esc(r.violations.map(violationLine).join("\n"))}</failure>\n    </testcase>`,
      );
  }
  for (const f of flows) {
    const name = `layout tour [${f.theme}/${f.lang}] reaches every screen`;
    const head = `    <testcase classname="layout.${esc(f.theme)}.${esc(f.lang)}" name="${esc(name)}" file="${esc(file)}" time="0"`;
    if (f.ok && !f.missing.length) cases.push(`${head}/>`);
    else
      cases.push(
        `${head}>\n      <failure message="tour failed">${esc([f.error ?? "", f.missing.length ? `not checked: ${f.missing.join(", ")}` : ""].filter(Boolean).join("\n"))}</failure>\n    </testcase>`,
      );
  }
  const failures = cases.filter((c) => c.includes("<failure")).length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="layout-device" tests="${cases.length}" failures="${failures}">\n  <testsuite name="layout-device" tests="${cases.length}" failures="${failures}">\n${cases.join("\n")}\n  </testsuite>\n</testsuites>\n`;
}

export function markdown(results: ScreenResult[], flows: FlowResult[]): string {
  const L: string[] = ["# Layout check", ""];
  const total = results.reduce((n, r) => n + r.violations.length, 0);
  L.push(
    `${results.length} screen checks, ${total} violation(s); tours: ${flows.map((f) => `${f.theme}/${f.lang} ${f.ok && !f.missing.length ? "ok" : "FAILED"}`).join(", ")}`,
    "",
  );
  L.push(
    "| screen | theme | lang | rule | elements | measured | message | crop |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const r of results)
    for (const v of r.violations)
      L.push(
        `| ${r.screen} | ${r.theme} | ${r.lang} | ${v.rule} | ${v.elements.join(" + ")} | ${v.measured} | ${v.message.replace(/\|/g, "\\|")} | ${v.crop ?? ""} |`,
      );
  for (const f of flows)
    if (!f.ok || f.missing.length)
      L.push(
        "",
        `Tour ${f.theme}/${f.lang} failed: ${f.error ?? ""} ${f.missing.length ? `(not checked: ${f.missing.join(", ")})` : ""}`,
      );
  return L.join("\n") + "\n";
}
