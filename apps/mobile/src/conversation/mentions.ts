// @relation(US-246, scope=range_start)
// @mentions in the composer (pure; unit-tested in mentions.test.ts): typing "@" (then letters) opens
// the event team picker; a pick writes "@Name " into the text and remembers the colleague's id; the note carries
// the ids whose "@Name" is still in the text when it is sent (deleting the name drops the mention).
export interface Mentionable {
  id: string;
  name: string;
}
// @relation(US-246, scope=range_end)

/** The partial name after a trailing "@" (null = no picker). */
export function mentionQuery(text: string): string | null {
  const m = /(^|\s)@([^\s@]{0,30})$/.exec(text);
  return m ? m[2]! : null;
}

/** Colleagues matching the partial name (first name or any word starts with it), at most 8. */
export function mentionCandidates(all: readonly Mentionable[], q: string): Mentionable[] {
  const s = q.toLocaleLowerCase();
  return all
    .filter(
      (m) =>
        !s ||
        m.name
          .toLocaleLowerCase()
          .split(/\s+/)
          .some((w) => w.startsWith(s)) ||
        m.name.toLocaleLowerCase().startsWith(s),
    )
    .slice(0, 8);
}

/** Replace the trailing "@partial" with "@Name ". */
export function insertMention(text: string, name: string): string {
  return text.replace(/(^|\s)@([^\s@]{0,30})$/, (_all, pre: string) => `${pre}@${name} `);
}

/** The ids of picked colleagues whose "@Name" is still in the text (no duplicates). */
export function mentionIdsIn(text: string, picked: readonly Mentionable[]): string[] {
  return [...new Set(picked.filter((m) => text.includes(`@${m.name}`)).map((m) => m.id))];
}
