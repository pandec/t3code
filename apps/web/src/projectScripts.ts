import {
  SCRIPT_RUN_COMMAND_PATTERN,
  type KeybindingCommand,
  type ProjectId,
  type ProjectScript,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Schema from "effect/Schema";

export {
  buildProjectScript,
  nextProjectScriptId,
  normalizeProjectSetupScript,
  primaryProjectScript,
  releaseClaimedRoles,
  type ProjectScriptInput,
} from "@t3tools/shared/projectScripts";

const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

export function commandForProjectScript(scriptId: string): KeybindingCommand | null {
  const command = `script.${scriptId}.run`;
  return isScriptRunCommand(command) ? command : null;
}

export function projectScriptIdFromCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!isScriptRunCommand(trimmed)) {
    return null;
  }
  const [prefix, , suffix] = SCRIPT_RUN_COMMAND_PATTERN.parts;
  return trimmed.slice(prefix.literal.length, -suffix.literal.length);
}

/** Shortcuts are keyed by script id per environment, so new ids must avoid every project's. */
export function projectScriptIdsInEnvironment(
  settings: UnifiedSettings,
  environmentProjects: ReadonlyArray<{ id: ProjectId; scripts: readonly ProjectScript[] }>,
): string[] {
  return [
    ...settings.defaultProjectScripts,
    ...Object.values(settings.projectSettingsOverrides).flatMap(
      (entry) => entry.defaultProjectScripts ?? [],
    ),
    ...environmentProjects.flatMap((project) => resolveProjectScripts(settings, project)),
  ].map((script) => script.id);
}
