// Host side of the integration flows: the server's view of the conversation with LAST_NAME (owner login,
// dev auth): output.found / eventName / answers (JSON). Polls up to 20 s (the phone uploads on its own).
var api = typeof HOST_API !== "undefined" && HOST_API ? HOST_API : "http://localhost:8891";
var json = function (r) {
  return JSON.parse(r.body);
};
var token = json(
  http.post(api + "/api/dev/login", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@demo.test", mfa: true }),
  }),
).token;
var auth = { authorization: "Bearer " + token };
var t0 = Date.now();
var lead = null;
while (Date.now() - t0 < 20000 && !lead) {
  var r = json(http.get(api + "/api/leads", { headers: auth }));
  var list = r.leads || r;
  for (var i = 0; i < list.length; i++) {
    var ln = (list[i].contact && list[i].contact.lastName) || list[i].lastName;
    if (ln === LAST_NAME && (typeof WANT_COMPLETED === "undefined" || list[i].completedAt)) lead = list[i];
  }
  if (!lead) http.get(api + "/api/health");
}
output.found = lead ? "yes" : "no";
output.eventName = "none";
output.answers = "{}";
if (lead) {
  var ev = json(http.get(api + "/api/events/" + lead.eventId, { headers: auth }));
  output.eventName = String(ev.name);
  output.answers = JSON.stringify(lead.answers || {});
  // @relation(US-221-AC1, scope=range_start)
  // What leaves the system is the export (and the CRM payload, same effectiveAnswers): the CSV
  // cell of a hidden question is empty even when the phone kept the earlier answer
  var csv = http.get(api + "/api/leads.csv", { headers: auth }).body;
  // @relation(US-221-AC1, scope=range_end)
  var rows = [];
  var row = [],
    cell = "",
    q = false;
  for (var k = 0; k < csv.length; k++) {
    var ch = csv[k];
    if (q) {
      if (ch === '"' && csv[k + 1] === '"') {
        cell += '"';
        k++;
      } else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && csv[k + 1] === "\n") k++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  var head = rows[0] || [];
  var col = head.indexOf("Budget confirmed? (budget)");
  output.exportedBudget = "none";
  for (var j = 1; j < rows.length; j++)
    if (rows[j].indexOf(LAST_NAME) >= 0) output.exportedBudget = col >= 0 ? rows[j][col] || "empty" : "nocolumn";
}
console.log(
  "integration lead " +
    LAST_NAME +
    " " +
    JSON.stringify({
      id: lead && lead.id,
      event: output.eventName,
      answers: output.answers,
      exportedBudget: output.exportedBudget,
    }),
);
