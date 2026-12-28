// Namensraum "push" (US-249, Fernbenachrichtigungen). Gleiche Schlüssel wie push.en.ts.
import type { pushEn } from "./push.en.ts";

export const pushDe: Record<keyof typeof pushEn, string> = {};
