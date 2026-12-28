// The CRM connectors this server ships with. Each connector package exports one definition
// (templates, rate limits, OAuth, login hosts, deep links); the API looks connectors up by kind and
// has no CRM-specific branches. A new CRM is one package plus one line here.
import { connectorRegistry, type ConnectorDefinition, type ConnectorRegistry } from "@leadfair/connector-sdk";
import { hubspot } from "@leadfair/connector-hubspot";
import { salesforce } from "@leadfair/connector-salesforce";

export const BUILT_IN_CONNECTORS: readonly ConnectorDefinition[] = [hubspot, salesforce];

/** Registers the built-in connectors once (the process-wide registry is shared by server, worker and tests). */
export function builtInConnectors(registry: ConnectorRegistry = connectorRegistry): ConnectorRegistry {
  for (const def of BUILT_IN_CONNECTORS) if (!registry.has(def.kind)) registry.register(def);
  return registry;
}

/** Display name for messages ("the CRM" for an unknown kind). */
export const crmDisplayName = (kind: string, registry: ConnectorRegistry = builtInConnectors()) =>
  registry.get(kind)?.displayName ?? "the CRM";
