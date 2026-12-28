import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadWorktreeSwitch } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadWorktreeSwitchScheduler from "../../../orchestration-v2/ThreadWorktreeSwitchScheduler.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** Fork: deferred worktree switch tools for the credential's own thread. */
export const WorktreeSwitchToolResult = Schema.Struct({
  request: Schema.NullOr(OrchestrationV2ThreadWorktreeSwitch),
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ThreadWorktreeSwitchScheduler.ThreadWorktreeSwitchScheduler,
];

const SwitchWorktree = Tool.make("switch_worktree", {
  description:
    "Codex: move this thread to an existing checkout or back to the project root by absolute path. For a new worktree from the root use `t3_worktree_handoff`. From another worktree, create the new one first with `git worktree add`. Finish your response after requesting the switch. The cwd changes only after this turn and its final checkpoint. A later call replaces the target. Failure, interruption, new work, archiving or concurrent checkout changes cancel the move. Check `worktree_switch_status`.",
  parameters: Schema.Struct({
    path: TrimmedNonEmptyString.annotate({
      description: "Absolute path of an existing checkout of this thread's repository.",
    }),
  }),
  success: WorktreeSwitchToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Switch this thread to a worktree after the turn")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CancelWorktreeSwitch = Tool.make("cancel_worktree_switch", {
  description:
    "Cancel this thread's pending worktree switch. Does not undo an already completed move; use switch_worktree with the previous checkout path to move back after the current turn. Returns the current state when there is no pending request.",
  success: WorktreeSwitchToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Cancel worktree switch")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorktreeSwitchStatus = Tool.make("worktree_switch_status", {
  description:
    "Read this thread's latest worktree switch request, including whether it is pending, completed, cancelled, or failed and the reason. Null means no switch has been requested.",
  success: WorktreeSwitchToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get worktree switch status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const WorktreeSwitchToolkit = Toolkit.make(
  SwitchWorktree,
  CancelWorktreeSwitch,
  WorktreeSwitchStatus,
);
