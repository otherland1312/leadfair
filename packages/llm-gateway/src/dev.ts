// Development-only routes. Kept off the main entry point so production code cannot import them by
// accident; the provider itself also refuses to start outside dev and test (devRoutesAllowed).
export { ClaudeCodeProvider, type ClaudeCodeOptions } from "./claude-code.ts";
