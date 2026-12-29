/**
 * The fork's worktree switch tools over T3's real switch planner and one fake running turn.
 * T3 asks Git whether the target is a checkout; here the case's world decides.
 */
import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadWorktreeSwitch } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  cancelledWorktreeSwitch,
  pendingWorktreeSwitch,
  planWorktreeSwitchSchedule,
  WORKTREE_SWITCH_DETAIL,
} from "../../apps/server/src/orchestration-v2/DeferredWorktreeSwitch.ts";
import { WorktreeSwitchToolkit } from "../../apps/server/src/mcp/toolkits/worktreeSwitch/tools.ts";

export const isWorktreeSwitchTool = (name: string) => name in WorktreeSwitchToolkit.tools;

export type WorktreeSwitchTools = ReturnType<typeof makeWorktreeSwitch>;

export const makeWorktreeSwitch = (thread: {
  readonly driver: "codex" | "claudeAgent";
  readonly worktreePath: string | null;
  readonly branch: string | null;
}) => {
  const now = DateTime.makeUnsafe("2026-01-01T12:00:00.000Z");
  const run = {
    id: RunId.make("run:mcp-tool-use-eval"),
    ordinal: 1,
    status: "running" as const,
    requestedAt: now,
    completedAt: null,
    checkpointId: null,
  };
  let request: OrchestrationV2ThreadWorktreeSwitch | null = null;
  const current = () => ({
    worktreePath: thread.worktreePath,
    branch: thread.branch,
    archivedAt: null,
    deletedAt: null,
    archiveRequest: null,
    worktreeSwitch: request,
  });
  const answer = () => ({ isError: false, text: JSON.stringify({ request }) });
  // The fields an agent sees of T3's OrchestratorMcpFailure.
  const refused = (message: string) => ({
    isError: true,
    text: JSON.stringify({ _tag: "OrchestratorMcpFailure", code: "invalid_request", message }),
  });
  return {
    call: (name: string, path: unknown, isCheckout: (path: string) => boolean) => {
      if (name === "worktree_switch_status") return answer();
      if (name === "cancel_worktree_switch") {
        const pending = pendingWorktreeSwitch(current());
        if (pending !== null)
          request = cancelledWorktreeSwitch(pending, WORKTREE_SWITCH_DETAIL.agent);
        return answer();
      }
      if (typeof path !== "string" || !path.startsWith("/"))
        return refused("Pass an absolute path to an existing worktree.");
      if (!isCheckout(path))
        return refused(
          "The target must be a checkout of this thread's repository, not a subdirectory or another clone.",
        );
      const plan = planWorktreeSwitchSchedule({
        thread: current(),
        runs: [run],
        run,
        driver: ProviderDriverKind.make(thread.driver),
        targetPath: path,
        requestId: CommandId.make("command:mcp-tool-use-eval"),
        now,
      });
      if (plan.type === "reject") return refused(plan.detail);
      request = plan.request;
      return answer();
    },
  };
};
