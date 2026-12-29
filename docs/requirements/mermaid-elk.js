// The Mermaid settings of the leadfair StrictDoc pages. render.sh appends this file to the mermaid.min.js of the export.
//
// 1. ELK layout for flowcharts and state diagrams: right-angle edges and boxes in lines. StrictDoc ships Mermaid
//    without it. The layout is the unchanged @mermaid-js/layout-elk package in vendor/layout-elk, which render.sh
//    copies next to mermaid.min.js. It is loaded once, before the first diagram is drawn. If it cannot load, the
//    diagrams are drawn with the standard layout.
// 2. Unique ids on long pages. StrictDoc draws the first part of a long page, then calls mermaid.run() again for each
//    part that arrives later. Mermaid numbers the diagrams of one run from the length of deterministicIDSeed, and
//    without deterministic ids it uses the clock, which repeats inside one millisecond. Either way a later diagram
//    can get the id of an earlier one, and its styles then change the earlier picture. So each run gets its own
//    range of numbers.
// 3. A jump to an anchor (#ARCH-...) lands at the right place. The diagrams get their height only when they are
//    drawn, which moves the content below them. After each run the page scrolls to the anchor again, until the
//    reader scrolls, types or clicks.
// 4. Colours: the neutral ink scale of packages/design-tokens/tokens.json. The node classes focus, other, ext and
//    group are defined inline in each diagram (classDef), so a diagram is complete without this file.
(() => {
  const mermaid = globalThis.mermaid;
  if (!mermaid) return;
  const script = document.currentScript?.src;
  const elkUrl = script ? new URL("elk/mermaid-layout-elk.esm.min.mjs", script).href : "";
  const ink = { 0: "#FFFFFF", 50: "#F3F5F7", 100: "#E8ECF0", 300: "#B2BCC6", 400: "#8A96A3", 500: "#5E6B78", 700: "#2B3641", 900: "#10171E" };
  const settings = {
    theme: "base",
    layout: "elk",
    deterministicIds: true,
    elk: { nodePlacementStrategy: "NETWORK_SIMPLEX", forceNodeModelOrder: true, cycleBreakingStrategy: "DEPTH_FIRST" },
    flowchart: { nodeSpacing: 34, rankSpacing: 56, wrappingWidth: 330, padding: 10 },
    // narrow sequence diagrams: the page column is about 550 pixels wide
    sequence: { mirrorActors: false, wrap: true, width: 120, actorMargin: 20, boxMargin: 6, messageMargin: 30, noteMargin: 6 },
    themeVariables: {
      fontFamily: "'Noto Sans', 'Segoe UI', Helvetica, Arial, sans-serif",
      fontSize: "14px",
      primaryColor: ink[50],
      primaryBorderColor: ink[400],
      primaryTextColor: ink[900],
      secondaryColor: ink[100],
      tertiaryColor: ink[0],
      textColor: ink[900],
      lineColor: ink[500],
      edgeLabelBackground: ink[0],
      clusterBkg: ink[0],
      clusterBorder: ink[300],
      actorBkg: ink[50],
      actorBorder: ink[400],
      actorTextColor: ink[900],
      actorLineColor: ink[300],
      signalColor: ink[700],
      signalTextColor: ink[900],
      labelBoxBkgColor: ink[50],
      labelBoxBorderColor: ink[400],
      labelTextColor: ink[900],
      loopTextColor: ink[900],
      noteBkgColor: ink[100],
      noteBorderColor: ink[300],
      noteTextColor: ink[900],
      activationBkgColor: ink[100],
      activationBorderColor: ink[400],
    },
  };
  const initialize = mermaid.initialize.bind(mermaid);
  const run = mermaid.run.bind(mermaid);
  let pageSettings = {};
  let runs = 0;
  let elk;
  const loadElk = () =>
    (elk ??= (elkUrl ? import(elkUrl) : Promise.reject(new Error("no script url"))).then(
      (m) => mermaid.registerLayoutLoaders(m.default),
      (e) => {
        console.warn("ELK layout not loaded, the diagrams use the standard layout", e);
        settings.layout = "dagre";
      },
    ));
  // 100000 ids per run: far more diagrams than a page has.
  const apply = () => initialize({ ...settings, ...pageSettings, deterministicIDSeed: "-".repeat(100000 * runs) });
  mermaid.initialize = (config = {}) => {
    pageSettings = config;
    apply();
  };
  let anchor = decodeURIComponent(location.hash.slice(1));
  const forget = () => (anchor = "");
  for (const type of ["wheel", "touchmove", "keydown", "pointerdown"])
    addEventListener(type, forget, { capture: true, passive: true });
  addEventListener("hashchange", () => (anchor = decodeURIComponent(location.hash.slice(1))));
  const toAnchor = () => anchor && document.getElementById(anchor)?.scrollIntoView({ block: "start" });
  mermaid.run = async (...args) => {
    await loadElk();
    runs += 1;
    apply();
    try {
      return await run(...args);
    } finally {
      setTimeout(toAnchor, 50);
    }
  };
  apply();
})();
