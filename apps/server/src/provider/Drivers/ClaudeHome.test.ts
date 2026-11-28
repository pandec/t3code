import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  claudeLocalSettingsDirectory,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  makeClaudeHistoryEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeConfigDirPath,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  it.effect("finds the main checkout from a worktree whose name holds a line separator", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-local-" });
      const worktree = path.join(repo, ".claude", "worktrees", "feature\u2028tools");
      const worktreeGitDir = path.join(repo, ".git", "worktrees", "feature\u2028tools");
      yield* fileSystem.makeDirectory(worktree, { recursive: true });
      yield* fileSystem.makeDirectory(worktreeGitDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");

      expect(yield* claudeLocalSettingsDirectory(worktree)).toBe(repo);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  describe("Claude home resolution", () => {
    it.effect("shares continuation for empty and explicit default Claude config directories", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolved = path.resolve(path.join(NodeOS.homedir(), ".claude"));

        expect(yield* resolveClaudeHomePath({ homePath: "" })).toBe(path.resolve(NodeOS.homedir()));
        expect(yield* resolveClaudeConfigDirPath({ homePath: "" })).toBe(resolved);
        // Instance environments remain snapshots when the process environment changes.
        const environment = yield* makeClaudeEnvironment({ homePath: "", shadowHomePath: "" });
        expect(environment).not.toBe(process.env);
        expect(environment).toEqual({ ...process.env });
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude" })).toBe(resolved);
        expect(yield* resolveClaudeHomePath({ homePath: resolved })).toBe(resolved);

        const key = `claude:home:${resolved}`;
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" })).toBe(key);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "~/.claude" })).toBe(key);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: resolved })).toBe(key);
      }),
    );

    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect(yield* resolveClaudeConfigDirPath({ homePath })).toBe(resolved);
        expect(
          (yield* makeClaudeEnvironment({ homePath, shadowHomePath: "" })).CLAUDE_CONFIG_DIR,
        ).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(
          yield* makeClaudeCapabilitiesCacheKey({
            binaryPath: "claude",
            homePath,
            shadowHomePath: "",
          }),
        ).toBe(`claude\0${resolved}\0\0`);
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeConfigDirPath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );
        expect(
          yield* makeClaudeCapabilitiesCacheKey(
            { binaryPath: "claude", homePath: "", shadowHomePath: "" },
            "/repo",
            environment,
          ),
        ).toBe(`claude\0${inherited}\0\0/repo`);

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeConfigDirPath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );

    it.effect("pins history helpers to the same config dir the resolver picks", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const shared = path.resolve(NodeOS.homedir(), ".claude-work");
        const shadow = path.resolve(NodeOS.homedir(), ".claude-t3", "personal");
        const historyConfigDir = (
          config: { readonly homePath: string },
          environment: NodeJS.ProcessEnv,
          cwd?: string,
        ) =>
          makeClaudeHistoryEnvironment(config, environment, cwd).pipe(
            Effect.map((history) => history.CLAUDE_CONFIG_DIR),
          );

        // homePath wins over the shadow dir the CLI runs with; the shadow's
        // `projects` symlink resolves to the same transcripts.
        const shadowed = { homePath: "~/.claude-work", shadowHomePath: "~/.claude-t3/personal" };
        const shadowedEnvironment = yield* makeClaudeEnvironment(shadowed, { HOME: "/home/u" });
        expect(shadowedEnvironment.CLAUDE_CONFIG_DIR).toBe(shadow);
        const shadowedHistory = yield* makeClaudeHistoryEnvironment(shadowed, shadowedEnvironment);
        expect(shadowedHistory).toEqual({ HOME: "/home/u", CLAUDE_CONFIG_DIR: shared });

        // Without homePath, the shadow dir in the instance environment is the config dir.
        const shadowOnly = { homePath: "", shadowHomePath: "~/.claude-t3/personal" };
        const shadowOnlyEnvironment = yield* makeClaudeEnvironment(shadowOnly, {});
        expect(yield* historyConfigDir(shadowOnly, shadowOnlyEnvironment, "/repo")).toBe(shadow);

        // Relative inherited values resolve against the session's start cwd.
        for (const [environment, expected] of [
          [{ CLAUDE_CONFIG_DIR: ".claude-account" }, path.resolve("/repo", ".claude-account")],
          [{ HOME: "home" }, path.join(path.resolve("/repo", "home"), ".claude")],
        ] as const) {
          expect(yield* historyConfigDir({ homePath: "" }, environment, "/repo")).toBe(expected);
          expect(yield* historyConfigDir({ homePath: "" }, environment, "/repo")).toBe(
            yield* resolveClaudeConfigDirPath({ homePath: "" }, environment, "/repo"),
          );
        }
      }),
    );

    it.effect("gives a symlinked Claude home the continuation key of its target", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
        const target = path.join(root, ".claude");
        const link = path.join(root, ".claude-second-account");
        yield* fileSystem.makeDirectory(target);
        yield* fileSystem.symlink(target, link);

        const direct = yield* makeClaudeContinuationGroupKey({ homePath: target });
        expect(yield* makeClaudeContinuationGroupKey({ homePath: link })).toBe(direct);
        expect(
          yield* makeClaudeContinuationGroupKey({ homePath: "" }, { CLAUDE_CONFIG_DIR: link }),
        ).toBe(direct);
        // The spawned process keeps the literal path, because Claude keys its login by that path.
        expect(
          (yield* makeClaudeEnvironment({ homePath: link, shadowHomePath: "" })).CLAUDE_CONFIG_DIR,
        ).toBe(link);
      }).pipe(Effect.scoped),
    );

    it.effect("separates capability probes by cwd", () =>
      Effect.gen(function* () {
        const config = { binaryPath: "claude", homePath: "", shadowHomePath: "" };
        const first = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-a");
        const second = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-b");
        expect(first).not.toBe(second);
      }),
    );
    it.effect("points the CLI at the shadow config dir when one is configured", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolvedShadow = path.resolve(NodeOS.homedir(), ".claude-t3", "personal");

        expect(
          (yield* makeClaudeEnvironment({ homePath: "", shadowHomePath: "~/.claude-t3/personal" }))
            .CLAUDE_CONFIG_DIR,
        ).toBe(resolvedShadow);
        // The shadow dir wins over homePath for the spawned CLI: credentials
        // must come from the account-specific slot.
        expect(
          (yield* makeClaudeEnvironment({
            homePath: "~/.claude",
            shadowHomePath: "~/.claude-t3/personal",
          })).CLAUDE_CONFIG_DIR,
        ).toBe(resolvedShadow);
      }),
    );

    it.effect("keeps shadow instances in the shared config dir's continuation group", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude";
        const resolved = path.resolve(NodeOS.homedir(), ".claude");
        const shadowConfig = { homePath, shadowHomePath: "~/.claude-t3/personal" };

        expect(yield* makeClaudeContinuationGroupKey(shadowConfig)).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeContinuationGroupKey(shadowConfig)).toBe(
          yield* makeClaudeContinuationGroupKey({ homePath }),
        );
      }),
    );

    it.effect("separates capability probes by shadow config dir", () =>
      Effect.gen(function* () {
        const first = yield* makeClaudeCapabilitiesCacheKey({
          binaryPath: "claude",
          homePath: "~/.claude",
          shadowHomePath: "~/.claude-t3/personal",
        });
        const second = yield* makeClaudeCapabilitiesCacheKey({
          binaryPath: "claude",
          homePath: "~/.claude",
          shadowHomePath: "~/.claude-t3/work",
        });
        expect(first).not.toBe(second);
      }),
    );

    it.effect("keeps continuation compatible across instances with the same Claude HOME", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolved = path.resolve(NodeOS.homedir());

        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" })).toBe(
          `claude:home:${path.join(resolved, ".claude")}`,
        );
      }),
    );

    it.effect("uses inherited absolute provider homes for import and continuation identity", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const configDir = path.resolve("/tmp/claude-environment-home");
        const environment = { HOME: "/tmp/user-home", CLAUDE_CONFIG_DIR: configDir };

        expect(yield* resolveClaudeConfigDirPath({ homePath: "" }, environment)).toBe(configDir);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${configDir}`,
        );
      }),
    );

    it.effect("keeps relative config homes grouped without advertising a static path", () =>
      Effect.gen(function* () {
        const environment = { CLAUDE_CONFIG_DIR: ".claude-instance" };
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          "claude:relative-config:.claude-instance",
        );
        expect(
          yield* resolveClaudeConfigDirPath({ homePath: "" }, environment, "/tmp/project"),
        ).toBe("/tmp/project/.claude-instance");
      }),
    );
  });

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes t3-code unless overridden, without reading settings while turned off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "t3-code",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");
      }),
  );
});
