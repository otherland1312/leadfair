// Host side of us212-desk-known.yaml (Maestro runScript, GraalJS): my earlier conversation with Harry Walker (fx-18),
// captured an hour ago with the same booth key the phone uses, so it reaches the phone as my own lead (own_leads).
var api = typeof API !== "undefined" && API ? API : "http://localhost:8891";
var json = function (r) {
  return JSON.parse(r.body);
};
var owner = json(
  http.post(api + "/api/dev/login", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@demo.test", mfa: true }),
  }),
).token;
var evs = json(http.get(api + "/api/events", { headers: { authorization: "Bearer " + owner } }));
var ev = (evs.events || evs).filter(function (e) {
  return e.name === "Demo Messe 2027";
})[0];
var hex = function (n) {
  var s = "";
  for (var i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
};
var id = hex(8) + "-" + hex(4) + "-4" + hex(3) + "-8" + hex(3) + "-" + hex(12);
var at = new Date(Date.now() - 3600 * 1000).toISOString();
var body = {
  id: id,
  eventId: ev.id,
  source: "manual",
  contact: {
    firstName: "Harry",
    lastName: "Walker",
    email: "walker@pennine-systems.example",
    company: "Pennine Systems",
  },
  answers: { interest: ["Drives"], followup: "Offer" },
  consent: { marketingEmail: false, capturedAt: at, noticeVersion: "v1" },
  capturedBy: "booth",
  capturedAt: at,
  completedAt: at,
};
var r = http.put(api + "/api/leads/" + id, {
  headers: { "content-type": "application/json", authorization: "Bearer " + DEVICE_KEY },
  body: JSON.stringify(body),
});
output.seeded = r.ok ? id : "failed " + r.status + " " + r.body;
