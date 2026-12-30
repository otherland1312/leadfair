// @relation(US-125, scope=file)
// The phone's member photo directory: which photo each colleague has (from the cached team-members
// answer and the own profile), the downloaded files per sha (offline cache in the app's storage), and a hook for
// <MemberAvatar>. Module-level so every avatar on every screen (team strip, pickers, conversation headers, the
// hand-over and mention entries of build/handover) resolves the same photo without threading props.
import { useEffect, useState } from "react";
import type { AvatarPhoto } from "@leadfair/design-tokens/avatar";
import { deletePhoto, downloadPhoto, storedPhoto } from "./files";
import { PhotoIndex, photoDownloadUrl, replacedShas, type MemberRef, type PhotoMember } from "./model";

let index = new PhotoIndex();
let me: MemberRef = {};
let base = "";
const files = new Map<string, string>();
const shaOfUser = new Map<string, string | null>();
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

function cachedUri(sha: string): string | null {
  const hit = files.get(sha) ?? storedPhoto(sha);
  if (hit) files.set(sha, hit);
  return hit;
}

const inflight = new Map<string, Promise<string | null>>();
/** The local file of a photo, downloaded once per sha when missing (null offline / expired URL: initials). */
export function ensurePhoto(p: AvatarPhoto): Promise<string | null> {
  const hit = cachedUri(p.sha);
  if (hit) return Promise.resolve(hit);
  const url = base ? photoDownloadUrl(base, p) : null;
  if (!url) return Promise.resolve(null);
  const running = inflight.get(p.sha);
  if (running) return running;
  const job = downloadPhoto(url, p.sha)
    .then((uri) => {
      if (uri) {
        files.set(p.sha, uri);
        emit();
      }
      return uri;
    })
    .finally(() => inflight.delete(p.sha));
  inflight.set(p.sha, job);
  return job;
}

function drop(sha: string) {
  files.delete(sha);
  deletePhoto(sha);
}

/**
 * A fresh (or cached) team list: index it, prefetch every photo for offline use and delete the files of photos that
 * were replaced or removed. `fresh` = the list came from the server (only then are removals trusted).
 */
export function setTeamPhotos(members: readonly PhotoMember[], o: { apiBase?: string; fresh?: boolean } = {}) {
  if (o.apiBase) base = o.apiBase;
  index = new PhotoIndex(members);
  const next = new Map<string, string | null>();
  for (const [u, p] of index.byUser) next.set(u, p?.sha ?? null);
  if (o.fresh) for (const sha of replacedShas(shaOfUser, next)) drop(sha);
  for (const [u, s] of next) shaOfUser.set(u, s);
  if (o.fresh) for (const p of index.byUser.values()) if (p) void ensurePhoto(p);
  emit();
}

/** The own photo changed in Settings (set or removed): every avatar of me follows at once. */
export function setOwnPhoto(userId: string | null, photo: AvatarPhoto | null, apiBase?: string) {
  if (apiBase) base = apiBase;
  if (userId) {
    const old = shaOfUser.get(userId);
    if (old && old !== photo?.sha) drop(old);
    index.byUser.set(userId, photo);
    shaOfUser.set(userId, photo?.sha ?? null);
  }
  if (me.label) index.byLabel.set(me.label.trim().toLowerCase(), photo);
  if (photo) void ensurePhoto(photo);
  emit();
}

/** Who "me" is (avatars drawn with me=true resolve through it). */
export function setMe(ref: MemberRef) {
  if (ref.userId === me.userId && ref.label === me.label) return;
  me = ref;
  emit();
}

/** Resolve a member's photo (explicit ref wins; me=true uses the own identity). Re-renders on any change. */
export function useMemberPhoto(ref: MemberRef & { me?: boolean; photo?: AvatarPhoto | null }): {
  photo: AvatarPhoto | null;
  uri: string | null;
} {
  const [, tick] = useState(0);
  useEffect(() => {
    const l = () => tick((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  const photo =
    ref.photo !== undefined
      ? ref.photo
      : index.get(ref.me ? { userId: me.userId ?? ref.userId, label: me.label ?? ref.label } : ref);
  const uri = photo ? cachedUri(photo.sha) : null;
  useEffect(() => {
    if (photo && !uri) void ensurePhoto(photo);
  }, [photo?.sha, uri]); // eslint-disable-line react-hooks/exhaustive-deps
  return { photo, uri };
}

/**
 * For notifications: the cached local file of a colleague's photo, or null. iOS shows
 * it as the notification's attachment thumbnail; Android's large icon is not exposed by expo-notifications.
 */
export function memberPhotoFile(ref: MemberRef): string | null {
  const p = index.get(ref);
  return p ? cachedUri(p.sha) : null;
}
