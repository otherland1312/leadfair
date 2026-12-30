// @relation(US-125-AC5, scope=file)
// Connector photo sources. A workspace that connects Microsoft 365 / Teams
// (Microsoft Graph: GET /users/{id-or-upn}/photo/$value) or Google Workspace (Directory API users.photos) can let an
// admin import photos for members who have none, per member, after confirming the person agreed; the member can
// replace or remove the photo. The connections themselves come with the Teams/Entra integration; until then only the
// fake source exists (tests, and dev with PHOTO_SOURCE=fake).
//
// Contract of a source: given member e-mail addresses (lower case), return the photos it holds for them. Bytes go
// through the same pipeline as an upload (photos/image.ts: decoded, centre-cropped, 256 px, re-encoded, no
// metadata). Today that pipeline reads PNG; Graph and Google answer JPEG, so the real sources add a JPEG decoder
// before they are switched on.
import { createHash } from "node:crypto";
import { encodePng } from "../branding/png.ts";

export interface SourcePhoto {
  contentType: "image/png" | "image/jpeg";
  bytes: Buffer;
}

export interface PhotoSource {
  /** stable id, stored with an imported photo (member_photo.source_ref), e.g. "microsoft365", "google" */
  id: string;
  /** shown in the console: "Import photo from <label>" */
  label: string;
  /** photos by lower-cased e-mail; members without a photo in the directory are absent */
  listPhotos(memberEmails: readonly string[]): Promise<Map<string, SourcePhoto>>;
}

/** the sources a workspace has connected (per tenant: a source holds that tenant's connection) */
export type PhotoSourceResolver = (tenantId: string) => PhotoSource[] | Promise<PhotoSource[]>;

export async function resolvePhotoSources(
  r: PhotoSourceResolver | undefined,
  tenantId: string,
): Promise<PhotoSource[]> {
  return r ? await r(tenantId) : [];
}

/** In-memory directory (tests, dev): e-mail -> PNG bytes. `calls` records the e-mails asked for. */
export class FakePhotoSource implements PhotoSource {
  readonly id: string;
  readonly label: string;
  readonly calls: string[][] = [];
  private photos: Map<string, Buffer>;
  private fallback: ((email: string) => Buffer | null) | null;
  constructor(
    photos: Record<string, Buffer> = {},
    o: { id?: string; label?: string; fallback?: (email: string) => Buffer | null } = {},
  ) {
    this.id = o.id ?? "fake-directory";
    this.label = o.label ?? "Demo directory";
    this.fallback = o.fallback ?? null;
    this.photos = new Map(Object.entries(photos).map(([k, v]) => [k.toLowerCase(), v]));
  }
  set(email: string, png: Buffer) {
    this.photos.set(email.toLowerCase(), png);
  }
  async listPhotos(memberEmails: readonly string[]): Promise<Map<string, SourcePhoto>> {
    this.calls.push([...memberEmails]);
    const out = new Map<string, SourcePhoto>();
    for (const e of memberEmails) {
      const b = this.photos.get(e.toLowerCase()) ?? this.fallback?.(e.toLowerCase()) ?? null;
      if (b) out.set(e.toLowerCase(), { contentType: "image/png", bytes: b });
    }
    return out;
  }
}

/** A generated 128 px "portrait" per e-mail (dev: PHOTO_SOURCE=fake): a head-and-shoulders silhouette on a colour of the address. */
export function demoPortrait(email: string, side = 128): Buffer {
  const h = createHash("sha256").update(email).digest();
  const bg = [80 + (h[0]! % 140), 80 + (h[1]! % 140), 80 + (h[2]! % 140)];
  const rgba = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const dx = x - side / 2,
        head = dx * dx + (y - side * 0.4) ** 2 < (side * 0.2) ** 2,
        body = y > side * 0.68 && dx * dx + (y - side * 1.05) ** 2 < (side * 0.42) ** 2;
      rgba.set(head || body ? [245, 245, 245, 255] : [bg[0]!, bg[1]!, bg[2]!, 255], (y * side + x) * 4);
    }
  return encodePng({ width: side, height: side, rgba });
}

/** The dev directory: every member has a generated portrait (PHOTO_SOURCE=fake, never in production). */
export const devPhotoSources = (env: NodeJS.ProcessEnv = process.env): PhotoSourceResolver | undefined =>
  env.PHOTO_SOURCE === "fake" && env.NODE_ENV !== "production"
    ? () => [new FakePhotoSource({}, { fallback: (e) => demoPortrait(e) })]
    : undefined;
