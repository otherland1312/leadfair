// @relation(US-352, scope=file)
// unit: figures (hand calculation of the fixture event without a database, "—" on zero, score bands,
// per-person only when on), cost normalisation, the PDF writer (WinAnsi, metrics, xref offsets) and the one-page layout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_RATING_CONFIG } from "@leadfair/design-tokens/vocab";
import { FIXTURE, HAND } from "../../../../tests/reports/fixture.ts";
import { PII_PLAN } from "../privacy/pii.ts";
import { REPORT_PII_PLAN } from "./privacy.ts";
import { normalizeCost } from "./cost.ts";
import { computeFigures, costDelta, percent, perUnit, type ReportRow } from "./figures.ts";
import { buildPdf, fit, measure, PdfPage, pdfTextRuns, winAnsi, wrap } from "./pdf.ts";
import { eventClosed, fmt, renderReportPdf, reportFileName, type ReportMeta } from "./render.ts";
import { downscale } from "./routes.ts";

const rowsOf = (fx = FIXTURE): ReportRow[] =>
  fx
    .filter((x) => !x.status)
    .map((x) => ({
      name: `${x.first} ${x.last}`,
      company: x.company,
      contactType: x.type,
      rating: x.rating,
      score: x.score ?? null,
      hasEmail: x.email,
      doiConfirmed: x.doi,
      intention: x.intention,
      promisesOpen: x.open,
      promisesDone: x.done,
      inCrm: x.crm === "synced",
      capturer: {
        key: x.first < "H" ? "user:lisa" : "user:ben",
        kind: "member" as const,
        name: x.first < "H" ? "Lisa" : "Ben",
      },
    }));

// @relation(US-352-AC3, scope=range_start)
test("computeFigures equals the hand calculation of the fixture event", () => {
  const f = computeFigures({
    rows: rowsOf(),
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: true,
    perPerson: false,
    costCents: HAND.totalCents,
  });
  assert.equal(f.conversations, HAND.conversations);
  assert.deepEqual(Object.fromEntries(f.byType.map((x) => [x.key, x.count])), HAND.byType);
  assert.equal(f.leads, HAND.leads);
  assert.deepEqual(Object.fromEntries(f.split.rows.map((x) => [x.key, x.count])), HAND.split);
  assert.deepEqual(f.cost, {
    totalCents: HAND.totalCents,
    perLeadCents: HAND.perLeadCents,
    perTopLeadCents: HAND.perTopLeadCents,
  });
  for (const k of ["email", "doi", "intention", "promise", "crm"] as const)
    assert.deepEqual([f.quality[k]!.n, percent(f.quality[k]!)], HAND.quality[k]);
  assert.deepEqual(f.promises, HAND.promises);
  assert.deepEqual(
    f.top.map((x) => x.company),
    HAND.topCompanies,
  );
  assert.equal(f.perPerson, null, "team totals only");
});
// @relation(US-352-AC3, scope=range_end)

// @relation(US-352-AC3, scope=range_start)
test("'—' instead of a division error: perUnit and percent on zero", () => {
  assert.equal(perUnit(100_000, 0), null);
  assert.equal(perUnit(null, 5), null);
  assert.equal(perUnit(100, 3), 33);
  assert.equal(perUnit(200, 3), 67, "half up");
  assert.equal(percent({ n: 0, of: 0 }), null);
  const f = computeFigures({
    rows: [],
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: false,
    perPerson: false,
    costCents: 1000,
  });
  assert.deepEqual(f.cost, { totalCents: 1000, perLeadCents: null, perTopLeadCents: null });
  assert.equal(fmt.eurExact(null, "de"), "—");
  assert.equal(fmt.pct(null, "en"), "—");
});
// @relation(US-352-AC3, scope=range_end)

// @relation(US-352-AC4, scope=range_start)
test("rating off: score bands with the top band 70-100; per-person rows alphabetical only when on", () => {
  const rows = rowsOf().map((r, i) => ({ ...r, score: [85, 70, 69, 40, 39, 0, null][i % 7]! }));
  const f = computeFigures({
    rows,
    rating: { ...DEFAULT_RATING_CONFIG, enabled: false },
    crmConnected: false,
    perPerson: true,
    costCents: null,
  });
  assert.equal(f.split.basis, "score");
  const leads = rows.filter((r) => ["customer", "prospect", null].includes(r.contactType));
  const band = (lo: number, hi: number) =>
    leads.filter((r) => r.score !== null && r.score >= lo && r.score <= hi).length;
  assert.deepEqual(Object.fromEntries(f.split.rows.map((x) => [x.key, x.count])), {
    score_high: band(70, 100),
    score_mid: band(40, 69),
    score_low: band(0, 39),
    none: leads.filter((r) => r.score === null).length,
  });
  assert.equal(f.topLevel.count, band(70, 100));
  assert.equal(f.quality.crm, null);
  assert.deepEqual(
    f.perPerson!.map((x) => x.name),
    ["Ben", "Lisa"],
  );
  assert.equal(
    f.perPerson!.reduce((s, x) => s + x.conversations, 0),
    f.conversations,
  );
});
// @relation(US-352-AC4, scope=range_end)

// @relation(US-352-AC2, scope=range_start)
test("cost: lines win and sum, a different total is refused, nothing = remove, cents without float drift", () => {
  assert.deepEqual(normalizeCost({ total: 0.1 + 0.2 }), { ok: true, cost: { totalCents: 30, lines: null } });
  const l = normalizeCost({ lines: { standSpace: 8000, travel: 2750.5, other: 949.5 } });
  assert.ok(l.ok);
  assert.equal(l.ok && l.cost!.totalCents, 1_170_000);
  assert.deepEqual(normalizeCost({ total: 1, lines: { staff: 2 } }), { ok: false, error: "cost_total_mismatch" });
  assert.deepEqual(normalizeCost({}), { ok: true, cost: null });
  assert.deepEqual(normalizeCost({ lines: { staff: null } }), { ok: true, cost: null });
});
// @relation(US-352-AC2, scope=range_end)

// @relation(US-352, scope=range_start)
test("PDF writer: WinAnsi text (umlauts, €, dashes), metrics, truncation, wrapping, valid xref offsets", () => {
  assert.deepEqual(
    [...winAnsi("Jäger € – „x“ ß ")],
    [0x4a, 0xe4, 0x67, 0x65, 0x72, 0x20, 0x80, 0x20, 0x96, 0x20, 0x84, 0x78, 0x93, 0x20, 0xdf, 0xa0],
  );
  assert.equal(winAnsi("日本").toString("latin1"), "??");
  assert.equal(measure("ab", 10), (556 + 556) / 100);
  assert.ok(measure("bold", 10, true) > measure("bold", 10));
  const cut = fit("Sehr lange Firmenbezeichnung GmbH & Co. KG", 9, 80);
  assert.ok(cut.endsWith("…") && measure(cut, 9) <= 80);
  for (const line of wrap(
    "Messekosten nicht erfasst. Kosten pro Lead erscheinen, sobald die Kosten eingetragen sind.",
    9,
    120,
  ))
    assert.ok(measure(line, 9) <= 120, line);
  const p = new PdfPage();
  p.text(10, 20, "Grüße – 1.234,56 €");
  const pdf = buildPdf({ pages: [p], title: "Test", lang: "de-DE", createdAt: new Date("2026-12-01T10:00:00Z") });
  const s = pdf.toString("latin1");
  assert.deepEqual(pdfTextRuns(pdf), ["Grüße – 1.234,56 €"]);
  const xref = Number(/startxref\n(\d+)/.exec(s)![1]);
  assert.equal(s.slice(xref, xref + 4), "xref");
  const offsets = s
    .slice(xref)
    .split("\n")
    .slice(3)
    .filter((l) => / n $/.test(l))
    .map((l) => Number(l.slice(0, 10)));
  offsets.forEach((o, i) => assert.equal(s.slice(o, o + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`, `object ${i + 1}`));
});
// @relation(US-352, scope=range_end)

// @relation(US-352-AC1, scope=range_start)
test("layout: one A4 page even with 60 top conversations and per-person rows; everything inside the page", () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    ...rowsOf()[0]!,
    name: `Person ${i}`,
    company: `Firma ${String(i).padStart(2, "0")}`,
  }));
  const f = computeFigures({
    rows: [...rowsOf(), ...many],
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: true,
    perPerson: true,
    costCents: HAND.totalCents,
  });
  const meta: ReportMeta = {
    eventName: "Hannover Messe 2027",
    startsOn: "2027-04-12",
    endsOn: "2027-04-16",
    closed: true,
    timeZone: "Europe/Berlin",
    generatedAt: "2027-04-20T08:00:00Z",
    company: "Muster AG",
    logo: null,
  };
  const pdf = renderReportPdf(
    f,
    { currency: "EUR", totalCents: HAND.totalCents, lines: null, version: 1, updatedAt: "2027-04-19T08:00:00Z" },
    true,
    meta,
    "de",
  );
  const s = pdf.toString("latin1");
  assert.equal((s.match(/\/Type \/Page /g) ?? []).length, 1);
  const runs = pdfTextRuns(pdf);
  assert.ok(
    runs.some((r) => /^\+ \d+ weitere in leadfair \(Leads\)$/.test(r)),
    "the overflow is counted, not cut silently",
  );
  assert.ok(runs.some((r) => r.startsWith("Je Person")));
  assert.ok(runs.includes("Muster AG"), "no logo: the workspace name");
  assert.ok(runs.includes("via leadfair"));
  for (const m of s.matchAll(/ ([\d.]+) ([\d.-]+) Td /g)) {
    const [x, y] = [Number(m[1]), Number(m[2])];
    assert.ok(x >= 40 && x <= 560 && y >= 20 && y <= 842, `text at ${x},${y}`);
  }
});
// @relation(US-352-AC1, scope=range_end)

// ---------------- limits, edge cases and layout ----------------
const META: ReportMeta = {
  eventName: "SPS 2026 Nürnberg",
  startsOn: "2026-11-10",
  endsOn: "2026-11-12",
  closed: true,
  timeZone: "Europe/Berlin",
  generatedAt: "2026-11-20T08:00:00Z",
  company: "Muster AG",
  logo: null,
};
const COST = (totalCents: number) => ({
  currency: "EUR" as const,
  totalCents,
  lines: null,
  version: 1,
  updatedAt: "2026-11-19T08:00:00Z",
});
const member = (key: string, name: string | null) => ({ key, kind: "member" as const, name });

// @relation(US-352, scope=range_start)
test("fit() and wrap() are linear: a 100,000-character name is cut in well under 50 ms", () => {
  const long = "A".repeat(100_000);
  let t0 = performance.now();
  const cut = fit(long, 9, 240);
  assert.ok(performance.now() - t0 < 50, `fit took ${performance.now() - t0} ms`);
  assert.ok(cut.endsWith("…") && measure(cut, 9) <= 240);
  t0 = performance.now();
  const lines = wrap(`${long} ${"Wort ".repeat(50_000)}`, 9, 240);
  assert.ok(performance.now() - t0 < 200, `wrap took ${performance.now() - t0} ms`);
  for (const l of lines.slice(0, 5)) assert.ok(measure(l, 9) <= 240);
  // the whole report with such a name renders fast too
  const rows = rowsOf().map((r) => ({ ...r, name: "N".repeat(50_000), company: "C".repeat(50_000) }));
  t0 = performance.now();
  renderReportPdf(
    computeFigures({ rows, rating: DEFAULT_RATING_CONFIG, crmConnected: true, perPerson: false, costCents: null }),
    null,
    true,
    META,
    "de",
  );
  assert.ok(performance.now() - t0 < 300, `render took ${performance.now() - t0} ms`);
});
// @relation(US-352, scope=range_end)

// @relation(US-352-AC2, scope=range_start)
test("cost: a sum above the maximum is refused (not a 500), zero is refused as a cost", () => {
  assert.deepEqual(normalizeCost({ lines: { standSpace: 6e7, other: 6e7 } }), { ok: false, error: "cost_too_large" });
  assert.deepEqual(normalizeCost({ total: 0 }), { ok: false, error: "cost_zero" });
  assert.deepEqual(normalizeCost({ lines: { standSpace: 0, staff: 0 } }), { ok: false, error: "cost_zero" });
  assert.ok(normalizeCost({ lines: { standSpace: 0, staff: 10 } }).ok, "a zero line next to others is fine");
});
// @relation(US-352-AC2, scope=range_end)

// @relation(US-352-AC4, scope=range_start)
test("per-person rows: grouped by member id (same display name = two rows, told apart), typed device / former-member labels, translated", () => {
  const base = rowsOf();
  const rows = base.map((r, i) => ({
    ...r,
    capturer:
      i < 3
        ? member("user:1", "Anna M.")
        : i < 6
          ? member("user:2", "Anna M.")
          : i < 9
            ? { key: "apikey:9", kind: "device" as const, name: "iPad 1" }
            : member("user:gone", null),
  }));
  const f = computeFigures({
    rows,
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: true,
    perPerson: true,
    costCents: null,
  });
  assert.equal(f.perPerson!.length, 4);
  const anna = f.perPerson!.filter((x) => x.kind === "member" && x.name?.startsWith("Anna M."));
  assert.equal(anna.length, 2, "two people, two rows");
  assert.notEqual(anna[0]!.name, anna[1]!.name, "duplicate names are told apart");
  assert.deepEqual(
    anna.map((x) => x.conversations),
    [3, 3],
  );
  const de = pdfTextRuns(renderReportPdf(f, null, true, META, "de"));
  assert.ok(de.includes("Gerät: iPad 1"), de.join("|"));
  assert.ok(de.includes("Ehemaliges Mitglied"), de.join("|"));
  const en = pdfTextRuns(renderReportPdf(f, null, true, META, "en"));
  assert.ok(en.includes("Device: iPad 1") && en.includes("Former member"));
});
// @relation(US-352-AC4, scope=range_end)

// @relation(US-352-AC5, scope=range_start)
test("PDF per-person rows: more than fit are summed in a '+ N more' row (the rows add up to the team totals)", () => {
  const rows = rowsOf().map((r, i) => ({
    ...r,
    capturer: member(`user:${i}`, `Person ${String.fromCharCode(65 + i)}`),
  }));
  const f = computeFigures({
    rows,
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: true,
    perPerson: true,
    costCents: null,
  });
  assert.equal(f.perPerson!.length, 14);
  const runs = pdfTextRuns(renderReportPdf(f, null, true, META, "de"));
  const more = runs.findIndex(
    (r) => /^\+ \d+ weitere$/.test(r) && runs.indexOf(r) > runs.indexOf("Je Person (im Arbeitsbereich freigegeben)"),
  );
  assert.ok(more > 0, runs.join("|"));
  const hidden = Number(/\d+/.exec(runs[more]!)![0]);
  const shownPeople = runs.filter((r) => /^Person [A-Z]$/.test(r)).length;
  assert.equal(shownPeople + hidden, 14);
  assert.equal(Number(runs[more + 1]), hidden, "one conversation each: the summed count of the hidden rows");
});
// @relation(US-352-AC5, scope=range_end)

// @relation(US-352-AC5, scope=range_start)
test("Latin Extended-A names print as written (embedded font subset); WinAnsi text keeps the standard font", () => {
  const rows = rowsOf().map((r, i) =>
    i === 0 ? { ...r, name: "Łukasz Dvořák", company: "Şahin Öğüt Sp. z o.o." } : r,
  );
  const pdf = renderReportPdf(
    computeFigures({ rows, rating: DEFAULT_RATING_CONFIG, crmConnected: true, perPerson: false, costCents: null }),
    null,
    true,
    META,
    "de",
  );
  const runs = pdfTextRuns(pdf);
  assert.ok(runs.includes("Łukasz Dvořák · Şahin Öğüt Sp. z o.o."), runs.join("|"));
  const s = pdf.toString("latin1");
  assert.match(s, /\/FontFile2 \d+ 0 R/, "the font subset is embedded");
  assert.match(s, /\/ToUnicode \d+ 0 R/, "copy and search work");
  assert.ok(
    /BT \/F2 [\d.]+ Tf [^\n]*<4d6573736562657269636874> Tj/.test(s),
    "'Messebericht' stays in Helvetica-Bold (WinAnsi)",
  );
  // a pure WinAnsi report embeds nothing
  assert.doesNotMatch(
    renderReportPdf(
      computeFigures({
        rows: rowsOf(),
        rating: DEFAULT_RATING_CONFIG,
        crmConnected: true,
        perPerson: false,
        costCents: null,
      }),
      null,
      true,
      META,
      "de",
    ).toString("latin1"),
    /FontFile2/,
  );
  // outside the subset: the base letter if there is one, else "?"
  const p = new PdfPage();
  p.text(10, 20, "Ǆ日 ș");
  assert.deepEqual(pdfTextRuns(buildPdf({ pages: [p], title: "t", lang: "de" })), ["?? ș"]);
});
// @relation(US-352-AC5, scope=range_end)

// @relation(US-352, scope=range_start)
test("'closed' falls back to the start date; without any date the report says neither provisional nor closed", () => {
  assert.equal(eventClosed(null, null, "2026-12-01"), null);
  assert.equal(eventClosed("2026-05-01", null, "2026-12-01"), true);
  assert.equal(eventClosed("2026-12-01", null, "2026-12-01"), false);
  assert.equal(eventClosed("2026-11-01", "2026-12-03", "2026-12-01"), false);
  const runs = pdfTextRuns(
    renderReportPdf(
      computeFigures({
        rows: rowsOf(),
        rating: DEFAULT_RATING_CONFIG,
        crmConnected: true,
        perPerson: false,
        costCents: null,
      }),
      null,
      true,
      { ...META, startsOn: null, endsOn: null, closed: null },
      "de",
    ),
  );
  assert.ok(!runs.some((r) => r.includes("vorläufig")), runs.join("|"));
});
// @relation(US-352, scope=range_end)

// @relation(US-352, scope=range_start)
test("the logo downscale bounds the height too (a tall PNG does not stay at full size)", () => {
  const img = { width: 600, height: 4096, rgba: new Uint8Array(600 * 4096 * 4) };
  const d = downscale(img);
  assert.ok(d.height <= 120 && d.width <= 600, `${d.width}x${d.height}`);
});
// @relation(US-352, scope=range_end)

// @relation(US-352, scope=range_start)
test("the event_cost PII line sits in its own map", () => {
  assert.equal(REPORT_PII_PLAN.event_cost?.class, "staff");
  assert.equal(PII_PLAN.event_cost?.class, "staff");
});
// @relation(US-352, scope=range_end)

// @relation(US-352-AC1, scope=range_start)
test("rating off: the top-level KPI label is not truncated, and the PDF says what the score is", () => {
  const rows = rowsOf().map((r, i) => ({ ...r, score: [85, 70, 69, 40][i % 4]! }));
  const f = computeFigures({
    rows,
    rating: { ...DEFAULT_RATING_CONFIG, enabled: false },
    crmConnected: true,
    perPerson: false,
    costCents: 100_000,
  });
  for (const lang of ["de", "en"] as const) {
    const runs = pdfTextRuns(renderReportPdf(f, COST(100_000), true, META, lang));
    assert.ok(!runs.some((r) => r.endsWith("…")), runs.join("|"));
    assert.ok(runs.includes("Score 70–100"), runs.join("|"));
    assert.ok(
      runs.some((r) =>
        r.startsWith(
          lang === "de"
            ? "Score = Punkte aus den Antworten des Fragebogens, 0–100"
            : "Score = points from the questionnaire answers, 0–100",
        ),
      ),
      runs.join("|"),
    );
  }
});
// @relation(US-352-AC1, scope=range_end)

// @relation(US-352-AC3, scope=range_start)
test("top conversations: customers first, then by score, then by name; the PDF says where the rest are", () => {
  const f = computeFigures({
    rows: rowsOf(),
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: true,
    perPerson: false,
    costCents: null,
  });
  assert.deepEqual(
    f.top.map((x) => x.company),
    ["Albers GmbH", "Jäger Söhne", "Brandt AG", "Claus KG"],
  );
  const scored = rowsOf().map((r) => ({ ...r, score: r.name.startsWith("Clara") ? 90 : 10 }));
  assert.deepEqual(
    computeFigures({
      rows: scored,
      rating: DEFAULT_RATING_CONFIG,
      crmConnected: true,
      perPerson: false,
      costCents: null,
    }).top.map((x) => x.company),
    ["Albers GmbH", "Jäger Söhne", "Claus KG", "Brandt AG"],
  );
  const many = Array.from({ length: 80 }, (_, i) => ({ ...rowsOf()[1]!, name: `Person ${i}`, company: `Firma ${i}` }));
  const runs = pdfTextRuns(
    renderReportPdf(
      computeFigures({
        rows: [...rowsOf(), ...many],
        rating: DEFAULT_RATING_CONFIG,
        crmConnected: true,
        perPerson: false,
        costCents: null,
      }),
      null,
      true,
      META,
      "de",
    ),
  );
  assert.ok(
    runs.some((r) => /^\+ \d+ weitere in leadfair \(Leads\)$/.test(r)),
    runs.join("|"),
  );
});
// @relation(US-352-AC3, scope=range_end)

// @relation(US-352-AC1, scope=range_start)
test("the PDF of an event without conversations says so instead of a page of zeros", () => {
  const f = computeFigures({
    rows: [],
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: true,
    perPerson: false,
    costCents: null,
  });
  const runs = pdfTextRuns(renderReportPdf(f, null, true, META, "de"));
  assert.ok(
    runs.some((r) => r.startsWith("Noch keine Gespräche auf dieser Messe.")),
    runs.join("|"),
  );
  assert.ok(!runs.includes("0 von 0"), runs.join("|"));
});
// @relation(US-352-AC1, scope=range_end)

// @relation(US-352, scope=range_start)
test("the download name keeps umlauts readable (ae/oe/ue/ss), no broken combining marks", () => {
  assert.equal(reportFileName("SPS 2026 Nürnberg", "de"), "messebericht-sps-2026-nuernberg.pdf");
  assert.equal(reportFileName("Große Ausstellung – Łódź", "en"), "fair-report-grosse-ausstellung-lodz.pdf");
  assert.equal(reportFileName("日本", "de"), "messebericht-event.pdf");
});
// @relation(US-352, scope=range_end)

// @relation(US-352, scope=range_start)
test("'was it worth it': the previous closed event's cost per lead and per top lead as a delta under the KPIs", () => {
  const f = computeFigures({
    rows: rowsOf(),
    rating: DEFAULT_RATING_CONFIG,
    crmConnected: true,
    perPerson: false,
    costCents: HAND.totalCents,
  });
  const previous = { name: "Motek 2025", endsOn: "2025-10-10", perLeadCents: 241_000, perTopLeadCents: 500_000 };
  assert.deepEqual(costDelta(f, previous), {
    perLeadCents: HAND.perLeadCents - 241_000,
    perTopLeadCents: HAND.perTopLeadCents - 500_000,
  });
  const de = pdfTextRuns(renderReportPdf(f, COST(HAND.totalCents), true, { ...META, previous }, "de")).map((s) =>
    s.replace(/[  ]/g, " "),
  );
  assert.ok(de.includes("-319,09 € ggü. Motek 2025"), de.join("|"));
  assert.ok(de.includes("+750,00 € ggü. Motek 2025"), de.join("|"));
  assert.ok(
    de.some((r) => r.startsWith("Vergleich mit Motek 2025: Kosten pro Lead 2.410,00 €")),
    de.join("|"),
  );
  const long = pdfTextRuns(
    renderReportPdf(
      f,
      COST(HAND.totalCents),
      true,
      { ...META, previous: { ...previous, name: "Hannover Messe Vorschau 2026" } },
      "de",
    ),
  );
  assert.ok(!long.some((r) => r.endsWith("…")), `a long event name wraps in the KPI box: ${long.join("|")}`);
  assert.ok(long.includes("Messe Vorschau 2026"), long.join("|"));
  const none = pdfTextRuns(renderReportPdf(f, COST(HAND.totalCents), true, { ...META, previous: null }, "de"));
  assert.ok(!none.some((r) => r.includes("ggü.")));
});
// @relation(US-352, scope=range_end)
