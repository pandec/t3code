import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { replaceVerifiedMacApp } from "./install-desktop-dev.ts";
import {
  findDeveloperIdIdentity,
  MacDevSigningError,
  resolveMacDevSigningTeam,
  unlockMacDevKeychain,
} from "./lib/mac-dev-signing.ts";

it.effect("leaves the normal login keychain alone unless unattended signing is configured", () =>
  Effect.gen(function* () {
    assert.isUndefined(yield* unlockMacDevKeychain({}));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects incomplete unattended signing configuration", () =>
  Effect.gen(function* () {
    for (const env of [
      { T3CODE_DESKTOP_MAC_KEYCHAIN: "/tmp/build.keychain-db" },
      { T3CODE_DESKTOP_MAC_KEYCHAIN_PASSWORD_FILE: "/tmp/password" },
      {
        T3CODE_DESKTOP_MAC_KEYCHAIN: "~/build.keychain-db",
        T3CODE_DESKTOP_MAC_KEYCHAIN_PASSWORD_FILE: "/tmp/password",
      },
    ]) {
      assert.instanceOf(yield* unlockMacDevKeychain(env).pipe(Effect.flip), MacDevSigningError);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "unlocks the configured keychain and redacts credentials from subprocess errors",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();
      const passwordFile = path.join(root, "password");
      const keychain = path.join(root, "build.keychain-db");
      const password = "test-signing-password";
      yield* fs.writeFileString(passwordFile, `${password}\n`);
      yield* fs.chmod(passwordFile, 0o600);
      const env = {
        T3CODE_DESKTOP_MAC_KEYCHAIN: keychain,
        T3CODE_DESKTOP_MAC_KEYCHAIN_PASSWORD_FILE: passwordFile,
      };
      for (const fail of [false, true]) {
        const operation = unlockMacDevKeychain(env).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...spawner,
            exitCode: (command) =>
              Effect.gen(function* () {
                assert.equal(command._tag, "StandardCommand");
                if (command._tag === "StandardCommand") {
                  assert.equal(command.command, "/usr/bin/security");
                  assert.deepStrictEqual(command.args, ["unlock-keychain", keychain]);
                  assert.isTrue(command.options.detached);
                  assert.isTrue(Stream.isStream(command.options.stdin));
                  if (Stream.isStream(command.options.stdin)) {
                    const input = yield* Stream.runCollect(command.options.stdin);
                    assert.equal(new TextDecoder().decode(input[0]), `${password}\n`);
                  }
                }
                return yield* fail
                  ? Effect.fail(
                      PlatformError.badArgument({
                        module: "ChildProcess",
                        method: "spawn",
                        description: password,
                      }),
                    )
                  : Effect.succeed(ChildProcessSpawner.ExitCode(0));
              }),
          }),
        );
        if (fail) {
          const error = yield* operation.pipe(Effect.flip);
          assert.instanceOf(error, MacDevSigningError);
          assert.isUndefined(error.cause);
          assert.notInclude(String(error), password);
        } else {
          assert.equal(yield* operation, keychain);
        }
      }
      yield* fs.chmod(passwordFile, 0o644);
      assert.include((yield* unlockMacDevKeychain(env).pipe(Effect.flip)).message, "chmod 600");
      yield* fs.chmod(passwordFile, 0o600);
      yield* fs.writeFileString(passwordFile, "");
      assert.include((yield* unlockMacDevKeychain(env).pipe(Effect.flip)).message, "empty");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("selects the team's Developer ID identity by hash, not its Apple Distribution identity", () => {
  const distribution = "A".repeat(40);
  const developerId = "B".repeat(40);
  const otherTeam = "C".repeat(40);
  const identities = [
    `  1) ${otherTeam} "Developer ID Application: Someone Else (OTHER12345)"`,
    `  2) ${distribution} "Apple Distribution: Test (ABC1234567)"`,
    `  3) ${developerId} "Developer ID Application: Test (ABC1234567)"`,
    "     3 valid identities found",
  ].join("\n");
  assert.equal(findDeveloperIdIdentity(identities, "ABC1234567"), developerId);
  assert.isUndefined(findDeveloperIdIdentity(identities, "ZZZ1234567"));
});

it.effect("requires an explicit, valid Apple team for Dev signing", () =>
  Effect.gen(function* () {
    for (const team of [undefined, "", "-", 'ABC1234567" or true']) {
      const error = yield* resolveMacDevSigningTeam({
        T3CODE_DESKTOP_MAC_TEAM_ID: team,
      }).pipe(Effect.flip);
      assert.instanceOf(error, MacDevSigningError);
    }
    assert.equal(
      yield* resolveMacDevSigningTeam({ T3CODE_DESKTOP_MAC_TEAM_ID: " ABC1234567 " }),
      "ABC1234567",
    );
  }),
);

it.effect.each([
  { exitCode: 0, name: "replaces the installed app after codesign accepts the copied bundle" },
  { exitCode: 1, name: "preserves the installed app when codesign rejects the copied bundle" },
])("$name", ({ exitCode }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped();
    const installed = path.join(root, "installed.app");
    const staged = path.join(root, "staged.app");
    yield* fs.makeDirectory(installed);
    yield* fs.makeDirectory(staged);
    yield* fs.writeFileString(path.join(installed, "version"), "old");
    yield* fs.writeFileString(path.join(staged, "version"), "new");

    const result = yield* replaceVerifiedMacApp(staged, installed, "ABC1234567").pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
        ...spawner,
        exitCode: (command) => {
          assert.equal(command._tag, "StandardCommand");
          if (command._tag === "StandardCommand") {
            assert.equal(command.command, "/usr/bin/codesign");
            assert.deepStrictEqual(command.args.slice(0, 5), [
              "--verify",
              "--deep",
              "--strict",
              "--verbose=2",
              "-R",
            ]);
            const requirement = String(command.args[5] ?? "");
            assert.isTrue(requirement.startsWith("="));
            assert.include(requirement, 'identifier "com.t3tools.t3code.dev"');
            assert.include(requirement, "anchor apple generic");
            assert.include(requirement, "1.2.840.113635.100.6.1.13");
            assert.include(requirement, 'subject.OU] = "ABC1234567"');
            assert.equal(command.args[6], staged);
          }
          return Effect.succeed(ChildProcessSpawner.ExitCode(exitCode));
        },
      }),
      Effect.result,
    );
    assert.equal(result._tag, exitCode === 0 ? "Success" : "Failure");
    assert.equal(
      yield* fs.readFileString(path.join(installed, "version")),
      exitCode === 0 ? "new" : "old",
    );
    assert.equal(yield* fs.exists(staged), exitCode !== 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
