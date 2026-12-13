// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous ~/ expansion with no Effect context to yield Path from
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Spawned processes lack shell expansion and would treat literal ~/ paths as relative.
export function expandHomePath(value: string, home: string): string {
  if (!value) return value;
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return NodePath.join(home, value.slice(2));
  }
  return value;
}

/**
 * Whether `value` currently resolves to a directory.
 *
 * Used before reusing a persisted working directory: a worktree can be removed
 * between sessions, and spawning a provider in a directory that no longer
 * exists fails at process start rather than surfacing a usable error.
 */
export function isExistingDirectory(value: string): boolean {
  return NodeFS.statSync(value, { throwIfNoEntry: false })?.isDirectory() === true;
}

const HOME_PATH_VARIABLES = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME"]);

export function expandHomeVariable(name: string, value: string, home: string): string {
  return HOME_PATH_VARIABLES.has(name) ? expandHomePath(value, home) : value;
}
