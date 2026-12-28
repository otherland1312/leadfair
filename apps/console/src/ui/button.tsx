// Button (button.md): primary / secondary / ghost / danger; a blocked button explains itself (K10).
import { useId, type ButtonHTMLAttributes } from "react";
import { Icon, type IconName } from "./icons.tsx";

type Variant = "primary" | "secondary" | "ghost" | "danger";
export function Button({
  variant = "secondary",
  icon,
  busy,
  reason,
  children,
  className,
  disabled,
  onClick,
  ...rest
}: {
  variant?: Variant;
  icon?: IconName;
  busy?: boolean;
  reason?: string | null;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  const id = useId();
  const blocked = Boolean(disabled || busy);
  return (
    <span className="btn-wrap">
      <button
        {...rest}
        className={`btn btn-${variant} ${className ?? ""}`}
        aria-disabled={blocked || undefined}
        aria-busy={busy || undefined}
        aria-describedby={reason && blocked ? `${id}-r` : rest["aria-describedby"]}
        onClick={(e) => {
          if (blocked) {
            e.preventDefault();
            return;
          }
          onClick?.(e);
        }}
      >
        {icon && <Icon name={icon} />}
        <span>{children}</span>
      </button>
      {reason && blocked && (
        <span id={`${id}-r`} className="btn-reason">
          {reason}
        </span>
      )}
    </span>
  );
}
