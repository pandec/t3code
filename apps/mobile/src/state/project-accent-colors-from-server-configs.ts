import type { ProjectAccentColorMap } from "@t3tools/client-runtime/state/project-accent-colors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

/**
 * Reuses the server-config SQLite cache, which survives disconnects and is cleared when the
 * environment leaves the catalog, instead of keeping a second storage copy of accent colors.
 */
export function projectAccentColorsFromServerConfigs(
  serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>,
): ReadonlyMap<EnvironmentId, ProjectAccentColorMap> {
  return new Map(
    [...serverConfigs].map(
      ([environmentId, serverConfig]) =>
        [environmentId, serverConfig.settings.projectAccentColors] as const,
    ),
  );
}
