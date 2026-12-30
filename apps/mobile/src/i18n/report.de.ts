// @relation(US-352, scope=file)
// Namensraum "report" (Management-Bericht und Kosten pro Lead). Gleiche Schlüssel wie report.en.ts.
import type { reportEn } from "./report.en.ts";

export const reportDe: Record<keyof typeof reportEn, string> = {};
