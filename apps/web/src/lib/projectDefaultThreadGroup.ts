import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  customThreadGroupsActive,
  defaultThreadGroupId,
  mergeThreadGroups,
} from "@t3tools/shared/threadGroups";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";

/** The group new threads in this project start in, checked against every connected catalog. */
export function readProjectDefaultThreadGroupId(projectRef: ScopedProjectRef): string | null {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const settings = configs.get(projectRef.environmentId)?.settings;
  if (settings === undefined || !customThreadGroupsActive(settings)) return null;
  return defaultThreadGroupId(
    resolveProjectSettings(settings, projectRef.projectId).settings,
    mergeThreadGroups(...[...configs.values()].map((config) => config.settings.threadGroups)),
  );
}
