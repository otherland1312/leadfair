// Host side: how many leads the server holds captured by WHO (owner login, dev auth). Polls up to WAIT_MS for at
// least one (WAIT_MS also serves as the wait before a "none arrived" check). output.count
var api = HOST_API;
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
var n;
do {
  var r = json(http.get(api + "/api/leads", { headers: auth }));
  var list = r.leads || r;
  n = list.filter(function (l) {
    return l.capturedBy === WHO && !l.deletedAt;
  }).length;
  if (n === 0) http.get(api + "/api/health");
} while (n === 0 && Date.now() - t0 < Number(WAIT_MS));
output.count = n;
