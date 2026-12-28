// The answer of a console route behind /v1 (console.ts), unchanged: the console's JSON.
import { z } from "zod";

export const ConsoleResult = z.unknown().describe("the console route's answer (JSON), unchanged");
