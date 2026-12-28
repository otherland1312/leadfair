// Form fields: visible label, hint, error with icon; ids wired for screen readers.
import {
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { Icon } from "./icons.tsx";

export function Field({
  label,
  hint,
  error,
  children,
  id,
}: {
  label: string;
  hint?: string | null;
  error?: string | null;
  children: (p: { id: string; describedBy?: string; invalid: boolean }) => ReactNode;
  id?: string;
}) {
  const auto = useId();
  const fid = id ?? auto;
  const desc = [hint ? `${fid}-h` : null, error ? `${fid}-e` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`field ${error ? "field-error" : ""}`}>
      <label htmlFor={fid}>{label}</label>
      {children({ id: fid, describedBy: desc, invalid: Boolean(error) })}
      {hint && (
        <p id={`${fid}-h`} className="hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${fid}-e`} className="error-text">
          <Icon name="warn" size="sm" /> {error}
        </p>
      )}
    </div>
  );
}
export function TextInput({
  label,
  hint,
  error,
  ...rest
}: { label: string; hint?: string | null; error?: string | null } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <Field label={label} hint={hint} error={error}>
      {(f) => (
        <input
          {...rest}
          id={f.id}
          aria-describedby={f.describedBy}
          aria-invalid={f.invalid || undefined}
          className="input"
        />
      )}
    </Field>
  );
}
export function TextArea({
  label,
  hint,
  error,
  ...rest
}: { label: string; hint?: string | null; error?: string | null } & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <Field label={label} hint={hint} error={error}>
      {(f) => (
        <textarea
          {...rest}
          id={f.id}
          aria-describedby={f.describedBy}
          aria-invalid={f.invalid || undefined}
          className="input textarea"
        />
      )}
    </Field>
  );
}
export function Select({
  label,
  hint,
  options,
  ...rest
}: {
  label: string;
  hint?: string | null;
  options: { value: string; label: string }[];
} & SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <Field label={label} hint={hint}>
      {(f) => (
        <select {...rest} id={f.id} aria-describedby={f.describedBy} className="input select">
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}
export function Check({ label, ...rest }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className="check">
      <input type="checkbox" id={id} {...rest} />
      <label htmlFor={id}>{label}</label>
    </div>
  );
}
