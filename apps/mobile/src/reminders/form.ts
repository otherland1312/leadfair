// Lead form draft rules: the form keeps a draft per contact field and a set of fields the
// user changed (`dirty`). Untouched fields always show the live row (a server read, a colleague's or the
// console's correction arriving while the form is open); only dirty fields that differ from the row are written,
// so a tap-and-blur never stamps an empty draft as a user edit over a server value. Pure: form.test.ts.
type Fields = Record<string, string | null | undefined>;

/** The draft with every non-dirty field replaced by the live row's value. */
export function mergeDraft<T extends Fields>(draft: T, live: Fields, dirty: ReadonlySet<string>): T {
  const out: Fields = { ...draft };
  for (const k of new Set([...Object.keys(draft), ...Object.keys(live)])) if (!dirty.has(k)) out[k] = live[k] ?? "";
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as T;
}

/** The patch to write: dirty fields whose draft differs from the live row. */
export function fieldsToSave(draft: Fields, live: Fields, dirty: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of dirty) if ((draft[k] ?? "") !== (live[k] ?? "")) out[k] = draft[k] ?? "";
  return out;
}

// @relation(US-213-AC2, scope=range_start)
// ----------------------------------------------------------------: keyboards match field types
type ContactKey =
  "firstName" | "lastName" | "company" | "email" | "jobTitle" | "phone" | "mobile" | "website" | "city" | "country";
// @relation(US-213-AC2, scope=range_end)
export type FieldDef = { key: ContactKey; keyboard?: "email-address" | "phone-pad" | "url"; caps?: "none" | "words" };
// @relation(US-213, scope=range_start)
/** name, company and e-mail first; the rest folded under "More fields". */
export const MAIN_FIELDS: FieldDef[] = [
  { key: "firstName", caps: "words" },
  { key: "lastName", caps: "words" },
  { key: "company", caps: "words" },
  { key: "email", keyboard: "email-address", caps: "none" },
];
// @relation(US-213, scope=range_end)
export const MORE_FIELDS: FieldDef[] = [
  { key: "jobTitle" },
  { key: "phone", keyboard: "phone-pad" },
  { key: "mobile", keyboard: "phone-pad" },
  { key: "website", keyboard: "url", caps: "none" },
  { key: "city", caps: "words" },
  { key: "country", caps: "words" },
];
/** the keyboard of a question's text input: numbers get the number pad */
export const questionKeyboard = (type: string): "numeric" | undefined => (type === "number" ? "numeric" : undefined);
