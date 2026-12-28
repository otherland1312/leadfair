/** Mask an e-mail or phone for lists and DSAR hints: m***@example.org, +49 *** 67 */
export function maskSubject(v: string): string {
  const s = v.trim();
  const at = s.indexOf("@");
  if (at > 0) return `${s[0]}***${s.slice(at)}`.slice(0, 80);
  const digits = s.replace(/\D/g, "");
  return digits.length > 4 ? `***${digits.slice(-2)}` : "***";
}
