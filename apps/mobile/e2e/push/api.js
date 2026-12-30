// @relation(US-249-AC6, scope=range_start)
// Maestro runScript for the push and key-account flows. ACTION = handover | mention | help | pi | wait | check-prefs | check-coming.
//   handover / mention / help: Jonas (a second phone, through POST /api/sync/mutations) acts on JCONV; the ids go to
//   output.note / output.help. pi: the harness link that injects a push into the app (dev builds only):
//   KIND, LEAD, SOURCE, TITLE, BODY, DELAY -> output.link. check-prefs: the phone's switch reached the server.
const H = { authorization: `Bearer ${JONAS_TOKEN}`, "content-type": "application/json" };
// @relation(US-249-AC6, scope=range_end)
const pad = (n, w) => String(n).padStart(w, "0");
let seq = 0;
const hlc = () => `${pad(Date.now(), 15)}.${pad(++seq, 6)}.maestroa1jonas`;
const uuid = () =>
  "xxxxxxxx-xxxx-7xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
const send = (m) => {
  const r = http.post(`${API}/api/sync/mutations`, {
    headers: H,
    body: JSON.stringify({ device_id: "maestroa1jonas", app_version: "maestro", mutations: [m] }),
  });
  const j = json(r.body);
  if (!j.applied || j.applied.length !== 1) throw new Error(`mutation not applied: ${r.body}`);
};
if (ACTION === "handover") {
  send({
    mutation_id: uuid(),
    entity: "handover",
    id: JCONV,
    patches: [
      { path: "toUserId", value: BOOTH_ID, hlc: hlc(), base: null },
      { path: "note", value: "Pump question, please take over", hlc: hlc(), base: null },
      { path: "noteId", value: uuid(), hlc: hlc(), base: null },
    ],
  });
} else if (ACTION === "mention") {
  const id = uuid();
  send({
    mutation_id: uuid(),
    entity: "note_entry",
    id,
    patches: [
      { path: "leadId", value: JCONV, hlc: hlc(), base: null },
      { path: "createdAt", value: new Date().toISOString(), hlc: hlc(), base: null },
      { path: "body", value: "@Booth the pump question is yours", hlc: hlc(), base: null },
      { path: "mentions", value: [BOOTH_ID], hlc: hlc(), base: null },
    ],
  });
  output.note = id;
} else if (ACTION === "help") {
  const id = uuid();
  send({
    mutation_id: uuid(),
    entity: "help_request",
    id,
    patches: [
      { path: "eventId", value: EVENT_ID, hlc: hlc(), base: null },
      { path: "leadId", value: JCONV, hlc: hlc(), base: null },
      { path: "topic", value: "Pump pricing", hlc: hlc(), base: null },
    ],
  });
  output.help = id;
} else if (ACTION === "pi") {
  const lead = LEAD;
  const url =
    KIND === "mention"
      ? `/conversation/${lead}?note=${SOURCE}`
      : KIND === "help"
        ? `/conversation/${lead}?help=${SOURCE}`
        : `/conversation/${lead}?entry=handover`;
  const data = { kind: KIND, signalId: uuid(), leadId: lead, sourceId: SOURCE, collapseKey: `${KIND}:${SOURCE}`, url };
  const v = { title: TITLE, body: BODY, data, delayS: Number(DELAY), ...(KIND === "help" ? { category: "help" } : {}) };
  output.link = `leadfair:///settings?pi=${encodeURIComponent(JSON.stringify(v))}`;
} else if (ACTION === "wait") {
  const t = Date.now();
  while (Date.now() - t < Number(MS)) {
    // busy wait: the Maestro JS runtime has no sleep
  }
} else if (ACTION === "check-coming") {
  // the owner's "I'm coming" reached the capturer's line
  const B = { authorization: `Bearer ${BOOTH_TOKEN}` };
  const v = json(http.get(`${API}/api/accounts/lead/${MCONV}`, { headers: B }).body);
  if (v.alert !== "coming") throw new Error(`capturer's line: ${JSON.stringify(v)}`);
} else if (ACTION === "check-prefs") {
  const B = { authorization: `Bearer ${BOOTH_TOKEN}` };
  const p = json(http.get(`${API}/api/push/prefs`, { headers: B }).body);
  if (p.mention !== false || p.handover !== true) throw new Error(`prefs on the server: ${JSON.stringify(p)}`);
} else throw new Error(`unknown ACTION ${ACTION}`);
