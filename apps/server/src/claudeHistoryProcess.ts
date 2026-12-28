import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";

export type ClaudeHistoryMethod = "getSessionMessages" | "getSubagentMessages" | "forkSession";

export class ClaudeHistoryProcessError extends Schema.TaggedError<ClaudeHistoryProcessError>()(
  "ClaudeHistoryProcessError",
  {
    method: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude history ${this.method} failed: ${this.detail}`;
  }
}

const encodeHistoryOptions = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * The SDK resolves session storage from `CLAUDE_CONFIG_DIR`, so callers pin it to the provider
 * instance's config directory rather than the server's environment. Node and Electron run the
 * bundled worker; the single-executable hosts it as its `__claude-history` subcommand.
 */
export const runClaudeHistoryProcess = Effect.fn("runClaudeHistoryProcess")(function* (input: {
  readonly method: ClaudeHistoryMethod;
  readonly sessionId: string;
  readonly options: object;
  readonly environment: NodeJS.ProcessEnv;
  readonly timeout?: Duration.Input;
}) {
  const executablePath = yield* HostProcess.ExecutablePath;
  const workerArguments = (yield* HostProcess.IsExecutable)
    ? ["__claude-history"]
    : [
        yield* (yield* Path.Path)
          .fromFileUrl(
            new URL(
              import.meta.url.endsWith(".ts")
                ? "./claude-history-worker.ts"
                : "./claude-history-worker.mjs",
              import.meta.url,
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ClaudeHistoryProcessError({
                  method: input.method,
                  detail: "The history worker path is unavailable.",
                  cause,
                }),
            ),
          ),
      ];
  const result = yield* spawnAndCollect(
    executablePath,
    ChildProcess.make(
      executablePath,
      [...workerArguments, input.method, input.sessionId, encodeHistoryOptions(input.options)],
      { env: { ...input.environment, ELECTRON_RUN_AS_NODE: "1" } },
    ),
    // Complete session histories have no status-probe size limit; stderr stays bounded.
    input.method === "forkSession" ? undefined : { maxStdoutBytes: Number.POSITIVE_INFINITY },
  ).pipe(
    Effect.timeout(input.timeout ?? "30 seconds"),
    Effect.mapError(
      (cause) =>
        new ClaudeHistoryProcessError({
          method: input.method,
          detail: "The history worker could not run.",
          cause,
        }),
    ),
  );
  if (result.code !== 0) {
    return yield* new ClaudeHistoryProcessError({
      method: input.method,
      detail: result.stderr.trim() || `The history worker exited with code ${result.code}.`,
    });
  }
  return result.stdout;
});
