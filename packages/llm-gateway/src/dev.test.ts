import { test } from "node:test";
import assert from "node:assert/strict";
import * as main from "./index.ts";
import * as dev from "./dev.ts";

test("the Claude Code CLI route is only on the ./dev entry point", () => {
  assert.equal("ClaudeCodeProvider" in main, false);
  assert.equal(typeof dev.ClaudeCodeProvider, "function");
});
