// What the phone already knows about a conversation it opens from the hint or the picker before the team
// view has synced it (the lookup answered first). Kept in memory only: the conversation screen never takes
// header text from a link (a crafted `leadfair://conversation/<id>?owner=…` could show forged text).
export interface KnownConversation {
  personName: string | null;
  ownerLabel: string | null;
  topic: string | null;
  capturedAt: string | null;
}

const known = new Map<string, KnownConversation>();

export function rememberConversation(id: string, c: KnownConversation): void {
  known.set(id, c);
  if (known.size > 50) known.delete(known.keys().next().value!);
}

export function knownConversation(id: string): KnownConversation | undefined {
  return known.get(id);
}

/** Conversation ids are UUIDs; anything else from a link is refused before it reaches a query. */
export const isConversationId = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
