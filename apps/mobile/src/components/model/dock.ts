// Camera dock row (scan-button.md): the shutter sits on the screen's vertical centre line whatever the side
// controls measure. Cause of a bug seen on a phone: a `space-between` row centres the middle item between
// its neighbours, so a 56 dp counter tile on the left and a ~170 dp "Done" button on the right pushed the shutter
// ~58 px left. Fix: two equal flex slots (grow 1, basis 0) around a fixed-width centre; the side contents align
// to the outer edges inside their slots and may shrink, never the centre.
export const dockRow = {
  row: { flexDirection: "row", alignItems: "center" },
  start: { flexGrow: 1, flexShrink: 1, flexBasis: 0, alignItems: "flex-start" },
  centre: { flexGrow: 0, flexShrink: 0 },
  end: { flexGrow: 1, flexShrink: 1, flexBasis: 0, alignItems: "flex-end" },
} as const;
