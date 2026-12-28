// Host side of us401-erasure-card.yaml: did the toast's A rating reach the server? Read through the Art. 15
// export of the subject (the lead API does not carry the rating yet). output.rating
var api = typeof API !== "undefined" && API ? API : "http://localhost:8891";
var json = function (r) {
  return JSON.parse(r.body);
};
var token = json(
  http.post(api + "/api/dev/login", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@demo.test", mfa: true }),
  }),
).token;
var auth = { "content-type": "application/json", authorization: "Bearer " + token };
// the rating goes up with the phone's next upload (seconds); Maestro has no sleep, so wait here (8 s)
var t0 = Date.now();
while (Date.now() - t0 < 8000) http.get(api + "/api/health");
var ids = json(
  http.post(api + "/api/privacy/subjects/search", { headers: auth, body: JSON.stringify({ name: LAST_NAME }) }),
).matches.map(function (m) {
  return m.leadId;
});
var exp = json(
  http.post(api + "/api/privacy/dsar", {
    headers: auth,
    body: JSON.stringify({
      kind: "access",
      leadIds: ids,
      subject: { name: LAST_NAME },
      verification: { method: "other", reference: "EN-1 e2e flow us401" },
    }),
  }),
);
output.rating = (exp.leads || []).some(function (l) {
  return l.rating === "A";
})
  ? "A"
  : "none";
