// Datasheet text shared by the dataset generators (synthetic dev sets and the held-out set).
import { RESERVED, fictionalReason } from "./fictional-phones.ts";

export const LICENCE =
  "CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) for the card images and labels; " +
  "the generator code is AGPL-3.0-only like the rest of the repository";

export const LEGAL_BASIS =
  "synthetic data, no personal data: fictional names and companies; every e-mail and web domain uses " +
  "the reserved .example TLD (RFC 2606, RFC 6761), so no address resolves; phone numbers come from " +
  "regulator ranges for fiction where a country has them, otherwise from leading digits that no " +
  "national numbering plan allocates (see phone_sources)";

/** Where the phone numbers of a dataset come from, one line per rule actually used. */
export function phoneSources(e164s: string[]): string[] {
  const used = new Set<string>();
  for (const n of e164s) {
    const why = fictionalReason(n);
    if (!why) throw new Error(`phone ${n} is not fictional`);
    const cc = why.split(" ")[0]!;
    if (why.startsWith("NANP")) used.add(RESERVED.US!.source);
    else if (why.includes("reserved")) used.add(`${cc}: ${RESERVED[cc as keyof typeof RESERVED]!.source}`);
    else used.add("unallocated");
  }
  const out = [...used].filter((u) => u !== "unallocated").sort();
  if (used.has("unallocated")) {
    out.push(
      "other countries (no regulator range found): leading digits outside every allocated range of the " +
        "national numbering plan according to the libphonenumber-js 1.13.15 metadata; the number has the " +
        "usual length and is not assigned to any line (eval/src/generate/fictional-phones.ts)",
    );
  }
  return out;
}
