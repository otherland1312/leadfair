// Maestro runScript: the owner wipes the phone of the invited member (EMAIL) from the device list,
// then (STEP=check) reads back whether the list reports the wipe as done (output.wiped = "yes").
const auth = { authorization: `Bearer ${OWNER}` };
const list = json(http.get(`${API}/api/devices/overview`, { headers: auth }).body);
const d = list.find((x) => x.email === EMAIL);
if (typeof STEP !== "undefined" && STEP === "check") output.wiped = d && d.wipedAt ? "yes" : "no";
else {
  output.listed = d ? "yes" : "no";
  if (d) http.post(`${API}/api/devices/${d.id}/wipe`, { headers: auth, body: "" });
}
