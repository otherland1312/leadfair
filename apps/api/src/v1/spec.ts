// The OpenAPI document without a running server (docs build, contract tests): the operation
// registry is built with inert dependencies; only the definitions are read, no handler runs.
import { buildOpenApi } from "./openapi.ts";
import { API_VERSION, tokenOperation, v1Operations } from "./index.ts";
import type { V1Deps } from "./shared.ts";

export function offlineSpec() {
  const ops = v1Operations({} as V1Deps, {
    tokenOp: tokenOperation(async () => {
      throw new Error("offline spec");
    }),
    spec: () => null,
  });
  return buildOpenApi(ops, { version: API_VERSION });
}
