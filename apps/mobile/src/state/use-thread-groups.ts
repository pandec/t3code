import { useEffect, useMemo, useRef } from "react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  customThreadGroupsMode,
  mergeThreadGroups,
  retryThreadGroupSync,
  threadGroupsSyncSignature,
  visibleThreadGroups,
} from "@t3tools/shared/threadGroups";
import { threadGroupReplicationTargets } from "../lib/threadGroupSync";
import { useEnvironments } from "./environments";
import { serverEnvironment } from "./server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

/** Connected clients bridge the catalog between servers; thread membership stays with its owner. */
export function useThreadGroups() {
  const { environments } = useEnvironments();
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const targets = useMemo(
    () => threadGroupReplicationTargets(environments, writable),
    [environments, writable],
  );
  const catalog = useMemo(
    () =>
      mergeThreadGroups(
        ...environments.flatMap((environment) =>
          environment.serverConfig ? [environment.serverConfig.settings.threadGroups] : [],
        ),
      ),
    [environments],
  );
  const { active, switchedOff } = customThreadGroupsMode(
    environments.map((environment) => environment.serverConfig ?? undefined),
  );
  const groups = useMemo(() => (active ? visibleThreadGroups(catalog) : []), [active, catalog]);
  const inFlight = useRef(
    new Map<EnvironmentId, { signature: string; controller: AbortController }>(),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts in-flight catalog writes on unmount
  useEffect(() => {
    const pending = inFlight.current;
    return () => {
      for (const entry of pending.values()) entry.controller.abort();
      pending.clear();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replicates the merged group catalog to connected servers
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
        // The grant can drop between scheduling and a retry; stop without writing.
        if (!readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope)) return true;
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
  return { groups, switchedOff };
}
