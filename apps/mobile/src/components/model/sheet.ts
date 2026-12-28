// Bottom-sheet motion model (bottom-sheet.md): what a released drag does and the spring the sheet rides on.
// Platform-free so node:test covers it; BottomSheet/SheetFrame drive RN Animated (native driver) with it.
import type { Theme } from "@leadfair/design-tokens";

type SheetMotion = Theme["motion"]["sheet"];

/** Finger position while dragging: the sheet follows down, never above its rest position. */
export const dragOffset = (dy: number): number => Math.max(0, dy);

/**
 * On release: a fast downward fling dismisses whatever the distance; a fast upward one restores; otherwise the
 * distance decides (dismiss-fraction of the sheet height).
 */
export function sheetRelease(dy: number, vy: number, sheetHeight: number, m: SheetMotion): "dismiss" | "restore" {
  if (vy >= m.dismissVelocity) return "dismiss";
  if (vy <= -m.dismissVelocity) return "restore";
  return dragOffset(dy) >= sheetHeight * m.dismissFraction ? "dismiss" : "restore";
}

/** Spring for Animated.spring (native driver). Exits clamp so the sheet never bounces back into view. */
export function sheetSpring(m: SheetMotion, toValue: number, velocity = 0, exit = false) {
  return {
    toValue,
    velocity,
    damping: m.damping,
    stiffness: m.stiffness,
    mass: m.mass,
    overshootClamping: exit,
    useNativeDriver: true,
  } as const;
}
