// The LeadFair logo (docs/design/brand.md) as inline SVG: mark or lockup (wordmark as outlines, no font).
// Colours come from the theme's logo roles (styles.css .logo-*): brand navy + saffron on light themes,
// single-colour white on dark ones, so it follows data-theme and the OS setting without JavaScript.
import {
  BRACKETS,
  BRACKET_STROKE,
  CARD_ACCENT,
  CARD_INK,
  CARD_TRANSFORM,
  LOCKUP_WIDTH,
  MARK_SIZE,
  WORDMARK,
} from "@leadfair/design-tokens/brand";

export function Logo({
  kind = "lockup",
  label,
  className,
}: {
  kind?: "mark" | "lockup";
  label: string;
  className?: string;
}) {
  const w = kind === "lockup" ? LOCKUP_WIDTH : MARK_SIZE;
  return (
    <svg
      className={`logo logo-${kind} ${className ?? ""}`}
      viewBox={`0 0 ${w} ${MARK_SIZE}`}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      focusable="false"
    >
      <path
        className="logo-stroke"
        d={BRACKETS}
        fill="none"
        strokeWidth={BRACKET_STROKE}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <g transform={CARD_TRANSFORM}>
        <path className="logo-ink" d={CARD_INK} />
        <path className="logo-accent" d={CARD_ACCENT} />
      </g>
      {kind === "lockup" ? <path className="logo-ink" d={WORDMARK.d} /> : null}
    </svg>
  );
}
