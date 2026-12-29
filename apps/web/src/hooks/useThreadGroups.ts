import { randomUUID } from "~/lib/utils";
import { useEffect, useRef } from "react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";
import {
  canSyncThreadGroups,
  customThreadGroupsMode,
  mergeThreadGroups,
  retryThreadGroupSync,
  threadGroupsSyncSignature,
  nextThreadGroupRevision,
  visibleThreadGroups,
} from "@t3tools/shared/threadGroups";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

/** `setColor` changes the color, null clears it, and without it the color stays. */
export type ThreadGroupEdit = Omit<CustomThreadGroup, "revision"> & {
  readonly setColor?: string | null;
};

type Target = ReturnType<typeof useThreadGroupCatalog>["targets"][number];
const keepsColor = (environment: Target) =>
  environment.serverConfig?.environment.capabilities.threadGroupColor === true;

/** Merged group catalog across environments, read-only. Mount `useThreadGroups`
 * exactly once in ThreadGroupsDialogHost for replication; other readers use this. */
export function useThreadGroupCatalog() {
  const { environments } = useEnvironments();
  const capableTargets = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      canSyncThreadGroups(environment.serverConfig?.environment.capabilities),
  );
  // Every environment's catalog is a merge source; only `settings:write` grants
  // make an environment an edit or replication target.
  const writableIds = useEnvironmentsWithScope(capableTargets, AuthSettingsWriteScope);
  const targets = capableTargets.filter((environment) =>
    writableIds.has(environment.environmentId),
  );
  const catalog = mergeThreadGroups(
    ...environments.flatMap((environment) =>
      environment.serverConfig ? [environment.serverConfig.settings.threadGroups] : [],
    ),
  );
  const { active, switchedOff } = customThreadGroupsMode(
    environments.map((environment) => environment.serverConfig ?? undefined),
  );
  const groups = active ? visibleThreadGroups(catalog) : [];
  return { catalog, groups, targets, active, switchedOff, canEdit: active && targets.length > 0 };
}

/** Connected clients bridge the catalog between servers; thread membership stays with its owner. */
export function useThreadGroups() {
  const { catalog, groups, targets, active, canEdit } = useThreadGroupCatalog();
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, "thread groups update");
  const inFlight = useRef(
    new Map<EnvironmentId, { signature: string; controller: AbortController }>(),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts in-flight syncs on unmount
  useEffect(() => {
    const pending = inFlight.current;
    return () => {
      for (const entry of pending.values()) entry.controller.abort();
      pending.clear();
    };
  }, []);
  const latest = useRef(catalog);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- folds catalog echoes into the write baseline
  useEffect(() => {
    latest.current = mergeThreadGroups(latest.current, catalog);
  }, [catalog]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs thread groups to connected environments
  useEffect(() => {
    const signature = JSON.stringify(catalog);
    const connected = new Set(targets.map((environment) => environment.environmentId));
    for (const [id, entry] of inFlight.current) {
      if (!connected.has(id) || entry.signature !== signature) {
        entry.controller.abort();
        inFlight.current.delete(id);
      }
    }
    for (const environment of targets) {
      const capabilities = environment.serverConfig?.environment.capabilities;
      if (
        threadGroupsSyncSignature(
          mergeThreadGroups(environment.serverConfig?.settings.threadGroups ?? []),
          capabilities,
        ) === threadGroupsSyncSignature(catalog, capabilities)
      )
        continue;
      if (inFlight.current.get(environment.environmentId)?.signature === signature) continue;
      const pending = { signature, controller: new AbortController() };
      inFlight.current.set(environment.environmentId, pending);
      void retryThreadGroupSync(async () => {
        const result = await persist({
          environmentId: environment.environmentId,
          input: { patch: { threadGroups: catalog } },
        });
        return result._tag === "Success";
      }, pending.controller.signal).then(() => {
        if (inFlight.current.get(environment.environmentId) === pending)
          inFlight.current.delete(environment.environmentId);
      });
    }
  }, [catalog, targets, persist]);
  const update = async (entries: ReadonlyArray<ThreadGroupEdit>) => {
    const revision = nextThreadGroupRevision(
      mergeThreadGroups(latest.current, catalog),
      Date.now(),
      randomUUID(),
    );
    const patch = entries.map(({ setColor, ...entry }) => ({
      ...entry,
      revision,
      ...(setColor === undefined ? {} : { color: { value: setColor, revision } }),
    }));
    const setsColor = entries.some((entry) => entry.setColor !== undefined);
    latest.current = mergeThreadGroups(latest.current, patch);
    const results = await Promise.all(
      targets.map((environment) =>
        save({
          environmentId: environment.environmentId,
          input: { patch: { threadGroups: patch } },
        }),
      ),
    );
    // A server that cannot store colors also accepts the write, but drops the color.
    const success = results.some(
      (result, index) => result._tag === "Success" && (!setsColor || keepsColor(targets[index]!)),
    );
    if (success) latest.current = mergeThreadGroups(latest.current, patch);
    return success;
  };
  // Colors reach the other servers once they update; at least one must be able to keep an edit.
  const canEditColor = canEdit && targets.some(keepsColor);
  return { groups, update, active, canEdit, canEditColor };
}
