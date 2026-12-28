// PowerSync client schema, generated from the shared table definitions in @leadfair/capture-core
// (the same definitions the headless tests use), so app and tests cannot drift apart. Merged
// with the frozen sync contract of @leadfair/sync-core (docs/sync-contract.md): the conversation
// columns of `leads`, and the tables team_conversations, note_entries, consent_texts.
import { Schema, Table, column } from "@powersync/react-native";
import { TABLES } from "@leadfair/capture-core";
import { deviceTables } from "@leadfair/sync-core";

const tables: Record<string, Table> = {};
for (const t of deviceTables(TABLES)) {
  const cols = Object.fromEntries(t.columns.map((c) => [c.name, c.type === "integer" ? column.integer : column.text]));
  tables[t.name] = new Table(cols, t.localOnly ? { localOnly: true } : {});
}

export const AppSchema = new Schema(tables);
