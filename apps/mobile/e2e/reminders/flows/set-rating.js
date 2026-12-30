// @relation(US-219-AC7, scope=range_start)
// D29 (AC8): set the rating setting of the demo tenant's events from a flow. RATING = the JSON body of
// `rating` for PATCH /api/events/:id ('{}' = the default: on, Hot / Warm / Cold). output.rating = the HTTP statuses.
var api = typeof API !== "undefined" && API ? API : "http://localhost:8891";
// @relation(US-219-AC7, scope=range_end)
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
var events = json(http.get(api + "/api/events", { headers: auth }));
var out = [];
for (var i = 0; i < events.length; i++) {
  var r = http.request(api + "/api/events/" + events[i].id, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ rating: JSON.parse(RATING) }),
  });
  out.push(String(r.status));
}
output.rating = out.join(",");
