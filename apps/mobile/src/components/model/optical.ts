// Optical alignment of an icon with the text it labels, pure model so it can be unit-tested.
// React Native lays a text line out with a line-height span that centres the font's ascent..descent box in the
// line (CustomLineHeightSpan; a TextInput styled by `inputText()` has the same box without the span). The box's
// middle is not where the eye reads the line: lower-case text is read at the middle of its x-height band, which
// sits (ascent - descent - xHeight) / 2 em BELOW the box middle (Roboto 0.078 em, Noto Serif 0.120 em). An icon
// glyph is drawn centred in its own box, so in a row with alignItems: "center" the label looked low by up to
// 2 dp (editorial body text) and the Team search placeholder, laid out with Android font padding on top of that,
// by 2.3 dp (seen on a phone). `iconShift` is the distance to move the icon down so both share
// one optical centre; the DS <Icon alignTo=…> applies it.

export interface FaceMetrics {
  /** em, positive up */
  ascent: number;
  /** em, positive down */
  descent: number;
  xHeight: number;
  capHeight: number;
}

/**
 * Vertical metrics of every face a theme names (hhea ascent/descent as Android uses them; OS/2 x / cap height).
 * "system" = Roboto, the Android system face. Checked against the bundled TTFs in optical.test.ts.
 */
export const FACE_METRICS: Record<string, FaceMetrics> = {
  system: { ascent: 1900 / 2048, descent: 500 / 2048, xHeight: 1082 / 2048, capHeight: 1456 / 2048 },
  "NotoSerif-Regular": { ascent: 1.069, descent: 0.293, xHeight: 0.536, capHeight: 0.714 },
  "NotoSerif-Bold": { ascent: 1.069, descent: 0.293, xHeight: 0.536, capHeight: 0.714 },
  "NotoSerifDisplay-Medium": { ascent: 1.069, descent: 0.293, xHeight: 0.536, capHeight: 0.714 },
  "NotoSerifDisplay-Light": { ascent: 1.069, descent: 0.293, xHeight: 0.536, capHeight: 0.714 },
  "FiraSansCondensed-ExtraBold": { ascent: 0.935, descent: 0.265, xHeight: 0.533, capHeight: 0.695 },
  "FiraSans-Light": { ascent: 0.935, descent: 0.265, xHeight: 0.523, capHeight: 0.685 },
  // Studio (Inter text, JetBrains Mono labels; metrics read from the bundled TTFs by optical.test.ts)
  "Inter-Regular": { ascent: 0.969, descent: 0.241, xHeight: 0.546, capHeight: 0.728 },
  "Inter-Medium": { ascent: 0.969, descent: 0.241, xHeight: 0.546, capHeight: 0.728 },
  "Inter-SemiBold": { ascent: 0.969, descent: 0.241, xHeight: 0.546, capHeight: 0.728 },
  "Inter-Bold": { ascent: 0.969, descent: 0.241, xHeight: 0.546, capHeight: 0.728 },
  "JetBrainsMono-Medium": { ascent: 1.02, descent: 0.3, xHeight: 0.55, capHeight: 0.73 },
};

export const metricsOf = (face: string): FaceMetrics => FACE_METRICS[face] ?? FACE_METRICS.system!;

/** dp the optical centre of a text line sits below the middle of its line box (x-height band, or cap band for caps). */
export function opticalDrop(face: string, size: number, caps = false): number {
  const m = metricsOf(face);
  return ((m.ascent - m.descent - (caps ? m.capHeight : m.xHeight)) / 2) * size;
}

/** Distance (dp, + = down) to move an icon centred in a row so it meets the optical centre of the text next to it. */
export const iconShift = (face: string, size: number, caps = false): number =>
  Math.round(opticalDrop(face, size, caps) * 4) / 4;

/** Minimal theme shape (keeps this model free of React Native). */
export interface TypeTheme {
  font: { face: Record<string, string>; case?: { title?: string } };
  type: { phone: Record<string, number> };
}

/** Face of a type role, as typeRole() picks it: titles use the display face, the rest the face of the weight. */
export const roleFace = (t: TypeTheme, role: string, weight = "regular"): string =>
  (role === "title" ? t.font.face.display : t.font.face[weight]) ?? "system";

/** Icon shift for an icon next to text of `role` / `weight` in theme `t` (titles in a caps theme centre on caps). */
export const iconShiftFor = (t: TypeTheme, role: string, weight = "regular"): number =>
  iconShift(roleFace(t, role, weight), t.type.phone[role] ?? 0, role === "title" && t.font.case?.title === "uppercase");
