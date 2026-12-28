// "The visitor screen was given back without an answer", kept for this app session. The record of it
// travels as `purposes.marketing_email.given = null` (record.ts), but a contract 1.1 server strips
// `purposes`, and its echo would erase the staff hint seconds later; this in-memory mark keeps the neutral
// staff state until an answer is recorded or the app restarts.
const shown = new Set<string>();

export function markShownNoAnswer(leadId: string): void {
  shown.add(leadId);
}

export function wasShownNoAnswer(leadId: string): boolean {
  return shown.has(leadId);
}
