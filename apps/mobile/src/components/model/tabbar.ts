// Bottom tab bar row: the scan button sits on the screen's vertical centre line however many tabs sit on each
// side and however wide their labels are. Cause of a bug seen on a phone and the emulator (x 311-458 of 1080): Leads,
// scan, Team, Settings were one row of three equal flex tabs plus the fixed scan button, so with one tab on the
// left and two on the right the button sat at one third of the width. Fix (same idea as dock.ts): two equal flex
// slots (grow 1, basis 0) around a fixed-width centre; the tabs share their own slot equally.
export const tabBarRow = {
  start: { flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "row", alignSelf: "stretch" },
  centre: { flexGrow: 0, flexShrink: 0 },
  end: { flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "row", alignSelf: "stretch" },
  tab: { flexGrow: 1, flexShrink: 1, flexBasis: 0 },
} as const;
