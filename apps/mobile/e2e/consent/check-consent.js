// Host side of the consent flows: the server's consent record of the lead with LAST_NAME (owner login, dev
// auth). output.method / language / textVersionId / version / recordedBy / doi / signature / visitorLanguage.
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
var auth = { authorization: "Bearer " + token };
// the consent goes up with the phone's next upload (seconds); Maestro has no sleep, so poll here (<= 15 s)
var t0 = Date.now();
var lead = null;
var rec = null;
while (Date.now() - t0 < 15000) {
  var leads = json(http.get(api + "/api/leads", { headers: auth }));
  var list = leads.leads || leads;
  lead = null;
  for (var i = 0; i < list.length; i++) {
    var l = list[i];
    var ln = (l.contact && l.contact.lastName) || l.lastName;
    if (ln === LAST_NAME) lead = l;
  }
  if (lead) {
    rec = json(http.get(api + "/api/leads/" + lead.id + "/consent", { headers: auth })).marketingEmail;
    if (
      typeof WANT_EMAIL_CONSENT !== "undefined" &&
      String(json(http.get(api + "/api/leads/" + lead.id, { headers: auth })).emailConsent) === WANT_EMAIL_CONSENT
    )
      break;
    if (
      rec &&
      (typeof WANT_METHOD === "undefined" || rec.method === WANT_METHOD) &&
      (typeof WANT_GIVEN === "undefined" || String(rec.given) === WANT_GIVEN) &&
      (typeof WANT_SIGNATURE === "undefined" || String(rec.hasSignature) === WANT_SIGNATURE)
    )
      break;
  }
  http.get(api + "/api/health");
}
output.found = lead ? "yes" : "no";
output.emailConsent = lead
  ? String(json(http.get(api + "/api/leads/" + lead.id, { headers: auth })).emailConsent)
  : "none";
output.leadId = lead ? lead.id : "none";
// the conversation's visitor language is not in the lead API yet: read it from the Art. 15 export (owner)
output.visitorLanguage = "none";
if (lead) {
  var exp = json(
    http.post(api + "/api/privacy/dsar", {
      headers: { "content-type": "application/json", authorization: auth.authorization },
      body: JSON.stringify({
        kind: "access",
        leadIds: [lead.id],
        subject: { name: LAST_NAME },
        verification: { method: "other", reference: "e2e consent flow" },
      }),
    }),
  );
  var el = (exp.leads || []).filter(function (x) {
    return x.id === lead.id;
  })[0];
  output.visitorLanguage = el ? String(el.visitorLanguage) : "none";
}
output.method = rec ? String(rec.method) : "none";
output.language = rec ? String(rec.language) : "none";
output.version = rec ? String(rec.version) : "none";
output.at = rec && (rec.at || rec.givenAt || rec.capturedAt) ? String(rec.at || rec.givenAt || rec.capturedAt) : "none";
output.textVersionId = rec ? String(rec.textVersionId) : "none";
output.recordedBy = rec ? String(rec.recordedBy) : "none";
output.given = rec ? String(rec.given) : "none";
output.doi = rec ? String(rec.doi.status) : "none";
output.signature = rec ? String(rec.hasSignature) : "none";
console.log(
  "consent " +
    LAST_NAME +
    " " +
    JSON.stringify({ lead: lead && lead.id, visitorLanguage: output.visitorLanguage, rec: rec }),
);
