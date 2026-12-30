// @relation(REQ-F-102, scope=range_start)
// Identity personal-data inventory entries (0730), merged into privacy/pii.ts (SPEC-24). All staff data:
// workspace members and their sign-in records, never a visitor's.
export const IDENTITY_PII_PLAN: Record<string, { class: "staff" | "none" | "pseudonymous"; how: string }> = {
  auth_session: {
    class: "staff",
    how: "sign-in sessions (identity, e-mail, device id, times); revoked on sign-out, expire with the event window + 2 days (phone) or 12 h (console)",
  },
  invite: {
    class: "staff",
    how: "invite links per member (e-mail, event, language, use count); kept as access evidence while the workspace exists",
  },
  join_code: { class: "none", how: "join QR of the day per event (hash, validity, use count)" },
  sign_in_link: { class: "staff", how: "one-time sign-in links (e-mail, times), 15 minutes valid" },
  user_mfa: { class: "staff", how: "sealed TOTP secret of an e-mail-link identity" },
  member_offboarding: { class: "staff", how: "removed member's role for the 24 h upload grace of their phones" },
};
// @relation(REQ-F-102, scope=range_end)
