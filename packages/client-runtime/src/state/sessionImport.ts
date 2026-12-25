import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

export function createSessionImportEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    candidates: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:session-import:candidates",
      tag: WS_METHODS.sessionImportListCandidates,
    }),
    importSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-import:import",
      tag: WS_METHODS.sessionImportImport,
    }),
    /** One uncached ref page, so the import dialog sees worktrees created outside T3. */
    listRefs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-import:list-refs",
      tag: WS_METHODS.vcsListRefs,
    }),
    forkThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-import:fork-thread",
      tag: WS_METHODS.sessionImportForkThread,
    }),
  };
}
