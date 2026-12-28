// Host side: a fresh sign-in e-mail link for WHO (dev mail seam /api/dev/last-link). output.token
var api = HOST_API;
http.post(api + "/api/auth/link", {
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: WHO, language: "en", purpose: "app" }),
});
var link = JSON.parse(http.get(api + "/api/dev/last-link?email=" + encodeURIComponent(WHO)).body).link;
output.token = link.split("/l/")[1].split("?")[0];
