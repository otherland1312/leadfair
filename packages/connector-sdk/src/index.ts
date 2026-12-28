// Connector SDK: every CRM implements `CrmConnector` (types.ts) and exports a `ConnectorDefinition`
// (registry.ts). The sync logic (matching, complement-only merge, idempotent step journal) lives here
// once, not per connector (SPEC-11, SPEC-12).
export {
  ConnectorError,
  MappingError,
  redactText,
  type ConnectorErrorOptions,
  type CrmErrorDetail,
  type DuplicateHint,
} from "./errors.ts";
export * from "./types.ts";
export * from "./ratelimit.ts";
export * from "./http.ts";
export * from "./mapping.ts";
export * as er from "./er.ts";
export {
  band,
  scorePerson,
  scoreOrg,
  explain,
  blockingKeys,
  DEFAULT_THRESHOLDS,
  type Band,
  type MatchScore,
  type Contribution,
  type PersonKeys,
  type OrgKeys,
} from "./er.ts";
export * from "./sync.ts";
export * from "./registry.ts";
export { FakeCrm, FAKE_TEMPLATE, type FaultFn, type FaultPoint } from "./fake.ts";
