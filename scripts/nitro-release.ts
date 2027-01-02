#!/usr/bin/env node
/**
 * Private fork: build the Windows server release that `machine-update.ts` deploys to the NitroPCs.
 * It builds in its own worktree, so the run can also update the desktop from the main checkout.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { stageRuntimeExternals } from "./build-cli-archive.ts";
import { encodeNitroRelease } from "./lib/nitro-release-result.ts";

const decodeRootManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ engines: Schema.Struct({ node: Schema.String }) })),
);
const decodeServerManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String,
      dependencies: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class NitroReleaseCommandFailedError extends Schema.TaggedError<NitroReleaseCommandFailedError>()(
  "NitroReleaseCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

const run = Effect.fn("nitroRelease.run")(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd,
      env,
      extendEnv: true,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new NitroReleaseCommandFailedError({
      command: [command, ...args].join(" "),
      exitCode,
    });
  }
}, Effect.scoped);

export const buildNitroRelease = Effect.fn("buildNitroRelease")(function* (input: {
  readonly revision: string;
  readonly outputDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const gitDir = yield* spawner.string(
    ChildProcess.make("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: repoRoot,
    }),
  );
  const mainCheckout = path.dirname(gitDir.trim());

  const scratch = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(mainCheckout),
    prefix: "t3-nitro-build-",
  });
  const checkout = path.join(scratch, "t3code");
  yield* run(repoRoot, "git", ["fetch", "--quiet", "origin", "dev"]);
  yield* Effect.acquireRelease(
    run(repoRoot, "git", ["worktree", "add", "--quiet", "--detach", checkout, input.revision]),
    () =>
      run(repoRoot, "git", ["worktree", "remove", "--force", checkout]).pipe(
        Effect.catch((error) => Effect.logWarning(error.message)),
      ),
  );
  // Installs dependencies and links the main checkout's .env, whose T3 Connect keys the build embeds.
  yield* run(checkout, "node", ["scripts/setup-worktree.ts"], {
    T3CODE_PROJECT_ROOT: mainCheckout,
  });
  yield* run(checkout, "vp", ["run", "--filter", "t3", "build"]);

  const root = yield* decodeRootManifest(
    yield* fs.readFileString(path.join(checkout, "package.json")),
  );
  const server = yield* decodeServerManifest(
    yield* fs.readFileString(path.join(checkout, "apps/server/package.json")),
  );
  const stageDir = path.join(scratch, "stage");
  yield* fs.makeDirectory(stageDir);
  yield* stageRuntimeExternals({
    repoRoot: checkout,
    stageDir,
    platform: "win",
    arch: "x64",
    version: server.version,
    serverDependencies: server.dependencies,
  });
  yield* fs.writeFileString(
    path.join(stageDir, "package.json"),
    `${yield* encodeJson({ name: "nitro-t3", private: true, version: server.version })}\n`,
  );
  yield* fs.copy(path.join(checkout, "apps/server/dist"), path.join(stageDir, "dist"));

  const archive = path.join(input.outputDir, `nitro-${input.revision.slice(0, 8)}.tgz`);
  yield* run(
    stageDir,
    "tar",
    ["-czf", archive, "--exclude=*.map", "dist", "node_modules", "package.json"],
    // Otherwise macOS tar adds ._ files for extended attributes.
    { COPYFILE_DISABLE: "1" },
  );
  const checksum = yield* spawner.string(ChildProcess.make("shasum", ["-a", "256", archive]));
  yield* Console.log(
    encodeNitroRelease({
      archive,
      digest: checksum.slice(0, 64),
      nodeVersion: root.engines.node,
    }),
  );
}, Effect.scoped);

const command = Command.make(
  "nitro-release",
  {
    revision: Flag.String("revision").pipe(
      Flag.withSchema(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
      Flag.withDescription("Full commit to build; it must be on origin/dev."),
    ),
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription("Absolute existing folder that receives the archive."),
    ),
  },
  buildNitroRelease,
).pipe(Command.withDescription("Build the Windows server release for the NitroPCs."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
