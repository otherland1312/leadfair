// Member photo files in the app's storage (offline cache), one per photo sha. The design gallery (react-native-web)
// builds with files.web.ts instead, which has no file cache.
import { Directory, File, Paths } from "expo-file-system";
import { photoFileName } from "./model";

const dir = () => new Directory(Paths.document, "member-photos");

/** The stored file of a photo, or null. */
export function storedPhoto(sha: string): string | null {
  try {
    const f = new File(dir(), photoFileName(sha));
    if (f.exists && (f.size ?? 0) > 0) return f.uri;
  } catch {
    /* storage not readable: initials */
  }
  return null;
}

/** Download a photo into the cache; null when it cannot be had (offline, expired URL, empty answer). */
export async function downloadPhoto(url: string, sha: string): Promise<string | null> {
  const d = dir();
  const part = new File(d, `${sha}.part`);
  try {
    if (!d.exists) d.create({ idempotent: true });
    if (part.exists) part.delete();
    await File.downloadFileAsync(url, part, { idempotent: true });
    if (!part.exists || !(part.size ?? 0)) return null;
    const f = new File(d, photoFileName(sha));
    if (f.exists) f.delete();
    part.move(f);
    return f.uri;
  } catch {
    try {
      if (part.exists) part.delete();
    } catch {
      /* best effort */
    }
    return null;
  }
}

export function deletePhoto(sha: string): void {
  try {
    const f = new File(dir(), photoFileName(sha));
    if (f.exists) f.delete();
  } catch {
    /* best effort */
  }
}
