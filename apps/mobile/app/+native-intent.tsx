// Verified https sign-in links (App Links): /i/ /j/ /l/ open the sign-in screen with their token.
import { signInPathOf } from "../src/session/app-links";

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  return signInPathOf(path) ?? path;
}
