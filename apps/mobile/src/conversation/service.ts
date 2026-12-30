// Device side of the conversation features: authenticated calls (token from the keystore, like the
// capture flow, until `useSession().api` covers it), online state, "who am I", and the local
// marker of a legacy entry shared with the team (the write itself is NoteRepo.share).
import NetInfo from "@react-native-community/netinfo";
import * as SecureStore from "expo-secure-store";
import { NoteRepo, kvGet, kvSet, type Device, type LocalTx } from "@leadfair/capture-core";
import { lookupPerson, type FetchLike } from "./lookup";
import { userIdOfToken, type TeamMember } from "./model";
import { setTeamPhotos } from "../photos/store";

let online = true;
NetInfo.addEventListener((s) => {
  online = s.isConnected !== false && s.isInternetReachable !== false;
});
export const isOnline = () => online;

const token = () => SecureStore.getItemAsync("leadfair.token");

/** The lookup with the real network and the session token (null = no label). */
export function lookup(
  base: string,
  eventId: string,
  keys: readonly string[],
  name?: { first: string | null; last: string | null },
) {
  return lookupPerson({ base, token, online: isOnline, fetch: fetch as unknown as FetchLike }, eventId, keys, name);
}

const meKey = (label: string) => `conversation.me:${label}`;

/** The cached user id of this login (null for device keys or before the first online start). */
export async function cachedUserId(db: LocalTx, label: string): Promise<string | null> {
  return (await kvGet(db, meKey(label))) || null;
}

/**
 * Learn the user id once online: the sync token's subject (`user:<uuid>`). The token route is the one the
 * PowerSync connector already calls; nothing else about the login leaves the keystore.
 */
export async function refreshUserId(
  db: LocalTx,
  base: string,
  label: string,
  deviceId: string,
): Promise<string | null> {
  const tk = await token();
  if (!tk || !online) return cachedUserId(db, label);
  try {
    const ctl = new AbortController();
    const h = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch(`${base}/api/sync/token?device=${encodeURIComponent(deviceId)}`, {
      headers: { authorization: `Bearer ${tk}` },
      signal: ctl.signal,
    }).finally(() => clearTimeout(h));
    if (!res.ok) return cachedUserId(db, label);
    const j = (await res.json()) as { token?: string };
    const id = j.token ? userIdOfToken(j.token) : null;
    await kvSet(db, meKey(label), id ?? "");
    return id;
  } catch {
    return cachedUserId(db, label);
  }
}

const SHARED = "conversation.shared";

export async function sharedLegacy(db: LocalTx): Promise<Set<string>> {
  try {
    return new Set(JSON.parse((await kvGet(db, SHARED)) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/**
 * Share an own legacy entry with the event team: one `visibility = team` patch (sync contract §4) in the
 * same upload queue as every other note write. Only the author may (the server checks: canEditNote).
 */
export async function shareNote(device: Device, id: string): Promise<void> {
  // the write lives with the other note writes (NoteRepo.share); the local "shared"
  // marker stays here (the device table has no visibility column)
  const exists = await device.db.getOptional<{ id: string }>("SELECT id FROM note_entries WHERE id = ?", [id]);
  if (!exists) return;
  await new NoteRepo(device).share(id);
  await device.db.writeTransaction(async (tx) => {
    const shared = await sharedLegacy(tx);
    shared.add(id);
    await kvSet(tx, SHARED, JSON.stringify([...shared]));
  });
}

// ---------------------------------------------------------------- D28 / member strip

// @relation(US-216-AC5, scope=range_start)
export interface TeamMembers {
  members: TeamMember[];
  perPerson: boolean;
  // @relation(US-248, scope=range_start)
  /** The workspace's contact buttons (default phone + teams) */
  contactButtons?: ("phone" | "teams" | "whatsapp")[];
  // @relation(US-248, scope=range_end)
}
// @relation(US-216-AC5, scope=range_end)
const membersKey = (eventId: string) => `team.members:${eventId}`;

/** The event team's members as last seen (offline: the cache; nothing cached: empty). */
export async function cachedTeamMembers(db: LocalTx, eventId: string): Promise<TeamMembers> {
  try {
    const v = JSON.parse((await kvGet(db, membersKey(eventId))) ?? "null") as TeamMembers | null;
    if (!v || !Array.isArray(v.members)) return { members: [], perPerson: false };
    // the cached photo refs (their files are on the phone already: offline avatars)
    setTeamPhotos(v.members);
    return {
      members: v.members,
      perPerson: v.perPerson === true,
      ...(Array.isArray(v.contactButtons) ? { contactButtons: v.contactButtons } : {}),
    };
  } catch {
    return { members: [], perPerson: false };
  }
}

/** GET /api/sync/team-members (not a sync table, contract unchanged), cached per event. */
export async function refreshTeamMembers(db: LocalTx, base: string, eventId: string): Promise<TeamMembers> {
  const tk = await token();
  if (!tk || !online) return cachedTeamMembers(db, eventId);
  try {
    const ctl = new AbortController();
    const h = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch(`${base}/api/sync/team-members?event=${encodeURIComponent(eventId)}`, {
      headers: { authorization: `Bearer ${tk}` },
      signal: ctl.signal,
    }).finally(() => clearTimeout(h));
    if (!res.ok) return cachedTeamMembers(db, eventId);
    const j = (await res.json()) as TeamMembers;
    const v: TeamMembers = {
      members: (j.members ?? []).filter((m) => m && typeof m.userId === "string"),
      perPerson: j.perPerson === true,
      ...(Array.isArray(j.contactButtons) ? { contactButtons: j.contactButtons } : {}),
    };
    await kvSet(db, membersKey(eventId), JSON.stringify(v));
    // @relation(US-125, scope=range_start)
    // Index the photos, download each new one once (offline later), delete replaced or removed ones
    setTeamPhotos(v.members, { apiBase: base, fresh: true });
    // @relation(US-125, scope=range_end)
    return v;
  } catch {
    return cachedTeamMembers(db, eventId);
  }
}
