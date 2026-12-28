import { tokens } from "@leadfair/design-tokens";
// Icons (inline SVG, 20 px grid, currentColor; one family and stroke, XG-VA-4).
const PATHS: Record<string, string> = {
  check: "M5 10.5l3.5 3.5L15 7",
  clock: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm0 3v4l3 2",
  warn: "M10 3l8 14H2L10 3zm0 5v4m0 2.5v.5",
  sync: "M4 10a6 6 0 0 1 10.5-4L16 7.5M16 3.5v4h-4M16 10a6 6 0 0 1-10.5 4L4 12.5M4 16.5v-4h4",
  setup: "M3 6h8m4 0h2M3 14h2m4 0h8M11 4v4M7 12v4",
  calendar: "M4 5h12v12H4zM4 9h12M8 3v4m4-4v4",
  list: "M7 5h10M7 10h10M7 15h10M3 5h.5M3 10h.5M3 15h.5",
  eye: "M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10zm8-2a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
  chart: "M4 16V9m4 7V5m4 11v-5m4 5V7",
  download: "M10 3v10m-4-4l4 4 4-4M4 17h12",
  gear: "M10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm0-4v2m0 10v2m7-7h-2M5 10H3m11.9-4.9l-1.4 1.4M6.5 13.5l-1.4 1.4m0-9.8l1.4 1.4m7 7l1.4 1.4",
  team: "M7 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm-5 8c0-3 2.2-5 5-5s5 2 5 5m1-8a2.5 2.5 0 1 0 0-5m2 13c0-2-1-4-3-4.5",
  card: "M3 5h14v10H3zM3 8h14",
  shield: "M10 2l7 3v5c0 4-3 7-7 8-4-1-7-4-7-8V5l7-3z",
  arrow: "M8 5l5 5-5 5",
  back: "M12 5l-5 5 5 5",
  x: "M5 5l10 10M15 5L5 15",
  plus: "M10 4v12M4 10h12",
  up: "M5 12l5-5 5 5",
  down: "M5 8l5 5 5-5",
  phone: "M7 2h6v16H7zM9.5 15h1",
  mail: "M3 5h14v10H3zM3 5l7 6 7-6",
  dot: "M10 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
  pause: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM8.5 7.5v5m3-5v5",
  flag: "M5 17V3m0 1h9l-2 3.5 2 3.5H5",
  school: "M2 8l8-4 8 4-8 4-8-4zm3 1.5V14c1.5 1.5 3 2 5 2s3.5-.5 5-2V9.5",
  news: "M4 4h10v12H5a1 1 0 0 1-1-1V4zm10 3h2v8a1 1 0 0 1-2 0M7 7h4M7 10h4M7 13h2",
  more: "M5 10h.5m4.25 0h.5m4.25 0h.5",
};
export type IconName = keyof typeof PATHS;
export type IconSize = keyof typeof tokens.icon;
/** `size` is a token name (xs 14 · sm 16 · md 20 · lg 28 · xl 32); a number is accepted for old call sites. */
export function Icon({ name, size: s = "md" }: { name: keyof typeof PATHS; size?: IconSize | number }) {
  const size = typeof s === "number" ? s : tokens.icon[s];
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        d={PATHS[name]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
