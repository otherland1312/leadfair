// Host side of us401-erasure-card.yaml (Maestro runScript, GraalJS): as the workspace owner, erase every conversation of the subject (DSAR erasure, ERASE).
var api = typeof API !== "undefined" && API ? API : "http://localhost:8891";
var json = function (r) {
  return JSON.parse(r.body);
};
var login = http.post(api + "/api/dev/login", {
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "owner@demo.test", mfa: true }),
});
var token = json(login).token;
var auth = { "content-type": "application/json", authorization: "Bearer " + token };
var found = json(
  http.post(api + "/api/privacy/subjects/search", { headers: auth, body: JSON.stringify({ name: LAST_NAME }) }),
).matches;
var ids = found.map(function (m) {
  return m.leadId;
});
var r = http.post(api + "/api/privacy/dsar", {
  headers: auth,
  body: JSON.stringify({
    kind: "erasure",
    leadIds: ids,
    confirm: "ERASE",
    subject: { name: LAST_NAME },
    verification: { method: "other", reference: "EN-1 e2e flow us401" },
  }),
});
output.erased = r.ok ? json(r).leads : -1;
