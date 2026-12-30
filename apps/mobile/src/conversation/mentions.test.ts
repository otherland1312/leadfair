// @relation(US-246, scope=file)
// Composer mention rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { insertMention, mentionCandidates, mentionIdsIn, mentionQuery } from "./mentions.ts";
import {
  answeredForMe,
  helpNotices,
  mentionInbox,
  mentionKey,
  mentionNotices,
  openHelpForMe,
  parseState,
  remember,
  type HelpRow,
  type MentionRow,
} from "./inbox.ts";

const team = [
  { id: "j", name: "Jonas Weber" },
  { id: "m", name: "Mia Expert" },
  { id: "jm", name: "Jana Meier" },
];

// @relation(US-246-AC1, scope=range_start)
test("typing @ opens the team picker; a pick writes @Name and the note carries the ids still in the text", () => {
  assert.equal(mentionQuery("Hi @"), "");
  assert.equal(mentionQuery("Hi @Jo"), "Jo");
  assert.equal(mentionQuery("mail@x.de"), null, "an e-mail address is no mention");
  assert.equal(mentionQuery("@Jonas Weber can"), null);
  assert.deepEqual(
    mentionCandidates(team, "j").map((m) => m.id),
    ["j", "jm"],
  );
  assert.deepEqual(
    mentionCandidates(team, "wE").map((m) => m.id),
    ["j"],
  );
  const t = insertMention("@Jo", "Jonas Weber");
  assert.equal(t, "@Jonas Weber ");
  assert.deepEqual(mentionIdsIn(`${t}and @Mia Expert, booth 3`, team), ["j", "m"]);
  assert.deepEqual(mentionIdsIn("booth 3", team), [], "deleting the name drops the mention");
});
// @relation(US-246-AC1, scope=range_end)

const T0 = Date.parse("2026-11-30T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const me = { userId: "u-me" };

// @relation(US-246-AC2, scope=range_start)
test("a mention of me by a colleague notifies once (an edit keeps the entry: no second notification); my own and other people's never", () => {
  const n = (o: Partial<MentionRow> & { id: string }): MentionRow => ({
    lead_id: "l1",
    author_user_id: "u-anna",
    author_label: "Anna",
    body: "@Me come",
    mentions: JSON.stringify(["u-me"]),
    created_at: iso(T0 + 1000),
    ...o,
  });
  const s = parseState(null, T0);
  const rows = [
    n({ id: "a" }),
    n({ id: "b", mentions: JSON.stringify(["u-other"]) }),
    n({ id: "c", author_user_id: "u-me" }),
  ];
  assert.deepEqual(
    mentionNotices(rows, me, s).map((r) => r.id),
    ["a"],
  );
  const s2 = remember(s, { notified: [mentionKey(rows[0]!)] }, T0);
  const edited = [n({ id: "a", body: "@Me come now, edited" })];
  assert.deepEqual(mentionNotices(edited, me, s2), [], "edited text, same entry: no second notification");
  assert.deepEqual(
    mentionInbox(edited, me, s2).map((r) => r.id),
    ["a"],
    "'Mentioned you' until opened",
  );
  assert.deepEqual(mentionInbox(edited, me, remember(s2, { opened: [mentionKey(rows[0]!)] }, T0)), []);
});
// @relation(US-246-AC2, scope=range_end)

// @relation(US-247-AC1, scope=range_start)
test("help: notified to the chosen colleagues or everyone on duty, not to the requester; answered or expired requests leave; the requester hears who is on the way, once", () => {
  const h = (o: Partial<HelpRow> & { id: string }): HelpRow => ({
    event_id: "e",
    lead_id: null,
    requester_user_id: "u-anna",
    requester_label: "Anna",
    topic: "Hydraulics",
    targets: null,
    created_at: iso(T0 + 1000),
    expires_at: iso(T0 + 15 * 60_000),
    answered_by_user_id: null,
    answered_by_label: null,
    answered_at: null,
    ...o,
  });
  const s = parseState(null, T0);
  const rows = [
    h({ id: "all" }),
    h({ id: "mine", targets: JSON.stringify(["u-me"]) }),
    h({ id: "other", targets: JSON.stringify(["u-x"]) }),
    h({ id: "own", requester_user_id: "u-me" }),
    h({ id: "done", answered_at: iso(T0 + 2000), answered_by_user_id: "u-x" }),
  ];
  assert.deepEqual(
    openHelpForMe(rows, me, T0 + 5000)
      .map((r) => r.id)
      .sort(),
    ["all", "mine"],
  );
  assert.deepEqual(openHelpForMe(rows, me, T0 + 16 * 60_000), [], "expired after 15 min");
  assert.equal(helpNotices(rows, me, s, T0 + 5000).length, 2);
  const answered = [
    h({
      id: "own",
      requester_user_id: "u-me",
      answered_at: iso(T0 + 3000),
      answered_by_user_id: "u-jonas",
      answered_by_label: "Jonas",
    }),
  ];
  assert.deepEqual(
    answeredForMe(answered, me, s).map((r) => r.answered_by_label),
    ["Jonas"],
  );
});
// @relation(US-247-AC1, scope=range_end)
