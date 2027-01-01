// oxlint-disable effecttsgo/node-builtin-import -- verifies cleanup of real temporary log files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";

import {
  buildProgressRows,
  buildRemoteCommand,
  buildRemoteScript,
  buildSelectionChoices,
  CancellationController,
  classifyRemoteExit,
  createDefaultDependencies,
  createDryRunRunner,
  createExplicitPlan,
  createProgressReporter,
  decidePreflights,
  executePreparedUpdatePlan,
  executeUpdatePlan,
  failureLogPaths,
  getEligibleRemoteTargets,
  MachineUpdateError,
  main,
  normalizeHostname,
  parseCliArgs,
  parseSimulatedFailures,
  planFromChoices,
  preflightUpdatePlan,
  prepareUpdatePlan,
  printSummary,
  promptShowFailureLogs,
  reduceSelector,
  resolveLocalMachine,
  resultExitCode,
  selectUpdatePlan,
  selectorKey,
  shouldPromptForFailureLogs,
  validateSelectedHosts,
  validateSimulatedFailures,
  type CommandResult,
  type CommandRunner,
  type RunRequest,
  type SelectorState,
  type TerminalInput,
  type TerminalOutput,
  type UpdateDependencies,
} from "./machine-update.ts";
import { encodeNitroRelease } from "./lib/nitro-release-result.ts";

const ok = (): CommandResult => ({
  exitCode: 0,
  stdoutTail: "",
  stderrTail: "",
  cancelled: false,
});

function testDependencies(runner: CommandRunner, events: string[] = []): UpdateDependencies {
  return {
    runner,
    homeDir: "/home/test",
    env: { T3CODE_REPO: "/repo" },
    pathExists: (path) => path === "/repo/.git",
    log: (line) => events.push(line),
    defensiveRevalidation: false,
    inspectPlan: async (plan) => [
      ...plan.remoteTargets.map((target) => ({
        target,
        local: false,
        checkout: "/repo",
        branch: "dev",
        dirty: false,
        stage: { stage: "preflight" as const, status: "OK" as const },
      })),
      ...(plan.local
        ? [
            {
              target: plan.local.machine,
              local: true,
              checkout: "/repo",
              branch: "dev",
              dirty: false,
              stage: { stage: "preflight" as const, status: "OK" as const },
            },
          ]
        : []),
    ],
  };
}

function fakeTerminal(keys: ReadonlyArray<string>): {
  readonly input: TerminalInput;
  readonly output: TerminalOutput;
  readonly written: () => string;
  readonly rawModes: ReadonlyArray<boolean>;
} {
  let listener: ((data: Buffer) => void) | undefined;
  let written = "";
  let nextKey = 0;
  const rawModes: boolean[] = [];
  const deliverNextKey = () => {
    const current = listener;
    const key = keys[nextKey];
    if (!current || key === undefined) return;
    nextKey += 1;
    current(Buffer.from(key));
    if (listener === current) queueMicrotask(deliverNextKey);
  };
  const input: TerminalInput = {
    isTTY: true,
    setRawMode(mode) {
      assert.equal(this, input);
      rawModes.push(mode);
    },
    resume: () => undefined,
    pause: () => undefined,
    on: (_event, nextListener) => {
      listener = nextListener;
      queueMicrotask(deliverNextKey);
    },
    off: (_event, currentListener) => {
      if (listener === currentListener) listener = undefined;
    },
  };
  return {
    input,
    output: { isTTY: true, write: (value) => (written += value) },
    written: () => written,
    rawModes,
  };
}

it("normalizes known hostnames and fails safely for unknown machines", () => {
  assert.equal(normalizeHostname("SpaceMac.local"), "spacemac");
  assert.equal(resolveLocalMachine("SpaceMac.local"), "space-mac");
  assert.equal(resolveLocalMachine("SpaceMac-4.local"), "space-mac");
  assert.equal(resolveLocalMachine("Mac.ts.net lan", undefined, ["SpaceMac"]), "space-mac");
  assert.equal(resolveLocalMachine("Mac.ts.net lan", "grey-mac", ["SpaceMac"]), "grey-mac");
  assert.equal(resolveLocalMachine("unknown", "grey-mac"), "grey-mac");
  assert.throws(() => resolveLocalMachine("build-box"), MachineUpdateError);
  assert.throws(() => resolveLocalMachine("constructor", "constructor"), MachineUpdateError);
});

it("builds one unified unchecked selector with independent local rows and macOS iOS gating", async () => {
  assert.deepStrictEqual(getEligibleRemoteTargets("space-mac", ["grey-mac", "ubuntu-dell", "g"]), [
    "grey-mac",
    "ubuntu-dell",
  ]);
  const macChoices = buildSelectionChoices(["grey-mac", "ubuntu-dell"], "space-mac", "darwin");
  assert.deepStrictEqual(
    macChoices.map(({ kind, label }) => [kind, label]),
    [
      ["remote", "grey-mac desktop (remote)"],
      ["remote", "ubuntu-dell desktop (remote)"],
      ["local-desktop", "space-mac desktop (local)"],
      ["local-ios", "space-mac iPhone (local)"],
      ["local-ios", "space-mac iPad (local)"],
    ],
  );
  assert.deepStrictEqual(
    buildSelectionChoices(["grey-mac"], "ubuntu-dell", "linux").map(({ kind }) => kind),
    ["remote", "local-desktop"],
  );

  const empty = fakeTerminal(["\r"]);
  assert.deepStrictEqual(await selectUpdatePlan(macChoices, empty.input, empty.output), {
    remoteTargets: [],
  });
  assert.include(empty.written(), "[ ] space-mac desktop (local)");
  assert.include(empty.written(), "[ ] space-mac iPhone (local)");
  assert.deepStrictEqual(empty.rawModes, [true, false]);

  const iosOnly = fakeTerminal(["[B", "[B", "[B", " ", "[B", " ", "\r"]);
  assert.deepStrictEqual(await selectUpdatePlan(macChoices, iosOnly.input, iosOnly.output), {
    remoteTargets: [],
    local: { machine: "space-mac", desktop: false, ios: ["iphone", "ipad"] },
  });
  assert.equal((iosOnly.written().match(/Select updates/gu) ?? []).length >= 1, true);
  assert.notInclude(iosOnly.written(), "Build and install local iOS");
});

it("reduces selector arrows and Space without a real TTY", () => {
  let state: SelectorState = { cursor: 0, selected: new Set<number>() };
  state = reduceSelector(state, selectorKey("[B"), 3);
  assert.equal(state.cursor, 1);
  state = reduceSelector(state, selectorKey(" "), 3);
  assert.deepStrictEqual([...state.selected], [1]);
  state = reduceSelector(state, selectorKey("[A"), 3);
  assert.equal(state.cursor, 0);
  assert.equal(selectorKey("\r"), "confirm");
  assert.equal(selectorKey("q"), "cancel");
  assert.equal(selectorKey(""), "interrupt");
});

it("parses complete explicit plans and selection flags", () => {
  const options = parseCliArgs([
    "--host",
    "grey-mac",
    "--host=ubuntu-dell",
    "--include-local-desktop",
    "--no-local-ios",
    "--show-failure-logs",
    "--dry-run",
    "--fail",
    "grey-mac:pull",
  ]);
  assert.deepStrictEqual(options, {
    hosts: ["grey-mac", "ubuntu-dell"],
    includeLocalDesktop: true,
    excludeLocalDesktop: false,
    includeLocalIos: [],
    excludeLocalIos: true,
    localMachine: undefined,
    dryRun: true,
    simulatedFailures: ["grey-mac:pull"],
    showFailureLogs: true,
    help: false,
    explicitSelection: true,
  });
  assert.deepStrictEqual(
    createExplicitPlan(options, "space-mac", "darwin", ["grey-mac", "ubuntu-dell"]),
    {
      remoteTargets: ["grey-mac", "ubuntu-dell"],
      local: { machine: "space-mac", desktop: true, ios: [] },
    },
  );
  assert.deepStrictEqual(
    createExplicitPlan(parseCliArgs(["--no-local-desktop"]), "space-mac", "darwin", ["grey-mac"]),
    { remoteTargets: [] },
  );
  assert.throws(
    () => createExplicitPlan(parseCliArgs(["--include-local-ios"]), "ubuntu-dell", "linux", []),
    /only available on macOS/,
  );
  assert.throws(() => parseCliArgs(["--fail", "grey-mac:pull"]), /only be used/);
  assert.throws(
    () => parseCliArgs(["--include-local-desktop", "--no-local-desktop"]),
    /cannot be combined/,
  );
  assert.throws(() => parseCliArgs(["--wat"]), /Unknown option/);
});

it("maps selected rows to independent local desktop/iOS plans", () => {
  const choices = buildSelectionChoices(["grey-mac"], "space-mac", "darwin");
  assert.deepStrictEqual(planFromChoices(choices, new Set(["local:desktop"])), {
    remoteTargets: [],
    local: { machine: "space-mac", desktop: true, ios: [] },
  });
  assert.deepStrictEqual(planFromChoices(choices, new Set(["remote:grey-mac", "local:iphone"])), {
    remoteTargets: ["grey-mac"],
    local: { machine: "space-mac", desktop: false, ios: ["iphone"] },
  });
});

it("validates selected hosts and selected-surface simulated failures", () => {
  assert.deepStrictEqual(
    validateSelectedHosts(["grey-mac", "grey-mac"], ["grey-mac", "ubuntu-dell"]),
    ["grey-mac"],
  );
  assert.throws(() => validateSelectedHosts(["space-mac"], ["grey-mac"]), /not eligible/);
  validateSimulatedFailures(parseSimulatedFailures(["space-mac:desktop"]), {
    remoteTargets: [],
    local: { machine: "space-mac", desktop: true, ios: [] },
  });
  assert.throws(
    () =>
      validateSimulatedFailures(parseSimulatedFailures(["space-mac:ios"]), {
        remoteTargets: [],
        local: { machine: "space-mac", desktop: true, ios: [] },
      }),
    /local iOS is not selected/,
  );
  assert.throws(
    () =>
      validateSimulatedFailures(parseSimulatedFailures(["grey-mac:ios"]), {
        remoteTargets: ["grey-mac"],
      }),
    /remote targets do not run iOS/,
  );
});

it.each(["hermes-coding", "brain-station"] as const)(
  "selects %s as a configured service by menu or flag and reports release failures",
  async (host) => {
    const aliases = [host, "grey-mac"];
    const options = parseCliArgs(["--host", host, "--dry-run", "--fail", `${host}:service`]);
    const targets = getEligibleRemoteTargets("space-mac", aliases);
    const choices = buildSelectionChoices(targets, "space-mac", "darwin");
    const terminal = fakeTerminal(["\x1b[B", " ", "\r"]);
    const selected = await selectUpdatePlan(choices, terminal.input, terminal.output);
    assert.include(terminal.written(), `[ ] ${host} service (remote)`);
    assert.deepStrictEqual(selected, { remoteTargets: [host] });
    assert.throws(
      () =>
        createExplicitPlan(
          options,
          "space-mac",
          "darwin",
          getEligibleRemoteTargets("space-mac", ["grey-mac"]),
        ),
      /not eligible/,
    );
    const plan = createExplicitPlan(options, "space-mac", "darwin", targets);
    assert.deepStrictEqual(plan, selected);
    assert.throws(
      () => validateSimulatedFailures(parseSimulatedFailures([`${host}:desktop`]), plan),
      /no desktop stage/,
    );
    assert.throws(
      () =>
        validateSimulatedFailures(parseSimulatedFailures(["grey-mac:service"]), {
          remoteTargets: ["grey-mac"],
        }),
      /no service stage/,
    );
    const failures = parseSimulatedFailures(options.simulatedFailures);
    validateSimulatedFailures(failures, plan);
    const commands: string[] = [];
    const execution = await executeUpdatePlan(plan, {
      ...testDependencies(createDryRunRunner(failures, (line) => commands.push(line))),
      inspectPlan: undefined,
    });
    assert.lengthOf(commands, 2);
    for (const command of commands) {
      assert.include(command, `'${host}' 'bash' '-lc'`);
      assert.include(command, "git status --porcelain=v1");
      assert.notMatch(command, /desktop|ios:local|sudo/u);
    }
    assert.include(commands[0]!, "$HOME/SynologyDrive/AIMac/repos/t3code");
    assert.include(commands[1]!, "git pull --ff-only");
    assert.include(commands[1]!, "pnpm install --frozen-lockfile");
    assert.include(commands[1]!, "T3CODE_REQUIRE_SERVICE=1 pnpm run release:fork || exit 47");
    assert.include(commands[1]!, "service-state.json");
    assert.include(commands[1]!, '"$runtime/versions/$version/t3" install || exit 47');
    assert.include(commands[1]!, '"$HOME/.local/bin/t3" --version');
    assert.equal(execution.results[0]?.label, `${host} service`);
    assert.deepStrictEqual(
      execution.results[0]?.stages.map(({ stage, status }) => [stage, status]),
      [
        ["preflight", "OK"],
        ["checkout", "OK"],
        ["pull", "OK"],
        ["dependencies", "OK"],
        ["service", "FAILED"],
      ],
    );
    assert.equal(resultExitCode(execution), 1);
  },
);

it("builds one release for the NitroPCs that are behind dev and reports a rolled back one", async () => {
  const revision = "a".repeat(40);
  const targets = getEligibleRemoteTargets("space-mac", [
    "two-nitropc",
    "one-nitropc",
    "current-nitropc",
    "rex-one-nitropc.example",
  ]);
  assert.deepStrictEqual(targets, ["current-nitropc", "one-nitropc", "two-nitropc"]);
  const requests: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      if (request.stage === "preflight") {
        const release = request.target === "current-nitropc" ? "aaaaaaaa" : "bbbbbbbb";
        return {
          ...ok(),
          stdoutTail: `\0__T3_PREFLIGHT_V1__\0C:\\repos\\t3code\0dev\x000\0${release}\0`,
        };
      }
      if (request.command === "git") {
        return { ...ok(), stdoutTail: `${revision}\trefs/heads/dev\n` };
      }
      if (request.command === "node") {
        const release = {
          archive: "/out/nitro.tgz",
          digest: "c".repeat(64),
          nodeVersion: "26.1.0",
        };
        return { ...ok(), stdoutTail: `built\n${encodeNitroRelease(release)}\n` };
      }
      return request.command === "ssh" && request.target === "two-nitropc"
        ? { ...ok(), exitCode: 47, stderrTail: "codex does not start. Rolled back to bbbbbbbb\n" }
        : ok();
    },
  };
  const execution = await executeUpdatePlan(
    { remoteTargets: targets },
    { ...testDependencies(runner), inspectPlan: undefined },
  );
  assert.deepStrictEqual(
    execution.results.map(({ label, stages }) => [
      label,
      ...stages.map(({ stage, status }) => `${stage} ${status}`),
    ]),
    [
      ["current-nitropc service", "preflight OK", "build SKIPPED", "service SKIPPED"],
      ["one-nitropc service", "preflight OK", "build OK", "service OK"],
      ["two-nitropc service", "preflight OK", "build OK", "service FAILED"],
    ],
  );
  assert.include(execution.results[2]?.stages.at(-1)?.tail, "Rolled back to bbbbbbbb");
  assert.equal(resultExitCode(execution), 1);
  assert.lengthOf(
    requests.filter(({ command }) => command === "node"),
    1,
  );
  assert.notInclude(
    requests.filter(({ stage }) => stage === "remote").map(({ target }) => target),
    "current-nitropc",
  );
  const deploy = requests.find(
    ({ command, stage, target }) =>
      command === "ssh" && stage === "remote" && target === "one-nitropc",
  );
  assert.include(
    deploy?.args.at(-1),
    `-Mode Deploy -Revision ${revision} -Digest ${"c".repeat(64)} -NodeVersion 26.1.0`,
  );
  assert.include(deploy?.stdin, "function Invoke-Deploy");
});

it("builds nothing when every NitroPC runs dev, and fails only the ones behind it when the build fails", async () => {
  const run = async (release: string, otherRelease = release) => {
    const commands: string[] = [];
    const runner: CommandRunner = {
      dryRun: false,
      cancel: () => undefined,
      run: async (request) => {
        commands.push(request.command);
        return request.command === "git"
          ? { ...ok(), stdoutTail: `${"a".repeat(40)}\trefs/heads/dev\n` }
          : { ...ok(), exitCode: 1, stderrTail: "build broke" };
      },
    };
    const remoteTargets = ["one-nitropc", "two-nitropc"] as const;
    const execution = await executeUpdatePlan(
      { remoteTargets },
      {
        ...testDependencies(runner),
        inspectPlan: async () =>
          remoteTargets.map((target) => ({
            target,
            local: false,
            branch: "dev",
            release: target === "one-nitropc" ? release : otherRelease,
            stage: { stage: "preflight", status: "OK" },
          })),
      },
    );
    return {
      commands,
      exitCode: resultExitCode(execution),
      stages: execution.results.map(({ stages }) => stages.map(({ status }) => status)),
    };
  };
  assert.deepStrictEqual(await run("aaaaaaaa"), {
    commands: ["git"],
    exitCode: 0,
    stages: [
      ["OK", "SKIPPED", "SKIPPED"],
      ["OK", "SKIPPED", "SKIPPED"],
    ],
  });
  assert.deepStrictEqual(await run("bbbbbbbb", "aaaaaaaa"), {
    commands: ["git", "node"],
    exitCode: 1,
    stages: [
      ["OK", "FAILED", "SKIPPED"],
      ["OK", "SKIPPED", "SKIPPED"],
    ],
  });
});

it.each(["one-nitropc", "two-nitropc"] as const)(
  "a dry run reports a simulated build failure on %s for the shared build",
  async (host) => {
    const failures = parseSimulatedFailures([`${host}:build`]);
    const execution = await executeUpdatePlan(
      { remoteTargets: ["one-nitropc", "two-nitropc"] },
      {
        ...testDependencies(createDryRunRunner(failures, () => undefined)),
        inspectPlan: undefined,
      },
    );
    assert.deepStrictEqual(
      execution.results.map(({ stages }) => stages.map(({ status }) => status)),
      [
        ["OK", "FAILED", "SKIPPED"],
        ["OK", "FAILED", "SKIPPED"],
      ],
    );
    assert.equal(resultExitCode(execution), 1);
  },
);

it("constructs and classifies the remote desktop command", () => {
  const command = buildRemoteCommand("grey-mac");
  assert.equal(command.command, "ssh");
  assert.deepStrictEqual(command.args.slice(0, 12), [
    "-n",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "grey-mac",
    "zsh",
    "-lc",
  ]);
  assert.match(command.args[12]!, /^'.*'$/su);
  const script = buildRemoteScript();
  assert.include(script, "zoxide query t3code");
  assert.include(script, "git status --porcelain=v1 --untracked-files=all");
  assert.include(script, "git switch dev || exit 46");
  assert.include(script, "git pull --ff-only || exit 42");
  assert.include(
    script,
    "pnpm install --frozen-lockfile --config.confirmModulesPurge=false || exit 43",
  );
  assert.include(script, "pnpm run install:desktop:dev || exit 44");
  assert.include(script, "pnpm run release:fork || exit 44");
  assert.notInclude(script, "service-state.json");
  assert.include(script, "systemctl --user cat t3code.service");
  assert.include(script, "~/Library/LaunchAgents/com.t3tools.t3code.service.plist");
  assert.isUndefined(classifyRemoteExit(0));
  assert.equal(classifyRemoteExit(42), "pull");
  assert.equal(classifyRemoteExit(46), "preflight");
  assert.equal(classifyRemoteExit(255), "transport");
  assert.equal(classifyRemoteExit(9), "remote");
});

it("starts remote lanes and the local lane concurrently, while preserving summary order", async () => {
  const starts: string[] = [];
  const resolvers = new Map<string, (result: CommandResult) => void>();
  const { promise: threeStarted, resolve: markThreeStarted } = Promise.withResolvers<void>();
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: (request) => {
      const key = `${request.target}:${request.stage}`;
      starts.push(key);
      if (starts.length === 3) markThreeStarted();
      return new Promise((resolve) => resolvers.set(key, resolve));
    },
  };
  const promise = executeUpdatePlan(
    {
      remoteTargets: ["grey-mac", "ubuntu-dell"],
      local: { machine: "space-mac", desktop: true, ios: [] },
    },
    testDependencies(runner),
  );
  await threeStarted;
  assert.sameMembers(starts, ["grey-mac:remote", "ubuntu-dell:remote", "space-mac:pull"]);
  resolvers.get("ubuntu-dell:remote")?.(ok());
  resolvers.get("grey-mac:remote")?.(ok());
  resolvers.get("space-mac:pull")?.(ok());
  await Promise.resolve();
  resolvers.get("space-mac:dependencies")?.(ok());
  await Promise.resolve();
  resolvers.get("space-mac:desktop")?.(ok());
  const execution = await promise;
  assert.deepStrictEqual(
    execution.results.map(({ label }) => label),
    ["grey-mac desktop", "ubuntu-dell desktop", "space-mac desktop"],
  );
});

it("shares local prep, runs surfaces concurrently, and reports a failed desktop beside iOS", async () => {
  const requests: RunRequest[] = [];
  // Both surfaces must be in flight at once for this barrier to release, so a
  // regression back to serialized installs deadlocks instead of passing.
  let startedSurfaces = 0;
  let releaseSurfaces: (() => void) | undefined;
  const bothSurfacesStarted = new Promise<void>((resolve) => {
    releaseSurfaces = resolve;
  });
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      if (request.stage === "desktop" || request.stage === "ios") {
        startedSurfaces += 1;
        if (startedSurfaces === 2) releaseSurfaces?.();
        await bothSurfacesStarted;
      }
      return request.stage === "desktop"
        ? { ...ok(), exitCode: 12, stderrTail: "desktop failed" }
        : ok();
    },
  };
  const execution = await executeUpdatePlan(
    {
      remoteTargets: [],
      local: { machine: "space-mac", desktop: true, ios: ["iphone"] },
    },
    testDependencies(runner),
  );
  assert.deepStrictEqual(
    requests.map(({ stage }) => stage),
    ["pull", "dependencies", "desktop", "ios", "ios"],
  );
  assert.isTrue(requests.every((request) => request.interactiveTerminal === undefined));
  assert.deepStrictEqual(
    execution.results[0]?.stages.map(({ stage, status }) => [stage, status]),
    [
      ["preflight", "OK"],
      ["checkout", "OK"],
      ["pull", "OK"],
      ["dependencies", "OK"],
      ["desktop", "FAILED"],
      ["ios", "OK"],
    ],
  );
  assert.equal(resultExitCode(execution), 1);
});

it("moves a local background service to a fork build after the desktop install", async () => {
  const run = async (hasLocalService: boolean, desktopExitCode = 0) => {
    const commands: string[] = [];
    const runner: CommandRunner = {
      dryRun: false,
      cancel: () => undefined,
      run: async (request) => {
        if (request.stage === "desktop") commands.push(request.args.join(" "));
        return request.args.includes("install:desktop:dev")
          ? { ...ok(), exitCode: desktopExitCode }
          : ok();
      },
    };
    const execution = await executeUpdatePlan(
      { remoteTargets: [], local: { machine: "ubuntu-dell", desktop: true, ios: [] } },
      { ...testDependencies(runner), hasLocalService: () => hasLocalService },
    );
    return { commands, exitCode: resultExitCode(execution) };
  };
  assert.deepStrictEqual(await run(true), {
    commands: ["run install:desktop:dev", "run release:fork"],
    exitCode: 0,
  });
  assert.deepStrictEqual(await run(false), { commands: ["run install:desktop:dev"], exitCode: 0 });
  assert.deepStrictEqual(await run(true, 12), {
    commands: ["run install:desktop:dev"],
    exitCode: 1,
  });
});

it("hands only real TTY local iOS execution to the terminal", async () => {
  const terminal = fakeTerminal([]);
  const requests: RunRequest[] = [];
  const progress: string[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      progress.push(`run:${request.stage}:${String(request.interactiveTerminal === true)}`);
      return ok();
    },
  };
  const execution = await executeUpdatePlan(
    {
      remoteTargets: [],
      local: { machine: "space-mac", desktop: true, ios: ["iphone"] },
    },
    {
      ...testDependencies(runner),
      input: terminal.input,
      output: terminal.output,
      progress: {
        start: () => undefined,
        stage: (_id, stage) => progress.push(`stage:${stage}`),
        finish: (_id, status) => progress.push(`finish:${status}`),
        suspend: () => progress.push("suspend"),
        resume: () => progress.push("resume"),
        close: () => undefined,
      },
    },
  );

  assert.deepStrictEqual(
    requests.map(({ stage, interactiveTerminal }) => [stage, interactiveTerminal]),
    [
      ["pull", undefined],
      ["dependencies", undefined],
      ["desktop", undefined],
      ["ios", true],
      ["ios", true],
    ],
  );
  assert.deepStrictEqual(progress.slice(-7), [
    "stage:desktop + ios",
    "suspend",
    "run:desktop:false",
    "run:ios:true",
    "run:ios:true",
    "resume",
    "finish:OK",
  ]);
  assert.deepStrictEqual(terminal.rawModes, [false]);
  assert.equal(resultExitCode(execution), 0);
});

it("restores terminal ownership when interactive iOS execution rejects", async () => {
  const terminal = fakeTerminal([]);
  const progress: string[] = [];
  const failure = new Error("spawn failed");
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => progress.push("cancel"),
    run: async (request) => {
      if (request.stage === "ios") throw failure;
      return ok();
    },
  };

  let caught: unknown;
  try {
    await executeUpdatePlan(
      {
        remoteTargets: [],
        local: { machine: "space-mac", desktop: false, ios: ["iphone"] },
      },
      {
        ...testDependencies(runner),
        input: terminal.input,
        output: terminal.output,
        progress: {
          start: () => undefined,
          stage: () => undefined,
          finish: () => undefined,
          suspend: () => progress.push("suspend"),
          resume: () => progress.push("resume"),
          close: () => undefined,
        },
      },
    );
  } catch (error) {
    caught = error;
  }

  assert.equal(caught, failure);
  assert.deepStrictEqual(progress, ["suspend", "resume", "cancel"]);
  assert.deepStrictEqual(terminal.rawModes, [false]);
});

it("prep failure skips both selected local surfaces", async () => {
  const requests: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      return request.stage === "pull" ? { ...ok(), exitCode: 7 } : ok();
    },
  };
  const execution = await executeUpdatePlan(
    {
      remoteTargets: [],
      local: { machine: "space-mac", desktop: true, ios: ["iphone"] },
    },
    testDependencies(runner),
  );
  assert.deepStrictEqual(
    requests.map(({ stage }) => stage),
    ["pull"],
  );
  assert.deepStrictEqual(
    execution.results[0]?.stages.map(({ stage, status }) => [stage, status]),
    [
      ["preflight", "OK"],
      ["checkout", "OK"],
      ["pull", "FAILED"],
      ["dependencies", "SKIPPED"],
      ["desktop", "SKIPPED"],
      ["ios", "SKIPPED"],
    ],
  );
});

it("reports quiet progress without forwarding captured subprocess output", async () => {
  const progress: string[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async () => ({ ...ok(), stdoutTail: "hidden stdout", stderrTail: "hidden stderr" }),
  };
  const execution = await executeUpdatePlan(
    { remoteTargets: ["grey-mac"] },
    {
      ...testDependencies(runner),
      progress: {
        start: (_id, label, stage) => progress.push(`start:${label}:${stage}`),
        stage: () => undefined,
        finish: (_id, status) => progress.push(`finish:${status}`),
        suspend: () => undefined,
        resume: () => undefined,
        close: () => progress.push("close"),
      },
    },
  );
  assert.deepStrictEqual(progress, ["start:grey-mac desktop:checkout", "finish:OK"]);
  assert.isUndefined(execution.results[0]?.stages[0]?.tail);
});

it("suspends TTY progress redraws while an interactive child owns the terminal", () => {
  let written = "";
  const reporter = createProgressReporter(
    [
      ["remote-grey-mac", "grey-mac desktop"],
      ["local-space-mac", "space-mac iPhone"],
    ],
    { isTTY: true, write: (value) => (written += value) },
  );

  reporter.suspend();
  const suspendedOutput = written;
  reporter.stage("remote-grey-mac", "pull");
  reporter.finish("local-space-mac", "OK");
  assert.equal(written, suspendedOutput);

  reporter.resume();
  const resumedOutput = written.slice(suspendedOutput.length);
  assert.include(resumedOutput, "RUNNING grey-mac desktop — pull");
  assert.include(resumedOutput, "OK space-mac iPhone — OK");
  assert.isTrue(suspendedOutput.endsWith("[2A[J[?25h"));

  reporter.close();
  const closedOutput = written;
  reporter.close();
  assert.equal(written, closedOutput);
  assert.isTrue(written.endsWith("[?25h"));
});

it("retains failure log paths and prompts only for TTY failures unless forced", () => {
  const results = [
    {
      target: "grey-mac" as const,
      label: "grey-mac desktop",
      logPath: "/logs/grey.log",
      hasLog: true,
      stages: [{ stage: "pull" as const, status: "FAILED" as const }],
    },
  ];
  assert.deepStrictEqual(failureLogPaths(results), ["/logs/grey.log"]);
  assert.isTrue(shouldPromptForFailureLogs(results, true, true, false));
  assert.isFalse(shouldPromptForFailureLogs(results, false, true, false));
  assert.isFalse(shouldPromptForFailureLogs(results, true, false, false));
  assert.isFalse(shouldPromptForFailureLogs(results, true, true, true));
  assert.deepStrictEqual(
    failureLogPaths([{ ...results[0]!, stages: [{ stage: "pull", status: "CANCELLED" }] }]),
    [],
  );
});

it("treats q at the optional log prompt as no", async () => {
  const terminal = fakeTerminal(["q"]);
  assert.isFalse(await promptShowFailureLogs(terminal.input, terminal.output));
  assert.include(terminal.written(), "Show full logs for failed jobs?");
  assert.deepStrictEqual(terminal.rawModes, [true, false]);
});

it("keeps dry-run dependencies free of log paths", () => {
  const dependencies = createDefaultDependencies(createDryRunRunner([]));
  assert.isUndefined(dependencies.logRoot);
  assert.isUndefined(dependencies.runId);
});

it("preserves dry-run commands on TTY output", async () => {
  let written = "";
  const exitCode = await main(
    ["--local-machine", "space-mac", "--include-local-desktop", "--dry-run"],
    {
      isTTY: true,
      setRawMode: () => undefined,
      resume: () => undefined,
      pause: () => undefined,
      on: () => undefined,
      off: () => undefined,
    },
    { isTTY: true, write: (value) => (written += value) },
    "darwin",
  );
  assert.equal(exitCode, 0);
  assert.include(written, "$ 'git' 'pull' '--ff-only'");
  assert.include(written, "$ 'pnpm' 'run' 'install:desktop:dev'");
  assert.notInclude(written, "[1A");
});

it("cancels owned work and marks unfinished jobs cancelled", async () => {
  let resolveRun: ((result: CommandResult) => void) | undefined;
  let cancelCalls = 0;
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => {
      cancelCalls += 1;
      resolveRun?.({ exitCode: 130, stdoutTail: "", stderrTail: "", cancelled: true });
    },
    run: () => new Promise((resolve) => (resolveRun = resolve)),
  };
  const cancellation = new CancellationController();
  const promise = executeUpdatePlan(
    { remoteTargets: ["grey-mac"] },
    testDependencies(runner),
    cancellation,
  );
  await Promise.resolve();
  cancellation.cancel();
  const execution = await promise;
  assert.equal(cancelCalls, 1);
  assert.isTrue(execution.cancelled);
  assert.equal(execution.results[0]?.stages[0]?.status, "CANCELLED");
  assert.equal(resultExitCode(execution), 130);
});

it("runs every preflight concurrently before starting any mutation", async () => {
  const starts: string[] = [];
  const preflightResolvers = new Map<string, (result: CommandResult) => void>();
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: (request) => {
      const key = `${request.target}:${request.stage}`;
      starts.push(key);
      if (request.stage === "preflight" && request.target !== "space-mac") {
        return new Promise((resolve) => preflightResolvers.set(request.target, resolve));
      }
      if (request.stage === "preflight") {
        return Promise.resolve({
          ...ok(),
          stdoutTail: request.args.includes("symbolic-ref") ? "dev\n" : "",
        });
      }
      return Promise.resolve(ok());
    },
  };
  const dependencies = {
    ...testDependencies(runner),
    defensiveRevalidation: false,
    inspectPlan: undefined,
  };
  const promise = executeUpdatePlan(
    {
      remoteTargets: ["grey-mac", "ubuntu-dell"],
      local: { machine: "space-mac", desktop: true, ios: [] },
    },
    dependencies,
  );
  await Promise.resolve();
  assert.sameMembers(starts, [
    "grey-mac:preflight",
    "ubuntu-dell:preflight",
    "space-mac:preflight",
  ]);
  assert.isFalse(starts.some((value) => value.endsWith(":remote") || value.endsWith(":pull")));
  preflightResolvers.get("grey-mac")?.({
    ...ok(),
    stdoutTail: ["", "__T3_PREFLIGHT_V1__", "/repo", "dev", "0", ""].join("\0"),
  });
  preflightResolvers.get("ubuntu-dell")?.({
    ...ok(),
    stdoutTail: ["", "__T3_PREFLIGHT_V1__", "/repo", "dev", "0", ""].join("\0"),
  });
  await promise;
  assert.isTrue(starts.some((value) => value === "grey-mac:remote"));
  assert.isTrue(starts.some((value) => value === "space-mac:pull"));
});

it("derives remote dirty state and tolerates shell startup output", async () => {
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async () => ({
      ...ok(),
      stdoutTail: `startup banner\n${["", "__T3_PREFLIGHT_V1__", "/repo", "dev", "1", ""].join(
        "\0",
      )}`,
    }),
  };
  const preflights = await preflightUpdatePlan(
    { remoteTargets: ["grey-mac"] },
    testDependencies(runner),
  );
  assert.deepStrictEqual(preflights[0]?.stage, {
    stage: "preflight",
    status: "FAILED",
    detail: "checkout is dirty",
  });
});

it("batches clean non-dev approvals unchecked and skips declined targets", async () => {
  const terminal = fakeTerminal([" ", "\r"]);
  const decisions = await decidePreflights(
    [
      {
        target: "grey-mac",
        local: false,
        checkout: "/grey",
        branch: "main",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
      {
        target: "ubuntu-dell",
        local: false,
        checkout: "/ubuntu",
        branch: "feature",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
    ],
    terminal.input,
    terminal.output,
  );
  assert.include(terminal.written(), "[ ] grey-mac (main → dev)");
  assert.include(terminal.written(), "[ ] ubuntu-dell (feature → dev)");
  assert.deepStrictEqual(
    decisions.map(({ preflight, approved, skipDetail }) => [
      preflight.target,
      approved,
      skipDetail,
    ]),
    [
      ["grey-mac", true, undefined],
      ["ubuntu-dell", false, "dev switch declined"],
    ],
  );
});

it("reports mixed preflight issues before confirming and mutating a partial fleet", async () => {
  const terminal = fakeTerminal([" ", "\r", "y"]);
  const events: string[] = [];
  const requests: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      return ok();
    },
  };
  const output: TerminalOutput = {
    isTTY: true,
    write: (value) => {
      events.push(`output:${value}`);
      terminal.output.write(value);
    },
  };
  const plan = {
    remoteTargets: ["grey-mac", "ubuntu-dell"] as const,
    local: { machine: "space-mac" as const, desktop: true, ios: ["iphone" as const] },
  };
  const dependencies: UpdateDependencies = {
    ...testDependencies(runner),
    input: terminal.input,
    output,
    log: (line) => events.push(`log:${line}`),
    inspectPlan: async () => [
      {
        target: "grey-mac",
        local: false,
        checkout: "/grey",
        branch: "dev",
        dirty: true,
        stage: { stage: "preflight", status: "FAILED", detail: "checkout is dirty" },
      },
      {
        target: "ubuntu-dell",
        local: false,
        checkout: "/ubuntu",
        branch: "feature",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
      {
        target: "space-mac",
        local: true,
        checkout: "/space",
        branch: "dev",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
    ],
  };

  const prepared = await prepareUpdatePlan(plan, dependencies);
  assert.deepStrictEqual(requests, []);
  const issueIndex = events.findIndex((event) => event.includes("Preflight issues"));
  const selectorIndex = events.findIndex((event) => event.includes("Switch clean targets to dev?"));
  const partialIndex = events.findIndex((event) => event.includes("Partial update plan"));
  const continueIndex = events.findIndex((event) =>
    event.includes("Continue with the 2 remaining"),
  );
  assert.isAtLeast(issueIndex, 0);
  assert.isAbove(selectorIndex, issueIndex);
  assert.isAbove(partialIndex, selectorIndex);
  assert.isAbove(continueIndex, partialIndex);
  assert.include(events.join("\n"), "BLOCKED grey-mac desktop — checkout is dirty");
  assert.include(events.join("\n"), "SWITCH  ubuntu-dell desktop — feature → dev");
  assert.deepStrictEqual(
    prepared.decisions.map(({ preflight, approved }) => [preflight.target, approved]),
    [
      ["grey-mac", false],
      ["ubuntu-dell", true],
      ["space-mac", true],
    ],
  );

  const execution = await executePreparedUpdatePlan(prepared, dependencies);
  assert.isTrue(requests.every((request) => request.target !== "grey-mac"));
  assert.isTrue(requests.some((request) => request.target === "ubuntu-dell"));
  assert.isTrue(requests.some((request) => request.target === "space-mac"));
  assert.equal(resultExitCode(execution), 1);
});

it("defaults a partial fleet to cancellation before any mutation", async () => {
  const terminal = fakeTerminal(["\r"]);
  const logRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-update-cancel-"));
  const runDir = NodePath.join(logRoot, "run");
  const preflightLog = NodePath.join(runDir, "remote-grey-mac.log");
  NodeFS.mkdirSync(runDir);
  NodeFS.writeFileSync(preflightLog, "preflight");
  const requests: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      return ok();
    },
  };
  let caught: unknown;
  try {
    await executeUpdatePlan(
      { remoteTargets: ["grey-mac", "ubuntu-dell"] },
      {
        ...testDependencies(runner),
        input: terminal.input,
        output: terminal.output,
        inspectPlan: async () => [
          {
            target: "grey-mac",
            local: false,
            checkout: "/grey",
            branch: "dev",
            dirty: true,
            stage: { stage: "preflight", status: "FAILED", detail: "checkout is dirty" },
            logPath: preflightLog,
            hasLog: true,
          },
          {
            target: "ubuntu-dell",
            local: false,
            checkout: "/ubuntu",
            branch: "dev",
            dirty: false,
            stage: { stage: "preflight", status: "OK" },
          },
        ],
      },
    );
  } catch (error) {
    caught = error;
  }

  assert.instanceOf(caught, MachineUpdateError);
  assert.equal((caught as MachineUpdateError).exitCode, 130);
  assert.match((caught as MachineUpdateError).message, /Cancelled before updates/);
  assert.deepStrictEqual(requests, []);
  assert.include(terminal.written(), "Continue with the 1 remaining environment? [y/N]");
  assert.deepStrictEqual(terminal.rawModes, [true, false]);
  assert.isFalse(NodeFS.existsSync(preflightLog));
  assert.isFalse(NodeFS.existsSync(runDir));
  NodeFS.rmSync(logRoot, { recursive: true, force: true });
});

it("asks before continuing after a clean non-dev switch is declined", async () => {
  const terminal = fakeTerminal(["\r", "y"]);
  const requests: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      return ok();
    },
  };
  const dependencies: UpdateDependencies = {
    ...testDependencies(runner),
    input: terminal.input,
    output: terminal.output,
    inspectPlan: async () => [
      {
        target: "grey-mac",
        local: false,
        checkout: "/grey",
        branch: "main",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
      {
        target: "ubuntu-dell",
        local: false,
        checkout: "/ubuntu",
        branch: "dev",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
    ],
  };

  const execution = await executeUpdatePlan(
    { remoteTargets: ["grey-mac", "ubuntu-dell"] },
    dependencies,
  );
  assert.include(terminal.written(), "Switch clean targets to dev?");
  assert.include(terminal.written(), "Continue with the 1 remaining environment? [y/N]");
  assert.isTrue(requests.every((request) => request.target === "ubuntu-dell"));
  assert.deepStrictEqual(
    execution.results.map(({ target, stages }) => [target, stages[0]?.status]),
    [
      ["grey-mac", "SKIPPED"],
      ["ubuntu-dell", "OK"],
    ],
  );
  assert.equal(resultExitCode(execution), 0);
});

it("does not ask to continue when every selected environment is blocked", async () => {
  const terminal = fakeTerminal([]);
  const requests: RunRequest[] = [];
  const execution = await executeUpdatePlan(
    { remoteTargets: ["grey-mac"] },
    {
      ...testDependencies({
        dryRun: false,
        cancel: () => undefined,
        run: async (request) => {
          requests.push(request);
          return ok();
        },
      }),
      input: terminal.input,
      output: terminal.output,
      inspectPlan: async () => [
        {
          target: "grey-mac",
          local: false,
          checkout: "/grey",
          branch: "dev",
          dirty: true,
          stage: { stage: "preflight", status: "FAILED", detail: "checkout is dirty" },
        },
      ],
    },
  );

  assert.deepStrictEqual(requests, []);
  assert.notInclude(terminal.written(), "Continue with");
  assert.equal(resultExitCode(execution), 1);
});

it("never mutates a declined clean non-dev target", async () => {
  const requests: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      return ok();
    },
  };
  const execution = await executeUpdatePlan(
    { remoteTargets: ["grey-mac"] },
    {
      ...testDependencies(runner),
      inspectPlan: async () => [
        {
          target: "grey-mac",
          local: false,
          checkout: "/repo",
          branch: "main",
          dirty: false,
          stage: { stage: "preflight", status: "OK" },
        },
      ],
    },
  );
  assert.deepStrictEqual(requests, []);
  assert.equal(resultExitCode(execution), 0);
  assert.equal(execution.results[0]?.stages[0]?.status, "SKIPPED");
});

it("cancels a pending preflight without starting mutation", async () => {
  let resolvePreflight: ((result: CommandResult) => void) | undefined;
  let cancelCalls = 0;
  const mutations: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => {
      cancelCalls += 1;
      resolvePreflight?.({ ...ok(), exitCode: 130, cancelled: true });
    },
    run: (request) => {
      if (request.stage !== "preflight") {
        mutations.push(request);
        return Promise.resolve(ok());
      }
      return new Promise((resolve) => (resolvePreflight = resolve));
    },
  };
  const cancellation = new CancellationController();
  const dependencies = { ...testDependencies(runner), inspectPlan: undefined };
  const promise = executeUpdatePlan({ remoteTargets: ["grey-mac"] }, dependencies, cancellation);
  await Promise.resolve();
  cancellation.cancel();
  const execution = await promise;
  assert.equal(cancelCalls, 1);
  assert.deepStrictEqual(mutations, []);
  assert.equal(execution.results[0]?.stages[0]?.status, "CANCELLED");
  assert.equal(resultExitCode(execution), 130);
});

it("cancels the branch-switch prompt and restores terminal state", async () => {
  const terminal = fakeTerminal([]);
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async () => ok(),
  };
  const cancellation = new CancellationController();
  const pending = prepareUpdatePlan(
    { remoteTargets: ["grey-mac"] },
    {
      ...testDependencies(runner),
      input: terminal.input,
      output: terminal.output,
      inspectPlan: async () => [
        {
          target: "grey-mac",
          local: false,
          checkout: "/repo",
          branch: "main",
          dirty: false,
          stage: { stage: "preflight", status: "OK" },
        },
      ],
    },
    cancellation,
  );
  const outcome = pending.then(
    () => "resolved",
    (error: unknown) => error,
  );
  await Promise.resolve();
  cancellation.cancel();
  const error = await outcome;
  assert.instanceOf(error, MachineUpdateError);
  assert.match((error as MachineUpdateError).message, /Cancelled/);
  assert.deepStrictEqual(terminal.rawModes, [true, false]);
});

it("builds progress rows only for approved targets", () => {
  assert.deepStrictEqual(
    buildProgressRows({
      plan: {
        remoteTargets: ["grey-mac", "ubuntu-dell"],
        local: { machine: "space-mac", desktop: true, ios: ["iphone"] },
      },
      decisions: [
        {
          approved: true,
          preflight: {
            target: "grey-mac",
            local: false,
            stage: { stage: "preflight", status: "OK" },
          },
        },
        {
          approved: false,
          preflight: {
            target: "ubuntu-dell",
            local: false,
            stage: { stage: "preflight", status: "FAILED" },
          },
        },
        {
          approved: false,
          preflight: {
            target: "space-mac",
            local: true,
            stage: { stage: "preflight", status: "SKIPPED" },
          },
        },
      ],
    }),
    [["remote-grey-mac", "grey-mac desktop"]],
  );
});

it("finishes branch decisions before progress and mutation start", async () => {
  const terminal = fakeTerminal([" ", "\r"]);
  const events: string[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      events.push(`run:${request.stage}`);
      return ok();
    },
  };
  const dependencies: UpdateDependencies = {
    ...testDependencies(runner),
    input: terminal.input,
    output: terminal.output,
    inspectPlan: async () => [
      {
        target: "grey-mac",
        local: false,
        checkout: "/repo",
        branch: "main",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
    ],
  };
  const prepared = await prepareUpdatePlan({ remoteTargets: ["grey-mac"] }, dependencies);
  assert.deepStrictEqual(events, []);
  assert.notInclude(terminal.written(), "Continue with");
  assert.notInclude(terminal.written(), "[1A");
  await executePreparedUpdatePlan(prepared, dependencies);
  assert.deepStrictEqual(events, ["run:remote"]);
});

it("prints and retains logs only for failed targets", () => {
  const lines: string[] = [];
  printSummary(
    [
      {
        target: "grey-mac",
        label: "grey-mac desktop",
        logPath: "/logs/declined.log",
        hasLog: true,
        stages: [{ stage: "preflight", status: "SKIPPED" }],
      },
      {
        target: "ubuntu-dell",
        label: "ubuntu-dell desktop",
        logPath: "/logs/failed.log",
        hasLog: true,
        stages: [{ stage: "preflight", status: "FAILED" }],
      },
    ],
    (line) => lines.push(line),
  );
  assert.notInclude(lines.join("\n"), "/logs/declined.log");
  assert.include(lines.join("\n"), "/logs/failed.log");
});

it("skips clean non-dev targets non-interactively and fails dirty targets", async () => {
  const decisions = await decidePreflights(
    [
      {
        target: "grey-mac",
        local: false,
        checkout: "/grey",
        branch: "main",
        dirty: false,
        stage: { stage: "preflight", status: "OK" },
      },
      {
        target: "ubuntu-dell",
        local: false,
        checkout: "/ubuntu",
        branch: "dev",
        dirty: true,
        stage: { stage: "preflight", status: "FAILED", detail: "checkout is dirty" },
      },
    ],
    {
      isTTY: false,
      resume: () => undefined,
      pause: () => undefined,
      on: () => undefined,
      off: () => undefined,
    },
    { isTTY: false, write: () => undefined },
  );
  assert.equal(decisions[0]?.skipDetail, "non-TTY non-dev target");
  assert.isFalse(decisions[0]?.approved);
  assert.isFalse(decisions[1]?.approved);
});

it("reports issues early and continues eligible targets non-interactively", async () => {
  const lines: string[] = [];
  const requests: RunRequest[] = [];
  let output = "";
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      return ok();
    },
  };
  const execution = await executeUpdatePlan(
    {
      remoteTargets: ["grey-mac", "ubuntu-dell"],
      local: { machine: "space-mac", desktop: true, ios: [] },
    },
    {
      ...testDependencies(runner, lines),
      input: {
        isTTY: false,
        resume: () => undefined,
        pause: () => undefined,
        on: () => undefined,
        off: () => undefined,
      },
      output: { isTTY: false, write: (value) => (output += value) },
      inspectPlan: async () => [
        {
          target: "grey-mac",
          local: false,
          checkout: "/grey",
          branch: "main",
          dirty: false,
          stage: { stage: "preflight", status: "OK" },
        },
        {
          target: "ubuntu-dell",
          local: false,
          checkout: "/ubuntu",
          branch: "dev",
          dirty: true,
          stage: { stage: "preflight", status: "FAILED", detail: "checkout is dirty" },
        },
        {
          target: "space-mac",
          local: true,
          checkout: "/space",
          branch: "dev",
          dirty: false,
          stage: { stage: "preflight", status: "OK" },
        },
      ],
    },
  );

  assert.include(lines.join("\n"), "SKIP    grey-mac desktop — main (non-dev, non-TTY)");
  assert.include(lines.join("\n"), "BLOCKED ubuntu-dell desktop — checkout is dirty");
  assert.equal(output, "");
  assert.isTrue(requests.every((request) => request.target === "space-mac"));
  assert.equal(resultExitCode(execution), 1);
});

it("dry-run ignores the real checkout and defaults to synthetic clean dev", async () => {
  const lines: string[] = [];
  const execution = await executeUpdatePlan(
    { remoteTargets: [], local: { machine: "space-mac", desktop: true, ios: [] } },
    {
      ...testDependencies(createDryRunRunner([], (line) => lines.push(line))),
      env: { T3CODE_REPO: "/real/checkout" },
      pathExists: () => {
        throw new Error("dry-run must not inspect the filesystem");
      },
      inspectPlan: undefined,
      defensiveRevalidation: true,
    },
  );
  assert.equal(execution.results[0]?.stages[0]?.status, "OK");
  assert.isTrue(lines.some((line) => line.includes("(cwd: /synthetic/t3code)")));
  assert.isFalse(lines.some((line) => line.includes("/real/checkout")));
});

it("switches an approved local non-dev target before mutation", async () => {
  const requests: RunRequest[] = [];
  let branch = "main";
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      if (request.command === "git" && request.args[0] === "switch") branch = "dev";
      if (request.command === "git" && request.args.includes("symbolic-ref")) {
        return { ...ok(), stdoutTail: `${branch}\n` };
      }
      return ok();
    },
  };
  const execution = await executePreparedUpdatePlan(
    {
      plan: {
        remoteTargets: [],
        local: { machine: "space-mac", desktop: true, ios: [] },
      },
      decisions: [
        {
          approved: true,
          preflight: {
            target: "space-mac",
            local: true,
            checkout: "/repo",
            branch: "main",
            dirty: false,
            stage: { stage: "preflight", status: "OK" },
          },
        },
      ],
    },
    { ...testDependencies(runner), defensiveRevalidation: true },
  );
  assert.isTrue(requests.some((request) => request.args[0] === "switch"));
  assert.equal(resultExitCode(execution), 0);
});

it("blocks mutation when checkout state changes after preflight", async () => {
  const requests: RunRequest[] = [];
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) => {
      requests.push(request);
      if (request.command === "git" && request.args[0] === "status") {
        return { ...ok(), stdoutTail: "?? changed.txt\n" };
      }
      if (request.command === "git" && request.args.includes("symbolic-ref")) {
        return { ...ok(), stdoutTail: "dev\n" };
      }
      return ok();
    },
  };
  const execution = await executeUpdatePlan(
    { remoteTargets: [], local: { machine: "space-mac", desktop: true, ios: [] } },
    { ...testDependencies(runner), defensiveRevalidation: true },
  );
  assert.isFalse(requests.some((request) => request.stage === "pull"));
  assert.deepStrictEqual(
    execution.results[0]?.stages.map(({ stage, status }) => [stage, status]),
    [
      ["preflight", "OK"],
      ["checkout", "OK"],
      ["preflight", "FAILED"],
      ["pull", "SKIPPED"],
      ["dependencies", "SKIPPED"],
      ["desktop", "SKIPPED"],
    ],
  );
});

it("reports cancellation during defensive revalidation as cancelled", async () => {
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    run: async (request) =>
      request.command === "git" && request.args[0] === "status"
        ? { ...ok(), exitCode: 130, cancelled: true }
        : { ...ok(), stdoutTail: "dev\n" },
  };
  const execution = await executeUpdatePlan(
    { remoteTargets: [], local: { machine: "space-mac", desktop: true, ios: [] } },
    { ...testDependencies(runner), defensiveRevalidation: true },
  );
  assert.deepStrictEqual(
    execution.results[0]?.stages.map(({ stage, status }) => [stage, status]),
    [
      ["preflight", "OK"],
      ["checkout", "OK"],
      ["preflight", "CANCELLED"],
      ["pull", "CANCELLED"],
      ["dependencies", "CANCELLED"],
      ["desktop", "CANCELLED"],
    ],
  );
  assert.equal(resultExitCode(execution), 130);
});

it("exposes logs from defensive revalidation failures", async () => {
  const runner: CommandRunner = {
    dryRun: false,
    cancel: () => undefined,
    hasLog: () => true,
    run: async (request) =>
      request.command === "git" && request.args[0] === "status"
        ? { ...ok(), stdoutTail: "?? changed.txt\n" }
        : { ...ok(), stdoutTail: "dev\n" },
  };
  const execution = await executeUpdatePlan(
    { remoteTargets: [], local: { machine: "space-mac", desktop: true, ios: [] } },
    {
      ...testDependencies(runner),
      defensiveRevalidation: true,
      logRoot: "/logs",
      runId: "test",
    },
  );
  assert.deepStrictEqual(failureLogPaths(execution.results), ["/logs/test/local-space-mac.log"]);
});

it("dry-run reports synthetic preflight failures early", async () => {
  const lines: string[] = [];
  const execution = await executeUpdatePlan(
    { remoteTargets: ["grey-mac"] },
    {
      ...testDependencies(
        createDryRunRunner(parseSimulatedFailures(["grey-mac:preflight"])),
        lines,
      ),
      inspectPlan: undefined,
    },
  );
  assert.include(lines.join("\n"), "Preflight issues");
  assert.include(lines.join("\n"), "BLOCKED grey-mac desktop");
  assert.deepStrictEqual(
    execution.results[0]?.stages.map(({ stage, status }) => [stage, status]),
    [
      ["preflight", "FAILED"],
      ["checkout", "SKIPPED"],
      ["pull", "SKIPPED"],
      ["dependencies", "SKIPPED"],
      ["desktop", "SKIPPED"],
    ],
  );
});

it("dry-run is synthetic, invokes only its fake runner, and simulates all lanes", async () => {
  const lines: string[] = [];
  const requests: RunRequest[] = [];
  const suspensions: string[] = [];
  const terminal = fakeTerminal([]);
  const dryRunner = createDryRunRunner(
    parseSimulatedFailures(["grey-mac:pull", "space-mac:desktop"]),
    (line) => lines.push(line),
  );
  const runner: CommandRunner = {
    ...dryRunner,
    run: (request) => {
      requests.push(request);
      return dryRunner.run(request);
    },
  };
  const execution = await executeUpdatePlan(
    {
      remoteTargets: ["grey-mac"],
      local: { machine: "space-mac", desktop: true, ios: ["iphone", "ipad"] },
    },
    {
      ...testDependencies(runner),
      input: terminal.input,
      output: terminal.output,
      progress: {
        start: () => undefined,
        stage: () => undefined,
        finish: () => undefined,
        suspend: () => suspensions.push("suspend"),
        resume: () => suspensions.push("resume"),
        close: () => undefined,
      },
    },
  );
  assert.isTrue(requests.every((request) => request.interactiveTerminal === undefined));
  assert.deepStrictEqual(suspensions, []);
  assert.deepStrictEqual(terminal.rawModes, []);
  assert.isTrue(lines.some((line) => line.startsWith("$ 'ssh'")));
  assert.isTrue(lines.some((line) => line.includes("install:desktop:dev")));
  assert.deepStrictEqual(
    lines.filter((line) => line.includes("ios:local:")),
    [
      "$ 'pnpm' 'run' 'ios:local:prebuild' (cwd: /repo)",
      "$ 'env' 'T3CODE_IOS_DEVICE=Bartosz Dec’s iPhone' 'pnpm' 'run' 'ios:local:install' (cwd: /repo)",
      "$ 'env' 'T3CODE_IOS_DEVICE=Bartosz’s iPad' 'pnpm' 'run' 'ios:local:install' (cwd: /repo)",
    ],
  );
  assert.deepStrictEqual(
    execution.results[0]?.stages.map(({ stage, status }) => [stage, status]),
    [
      ["preflight", "OK"],
      ["checkout", "OK"],
      ["pull", "FAILED"],
      ["dependencies", "SKIPPED"],
      ["desktop", "SKIPPED"],
    ],
  );
  assert.deepStrictEqual(
    execution.results[1]?.stages.map(({ stage, status }) => [stage, status]),
    [
      ["preflight", "OK"],
      ["checkout", "OK"],
      ["pull", "OK"],
      ["dependencies", "OK"],
      ["desktop", "FAILED"],
      ["ios", "OK"],
    ],
  );
  assert.deepStrictEqual(failureLogPaths(execution.results), []);
});
