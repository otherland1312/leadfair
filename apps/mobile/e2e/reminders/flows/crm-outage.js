// Put the demo tenant's fake CRM into an outage (DOWN=503) or back (DOWN=none) from a flow.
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
var r = http.post(api + "/api/dev/fake-crm/outage", {
  headers: { "content-type": "application/json", authorization: "Bearer " + token },
  body: JSON.stringify({ down: DOWN === "none" ? null : Number(DOWN) }),
});
output.outage = String(r.status);
