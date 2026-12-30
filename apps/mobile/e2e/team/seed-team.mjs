// @relation(US-248, scope=range_start)
// D30 team device-test fixture, on top of the conversation seed (apps/mobile/e2e/conversation/seed.mjs: event, the
// phone's login booth@demo.test, the colleague jonas.weber@demo.test with his conversations). Adds Jonas's own
// phone number and prints the ids and tokens the flows' API scripts use (a second phone simulated
// through the API: hand-overs, mentions, help requests and answers by Jonas).
//   EVENT_ID=… API=… node --env-file=.env apps/mobile/e2e/team/seed-team.mjs   -> KEY=VALUE lines
const API = process.env.API;
// @relation(US-248, scope=range_end)
const EVENT_ID = process.env.EVENT_ID;
async function call(method, path, o = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const login = async (email, mfa = false) => (await call("POST", "/api/dev/login", { body: { email, mfa } })).token;
const jonas = await login("jonas.weber@demo.test");
await call("PUT", "/api/me/profile", { token: jonas, body: { phone: "+4915112345678" } });
const tm = await call("GET", `/api/sync/team-members?event=${EVENT_ID}`, { token: jonas });
const id = (email) => tm.members.find((m) => m.label === email)?.userId;
const team = await call("GET", `/api/sync/team?event=${EVENT_ID}`, { token: jonas });
const conv = (last) => team.conversations.find((c) => (c.person_name ?? "").endsWith(last))?.id;
console.log(`JONAS_TOKEN=${jonas}`);
console.log(`JONAS_ID=${id("jonas.weber@demo.test")}`);
console.log(`BOOTH_ID=${id("booth@demo.test")}`);
console.log(`ANNA=${conv("Becker")}`);
console.log(`LEA=${conv("Sauer")}`);
console.log(`PAUL=${conv("Vogel")}`);
