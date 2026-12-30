// @relation(US-125, scope=file)
// Member photos on the phone, pure part (no React Native: unit-tested under node). The team-members
// answer (GET /api/sync/team-members, cached per event) carries each member's photo as a short-lived signed URL plus
// its sha. The phone downloads each photo once per sha into its own storage and shows it from there (offline too);
// a photo that was replaced or removed is deleted from the phone at the next refresh. Initials are the fallback.
import { readPhoto, type AvatarPhoto } from "@leadfair/design-tokens/avatar";

export type { AvatarPhoto };
export interface PhotoMember {
  userId: string;
  displayName?: string | null;
  label?: string | null;
  photo?: unknown;
}
export interface MemberRef {
  userId?: string | null;
  /** the login label (e-mail) the team view carries as owner_label */
  label?: string | null;
  /** a display name: matched only when exactly one member has it */
  name?: string | null;
}

const norm = (s: string) => s.trim().toLowerCase();

/** The photo index of a member list: by user id, by login label, and by display name when unique. */
export class PhotoIndex {
  readonly byUser = new Map<string, AvatarPhoto | null>();
  readonly byLabel = new Map<string, AvatarPhoto | null>();
  readonly byName = new Map<string, AvatarPhoto | null>();
  constructor(members: readonly PhotoMember[] = []) {
    const names = new Map<string, number>();
    for (const m of members)
      if (m.displayName?.trim()) names.set(norm(m.displayName), (names.get(norm(m.displayName)) ?? 0) + 1);
    for (const m of members) {
      if (!m || typeof m.userId !== "string") continue;
      const p = readPhoto(m.photo);
      this.byUser.set(m.userId, p);
      if (m.label) this.byLabel.set(norm(m.label), p);
      if (m.displayName?.trim() && names.get(norm(m.displayName)) === 1) this.byName.set(norm(m.displayName), p);
    }
  }
  get(ref: MemberRef): AvatarPhoto | null {
    if (ref.userId && this.byUser.has(ref.userId)) return this.byUser.get(ref.userId) ?? null;
    if (ref.label && this.byLabel.has(norm(ref.label))) return this.byLabel.get(norm(ref.label)) ?? null;
    if (ref.name && this.byName.has(norm(ref.name))) return this.byName.get(norm(ref.name)) ?? null;
    return null;
  }
}

/** The absolute download URL of a photo ref (relative signed paths are resolved against the API base). */
export function photoDownloadUrl(apiBase: string, p: AvatarPhoto): string | null {
  if (/^https?:\/\//.test(p.url)) return p.url;
  if (!p.url.startsWith("/photo/m/")) return null;
  return `${apiBase.replace(/\/+$/, "")}${p.url}`;
}

export const photoFileName = (sha: string) => `${sha}.jpg`;

/**
 * Files to delete after a refresh: a member whose photo changed or was removed leaves their old file behind; it
 * goes at once (a removed photo must not linger on the phone). `prev`/`next` map user id -> sha (null = none).
 */
export function replacedShas(
  prev: ReadonlyMap<string, string | null>,
  next: ReadonlyMap<string, string | null>,
): string[] {
  const keep = new Set([...next.values()].filter((x): x is string => !!x));
  const out = new Set<string>();
  for (const [user, sha] of prev) if (sha && next.has(user) && next.get(user) !== sha && !keep.has(sha)) out.add(sha);
  return [...out];
}
