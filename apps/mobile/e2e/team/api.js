// Maestro runScript: the colleague's phone (Jonas) through the API. ACTION = handover | mention | help | answer |
// check-owner | check-mention | check-help-answered | check-task. Writes go through POST /api/sync/mutations like a
// phone's upload (device id "maestrojonas"); checks read GET /api/sync/team (the team view oracle).
const H = { authorization: `Bearer ${JONAS_TOKEN}`, "content-type": "application/json" };
const pad = (n, w) => String(n).padStart(w, "0");
let seq = 0;
const hlc = () => `${pad(Date.now(), 15)}.${pad(++seq, 6)}.maestrojonas`;
const uuid = () =>
  "xxxxxxxx-xxxx-7xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
const send = (m) => {
  const r = http.post(`${API}/api/sync/mutations`, {
    headers: H,
    body: JSON.stringify({ device_id: "maestrojonas", app_version: "maestro", mutations: [m] }),
  });
  const j = json(r.body);
  if (!j.applied || j.applied.length !== 1) throw new Error(`mutation not applied: ${r.body}`);
};
const team = () => json(http.get(`${API}/api/sync/team?event=${EVENT_ID}`, { headers: H }).body);
if (ACTION === "handover") {
  send({
    mutation_id: uuid(),
    entity: "handover",
    id: LEAD,
    patches: [
      { path: "toUserId", value: BOOTH_ID, hlc: hlc(), base: null },
      { path: "note", value: "Hydraulics question, please come to booth 3", hlc: hlc(), base: null },
      { path: "noteId", value: uuid(), hlc: hlc(), base: null },
    ],
  });
} else if (ACTION === "mention") {
  send({
    mutation_id: uuid(),
    entity: "note_entry",
    id: uuid(),
    patches: [
      { path: "leadId", value: LEAD, hlc: hlc(), base: null },
      { path: "createdAt", value: new Date().toISOString(), hlc: hlc(), base: null },
      { path: "body", value: "@Booth can you take this visitor over?", hlc: hlc(), base: null },
      { path: "mentions", value: [BOOTH_ID], hlc: hlc(), base: null },
    ],
  });
} else if (ACTION === "help") {
  send({
    mutation_id: uuid(),
    entity: "help_request",
    id: uuid(),
    patches: [
      { path: "eventId", value: EVENT_ID, hlc: hlc(), base: null },
      { path: "topic", value: "Visitor asks for pricing", hlc: hlc(), base: null },
    ],
  });
} else if (ACTION === "answer") {
  const open = team().help.filter((h) => h.requester_user_id === BOOTH_ID && !h.answered_at);
  if (!open.length) throw new Error("no open help request of the phone");
  send({
    mutation_id: uuid(),
    entity: "help_answer",
    id: open[0].id,
    patches: [{ path: "onMyWay", value: true, hlc: hlc(), base: null }],
  });
} else if (ACTION === "check-owner") {
  const c = team().conversations.find((x) => x.id === LEAD);
  if (!c || c.owner_user_id !== JONAS_ID)
    throw new Error(`owner is ${c && c.owner_user_id}, expected Jonas ${JONAS_ID}`);
  if (c.handed_by_user_id !== BOOTH_ID) throw new Error(`handed by ${c.handed_by_user_id}`);
  const n = team().notes.find((x) => x.id === c.handover_note_id);
  if (!n || n.body.indexOf("Hydraulics") < 0) throw new Error("hand-over note missing");
} else if (ACTION === "check-mention") {
  const n = team().notes.find(
    (x) => x.mentions && x.mentions.indexOf(JONAS_ID) >= 0 && x.body.indexOf("@Jonas Weber") >= 0,
  );
  if (!n) throw new Error("no note mentioning Jonas");
} else if (ACTION === "check-help-answered") {
  const h = team().help.find((x) => x.requester_user_id === JONAS_ID && x.answered_by_user_id === BOOTH_ID);
  if (!h) throw new Error("Jonas's request was not answered by the phone");
} else if (ACTION === "check-task") {
  const t = json(http.get(`${API}/api/leads/${LEAD}/tasks`, { headers: H }).body);
  if (!t.length) throw new Error("no confirmed task");
} else throw new Error(`unknown ACTION ${ACTION}`);
