import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const layerWorkflow = GitWorkflowService.layerGitOnly.pipe(
  Layer.provide(VcsDriverRegistry.layer),
  Layer.provide(
    Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.map(GitVcsDriver.GitVcsDriver, (git) =>
        GitVcsDriver.GitVcsDriver.of({
          ...git,
          execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
        }),
      ),
    ),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-workflow-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layerWorkflow)("GitWorkflowService", (it) => {
  it.effect("removes a worktree of a project the registry cannot resolve, such as a bare one", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bare-worktree-" });
      const bare = `${cwd}/repo.git`;
      const worktree = `${cwd}/feature`;
      for (const args of [
        ["init", "-b", "main", "source"],
        [
          "-C",
          "source",
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        ],
        ["clone", "--bare", "source", bare],
        [`--git-dir=${bare}`, "worktree", "add", "--detach", worktree, "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      assert.isNull(yield* workflow.repositoryRoot(bare));
      yield* workflow.removeWorktree({ cwd: bare, path: worktree, force: true });
      assert.isFalse(yield* fileSystem.exists(worktree));
    }),
  );

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(`${parent}/removed`), null);
    }),
  );
});
