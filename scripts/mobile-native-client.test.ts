import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect } from "vite-plus/test";

import {
  installedBinary,
  NativeClientError,
  nativeBuildMode,
  resolveArtifact,
  selectIosAppPath,
  selectIosScheme,
  selectIosWorkspace,
} from "./mobile-native-client.ts";

const fingerprint = "b".repeat(40);
// No PATH and no shared cache: a build or Blacksmith dispatch that slips through fails fast.
const isolatedHome = (environment: Record<string, string> = {}, marker = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-home-" });
    if (marker) {
      yield* fs.makeDirectory(path.join(home, ".config/t3-task-cache"), { recursive: true });
      yield* fs.writeFileString(path.join(home, ".config/t3-task-cache/remote-only"), "");
    }
    const env = { HOME: home, PATH: "", T3_NATIVE_CLIENT_CACHE: "off", ...environment };
    return { fs, path, home, env };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "mobile native client identity",
  (it) => {
    it.effect("probes the configured iOS bundle identifier", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const app = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-client-test-" });
        const calls: string[][] = [];
        const run = (_program: string, args: string[]) => {
          calls.push(args);
          if (args[1] === "listapps") return Effect.succeed('{ "com.example.personal.t3": {} }');
          if (args[1] === "get_app_container") return Effect.succeed(app);
          return Effect.die(`Unexpected command: ${args.join(" ")}`);
        };

        yield* installedBinary("ios", "SIMULATOR", "com.example.personal.t3", run);

        assert.deepStrictEqual(calls[1], [
          "simctl",
          "get_app_container",
          "SIMULATOR",
          "com.example.personal.t3",
          "app",
        ]);
      }).pipe(Effect.scoped),
    );
  },
);

describe("generated iOS build target discovery", () => {
  it("selects the generated workspace and its matching scheme", () => {
    const workspace = selectIosWorkspace(["Podfile", "T3Code.xcodeproj", "ForkApp.xcworkspace"]);
    expect(workspace).toBe("ForkApp.xcworkspace");
    expect(selectIosScheme(workspace, ["Pods-ForkApp", "ForkApp"])).toBe("ForkApp");
  });

  it("rejects an ambiguous scheme list instead of choosing a Pods scheme", () => {
    expect(selectIosScheme("ForkApp.xcworkspace", ["Pods-ForkApp", "OtherApp"])).toBe("");
  });

  it("selects only the app target matching the configured identifier", () => {
    expect(
      selectIosAppPath(
        [
          { buildSettings: {} },
          {
            buildSettings: {
              PRODUCT_BUNDLE_IDENTIFIER: "org.cocoapods.Library",
              TARGET_BUILD_DIR: "/tmp/Derived/Frameworks",
              FULL_PRODUCT_NAME: "Library.framework",
              WRAPPER_EXTENSION: "framework",
            },
          },
          {
            buildSettings: {
              PRODUCT_BUNDLE_IDENTIFIER: "com.example.personal.t3",
              TARGET_BUILD_DIR: "/tmp/Derived/Apps",
              FULL_PRODUCT_NAME: "Fork App Dev.app",
              WRAPPER_EXTENSION: "app",
            },
          },
        ],
        "com.example.personal.t3",
      ),
    ).toBe("/tmp/Derived/Apps/Fork App Dev.app");
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))(
  "remote-only builds",
  (it) => {
    it.effect("the marker wins over T3_NATIVE_CLIENT_BUILD=local", () =>
      Effect.gen(function* () {
        const mode = (environment: Record<string, string>, marker: boolean) =>
          isolatedHome(environment, marker).pipe(
            Effect.flatMap(({ home, env }) =>
              nativeBuildMode(home).pipe(Effect.provideService(HostProcess.Environment, env)),
            ),
            Effect.map((result) => result.mode),
          );
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, true), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "remote" }, false), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, false), "local");
        assert.strictEqual(yield* mode({}, false), "default");
      }),
    );

    it.effect("keeps local builds off if the marker cannot be checked", () =>
      Effect.gen(function* () {
        const { home, env, fs, path } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" });
        yield* fs.writeFileString(path.join(home, ".config"), "not a directory");
        const result = yield* nativeBuildMode(home).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(result.mode, "remote");
      }),
    );

    it.effect("fails with next steps instead of building after a miss", () =>
      Effect.gen(function* () {
        const { env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" }, true);
        const error = yield* resolveArtifact(
          home,
          "android",
          "arm64-v8a",
          fingerprint,
          "com.t3tools.t3code.dev",
        ).pipe(Effect.provideService(HostProcess.Environment, env), Effect.flip);
        assert.instanceOf(error, NativeClientError);
        assert.include(error.message, "never builds one (~/.config/t3-task-cache/remote-only");
        assert.include(error.message, "bash infra/task-cache/install.sh");
        assert.include(error.message, "vp run mobile:install android --prepare --abi arm64-v8a");
      }),
    );

    it.effect("still uses a client that is already cached here", () =>
      Effect.gen(function* () {
        const { fs, path, env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "remote" });
        const directory = path.join(
          home,
          ".cache/t3code/native-clients/artifacts/android/development-x86_64",
          fingerprint,
        );
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "app-debug.apk"), "apk");
        const artifact = yield* resolveArtifact(
          home,
          "android",
          "x86_64",
          fingerprint,
          "com.t3tools.t3code.dev",
        ).pipe(Effect.provideService(HostProcess.Environment, env));
        assert.strictEqual(artifact.source, "local");
      }),
    );
  },
);
