// Pure, node-tested in names.test.ts: a colleague's name from the cached team list.
import { personLabel, type TeamMember } from "../conversation/model.ts";

export function colleagueName(
  members: readonly Pick<TeamMember, "userId" | "displayName" | "label">[],
  userId: string | null | undefined,
  label: string | null | undefined,
): string | null {
  const m = userId
    ? members.find((x) => x.userId === userId)
    : label
      ? members.find((x) => x.label === label)
      : undefined;
  const dn = m?.displayName?.trim();
  if (dn) return dn.split(/\s+/)[0]!;
  return personLabel(label ?? m?.label ?? null);
}

/** The full display name (the owner card: "Call Nadine Kraft"), or the person part of the login label. */
export function colleagueFullName(
  members: readonly Pick<TeamMember, "userId" | "displayName" | "label">[],
  userId: string | null | undefined,
  label: string | null | undefined,
): string | null {
  const m = userId ? members.find((x) => x.userId === userId) : undefined;
  return m?.displayName?.trim() || personLabel(label ?? m?.label ?? null);
}
