// Colleagues by their display name ("Nadine"), never by the e-mail's local part ("Booth" from booth@demo.test).
// Reads the cached team list (GET /api/sync/team-members, kept per event by the conversation screens); falls back to
// the login label's person part. Pure part (colleagueName) is unit-tested in names.test.ts.
import { useEffect, useMemo, useState } from "react";
import { useSession } from "../session";
import { cachedTeamMembers, refreshTeamMembers } from "../conversation/service";
import type { TeamMember } from "../conversation/model";
import { colleagueName } from "./names-model";

export { colleagueFullName, colleagueName } from "./names-model";

export function useTeamCache(): TeamMember[] {
  const s = useSession();
  const [members, setMembers] = useState<TeamMember[]>([]);
  useEffect(() => {
    if (!s.local || !s.eventId) return;
    let live = true;
    void cachedTeamMembers(s.local, s.eventId).then((v) => live && v.members.length && setMembers(v.members));
    // the owner card needs the colleague's own number even on a fresh sign-in (nothing cached yet)
    void refreshTeamMembers(s.local, s.apiBase, s.eventId).then(
      (v) => live && v.members.length && setMembers(v.members),
    );
    return () => {
      live = false;
    };
  }, [s.local, s.apiBase, s.eventId]);
  return members;
}

export function useColleagueName() {
  const members = useTeamCache();
  return useMemo(
    () => (userId: string | null | undefined, label: string | null | undefined) =>
      colleagueName(members, userId, label),
    [members],
  );
}
