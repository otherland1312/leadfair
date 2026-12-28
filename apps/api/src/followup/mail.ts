// Mail provider seam (SPEC-23): lives in apps/api/src/mail/ (relay adapter, DKIM, sending domains).
// This module re-exports it for older imports.
export {
  buildMime,
  EuMailProviderStub,
  makeMailProvider,
  MailProviderError,
  MemoryMailProvider,
  SmtpProvider,
  SmtpRelayProvider,
  type MailAttachment,
  type MailMessage,
  type MailProvider,
} from "../mail/provider.ts";
