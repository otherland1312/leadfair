// @relation(US-209-AC3, scope=file)
// For the type-in form (mounted in app/lead/[id].tsx): once the typed
// e-mail names a person I already talked to at this event, the same return-visit picker as after a scan opens
// ("Continue" discards the typed draft and opens my conversation with the note input focused; "New
// conversation" or closing keeps the draft). One check per draft; offline it uses my own conversations only.
import { useEffect } from "react";
import { useCore } from "../session";
import { useEvent } from "../hooks";
import { useScanConversations } from "./useScanConversations";

export function KnownPersonCheck({ leadId, email }: { leadId: string; email: string | null | undefined }) {
  const { repo, eventId, label } = useCore();
  const { questionnaire } = useEvent(eventId);
  const conv = useScanConversations({
    repo,
    eventId,
    label,
    questionnaire,
    discard: (id) => repo.discard(id),
    onCreated: () => {},
    navigate: "replace",
  });
  const captured = conv.captured;
  useEffect(() => {
    const e = (email ?? "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return;
    // after typing settles (the form saves as you type); the lead row carries the e-mail by then
    const h = setTimeout(() => captured(leadId), 900);
    return () => clearTimeout(h);
  }, [email, leadId, captured]);
  return conv.sheet;
}
