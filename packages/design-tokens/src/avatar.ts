// @relation(US-125, scope=file)
// Member avatar model, shared by the phone's and the console's <MemberAvatar>: a member's photo when
// one is set and loadable, else their initials. Sizes are token steps (space scale): sm 32 (team strip, pickers,
// note runs), md 40 (lists, console sidebar), lg 64 (profile). Pure: no React, no platform.
import { initials } from "./notes.ts";

export const AVATAR_SIZES = ["sm", "md", "lg"] as const;
export type AvatarSize = (typeof AVATAR_SIZES)[number];
/** the space-scale step of each size (tokens space.8 / space.10 / space.16) */
export const AVATAR_SPACE: Record<AvatarSize, 8 | 10 | 16> = { sm: 8, md: 10, lg: 16 };

export interface AvatarPhoto {
  url: string;
  /** content address of the stored photo: a cache keeps one file per sha */
  sha: string;
}

/** Initials from a display name or, when only a login is known, the e-mail's local part ("anna.becker@example.com" -> "AB"). */
export function memberInitials(nameOrEmail: string): string {
  const s = nameOrEmail.trim();
  if (!s) return "?";
  if (s.includes("@") && !s.includes(" ")) return initials(s.split("@")[0]!.replace(/[._+-]+/g, " "));
  return initials(s);
}

export type AvatarFace = { kind: "photo"; uri: string } | { kind: "initials"; text: string };

/**
 * What the avatar shows: the photo (a local cached file on the phone, the signed URL in the console) unless it is
 * missing or failed to load; otherwise the initials. `localUri` wins over the URL (offline cache).
 */
export function avatarFace(o: {
  name: string;
  photo?: AvatarPhoto | null;
  localUri?: string | null;
  failed?: boolean;
}): AvatarFace {
  if (!o.failed) {
    if (o.localUri) return { kind: "photo", uri: o.localUri };
    if (o.photo?.url) return { kind: "photo", uri: o.photo.url };
  }
  return { kind: "initials", text: memberInitials(o.name) };
}

/** A strict reader of a photo ref from an API answer or a cache (malformed = no photo). */
export function readPhoto(v: unknown): AvatarPhoto | null {
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, unknown>;
  return typeof p.url === "string" &&
    typeof p.sha === "string" &&
    /^[0-9a-f]{64}$/.test(p.sha) &&
    (p.url.startsWith("/photo/m/") || /^https?:\/\/[^\s]+\/photo\/m\//.test(p.url))
    ? { url: p.url, sha: p.sha }
    : null;
}
