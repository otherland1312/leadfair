// First-launch flags: a marker file per flag in the app's document directory.
// It survives sign-out, event changes and a wipe of the encrypted store, and goes with an uninstall.
// `coachmark` is the marker useCoachMark already writes (`leadfair-coachmark-seen`), so moving the hook
// onto this module changes nothing on installed phones.
import { File, Paths } from "expo-file-system";

export type FirstLaunchFlag = "coachmark" | "signin-hint" | "rating-hint";

const marker = (flag: FirstLaunchFlag) => new File(Paths.document, `leadfair-${flag}-seen`);

/** True exactly once per install and flag (the first call marks it seen). False when storage fails. */
export function takeFirstLaunch(flag: FirstLaunchFlag): boolean {
  try {
    const f = marker(flag);
    if (f.exists) return false;
    f.create();
    return true;
  } catch {
    return false;
  }
}

export function seenBefore(flag: FirstLaunchFlag): boolean {
  try {
    return marker(flag).exists;
  } catch {
    return true;
  }
}
