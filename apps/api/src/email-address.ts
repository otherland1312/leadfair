// An e-mail address within RFC 5321 limits: local part <= 64, address <= 254 (Schemathesis
// found /v1 accepting addresses its format check calls invalid; the console routes use the same schema).
import { z } from "zod";

export const EmailAddress = (msg?: string) =>
  z
    .email(msg ? { error: msg } : undefined)
    .max(254)
    .refine((v) => v.indexOf("@") <= 64, "the part before @ is at most 64 characters");
