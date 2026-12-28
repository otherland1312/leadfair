// Layout check hook: asks the host checker (tools/layout/run.ts, URL in LAYOUT_URL) to probe the screen
// in front. Without LAYOUT_URL (a normal Maestro run) it does nothing, so any flow may carry layout-check steps.
var url = typeof LAYOUT_URL !== "undefined" && LAYOUT_URL ? LAYOUT_URL : "";
var screen = typeof SCREEN !== "undefined" && SCREEN ? SCREEN : "unnamed";
output.layout = "skipped";
if (url) {
  var r = http.post(url + "/check", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ screen: screen }),
  });
  output.layout = r.body;
}
