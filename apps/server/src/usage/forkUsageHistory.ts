// Fork: converts the fork's saved usage history to upstream's v22 layout, once. Upstream's reader
// works in its own directory, because older fork builds used its file names for another layout and
// it deletes superseded versions: the old files must stay for an older build.
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Pinned: upstream's reader migrates this version itself after it moves on. */
const CONVERTED_VERSION = 22;
const CONVERTED_FILE_NAME = `usage-scan-cache-v${CONVERTED_VERSION}.json`;
const NEWEST_FORK_VERSION = 23;
const SNAPSHOT_NAME = /^usage-scan-cache(?:-v(\d+))?\.json$/;

export const usageHistoryDirectory = (path: Pick<Path.Path, "join">, stateDir: string) =>
  path.join(stateDir, "usage", "history");

const Row = Schema.Array(Schema.Unknown);
const ForkFile = Schema.Struct({
  p: Schema.String,
  r: Schema.Array(Row),
  t: Schema.Array(Row),
  // Only fork builds wrote these counts, so they also tell the two layouts apart.
  x: Schema.Number,
  tx: Schema.Number,
  xd: Schema.optional(Schema.Array(Schema.Number)),
  txd: Schema.optional(Schema.Array(Schema.Number)),
  reparse: Schema.optional(Schema.Boolean),
});
type ForkFile = typeof ForkFile.Type;
const isForkFile = Schema.is(ForkFile);

const Snapshot = Schema.StructWithRest(
  Schema.Struct({
    version: Schema.Number,
    files: Schema.Record(Schema.String, Schema.Unknown),
    grokTurnFallback: Schema.optional(Schema.Unknown),
    piCacheWrite1h: Schema.optional(Schema.Unknown),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
type Snapshot = typeof Snapshot.Type;
const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot));

/** Fork columns: ..., rateModel (11), provisional (12), one-hour writes (13), turn (14), calls (15). */
const isEstimate = (row: readonly unknown[]) => row[12] === 1;

function convertRow(row: readonly unknown[]): readonly unknown[] {
  const oneHour = row[13] ?? 0;
  const turnId = row[14] ?? null;
  const calls = row[15];
  // Fork v4 rows predate the speed and rate-model columns.
  const converted = [...row.slice(0, 10), row[10] ?? 0, row[11] ?? null];
  if (calls !== undefined) return [...converted, turnId, oneHour, calls];
  if (oneHour !== 0) return [...converted, turnId, oneHour];
  return turnId === null ? converted : [...converted, turnId];
}

/** Whether the fork build that saved the entry parsed its transcript with an outdated reducer. */
function needsReparse(entry: ForkFile, snapshot: Snapshot): boolean {
  const { version } = snapshot;
  return (
    entry.reparse === true ||
    (entry.p === "codex" && (version < 18 || entry.x + entry.tx > 0)) ||
    (entry.p === "claude" && version < 21) ||
    (entry.p === "grok" && (version < 22 || snapshot.grokTurnFallback !== true)) ||
    (entry.p === "pi" && snapshot.piCacheWrite1h !== true)
  );
}

/**
 * Upstream's layout for one saved transcript. A gateway estimate goes when the response's real
 * usage was saved too, since upstream would add the two together; any other estimate keeps its tokens.
 */
function convertFile(entry: ForkFile, snapshot: Snapshot, realKeys: ReadonlySet<unknown>) {
  const { x: _x, tx: _tx, xd = [], txd = [], reparse: _reparse, ...rest } = entry;
  const convertRows = (rows: ForkFile["r"]) =>
    rows.filter((row) => !isEstimate(row) || !realKeys.has(row[8])).map(convertRow);
  const malformed = [...xd, ...txd];
  return {
    ...rest,
    r: convertRows(entry.r),
    t: convertRows(entry.t),
    mr: malformed.length,
    ...(malformed.length === 0 ? {} : { mt: malformed }),
    // No transcript has size -1, so a surviving one is read again and a deleted one keeps its rows.
    ...(needsReparse(entry, snapshot) ? { s: -1, o: 0, gl: 0, gh: 0, cs: null } : {}),
  };
}

function* encodeConverted(snapshot: Snapshot, realKeys: ReadonlySet<unknown>): Iterable<string> {
  const { files, ...root } = snapshot;
  yield '{"files":{';
  let separator = "";
  for (const [path, entry] of Object.entries(files)) {
    const converted = isForkFile(entry) ? convertFile(entry, snapshot, realKeys) : entry;
    yield `${separator}${JSON.stringify(path)}:${JSON.stringify(converted)}`;
    separator = ",";
  }
  yield `},${JSON.stringify({ ...root, version: CONVERTED_VERSION }).slice(1)}`;
}

const isForkSnapshot = (snapshot: Snapshot) =>
  snapshot.version <= NEWEST_FORK_VERSION && Object.values(snapshot.files).some(isForkFile);

/**
 * Fills the history directory from the newest saved history in the state directory, unless it
 * already holds a snapshot. The snapshot is written last, so an interrupted run starts over.
 * Fails rather than let the reader save an empty history that would count as converted.
 */
export const convertForkUsageHistory = Effect.fn("convertForkUsageHistory")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = usageHistoryDirectory(path, stateDir);
  const listed = (directory: string) =>
    fs
      .readDirectory(directory)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<string[]>([])));
  if ((yield* listed(target)).some((name) => SNAPSHOT_NAME.test(name))) return;

  const candidates = (yield* listed(stateDir))
    .flatMap((name) => {
      const match = SNAPSHOT_NAME.exec(name);
      return match === null ? [] : [{ name, version: Number(match[1] ?? 4) }];
    })
    .sort((a, b) => b.version - a.version);

  for (const { name } of candidates) {
    const read = (fileName: string) =>
      fs.readFileString(path.join(stateDir, fileName)).pipe(
        Effect.flatMap((raw) => decodeSnapshot(raw)),
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.logWarning("Saved usage history could not be read.", { fileName, cause }).pipe(
              Effect.as(undefined),
            ),
        }),
      );
    const snapshot = yield* read(name);
    if (snapshot === undefined) continue;
    const changesName = `${name}.changes`;
    const saved = yield* read(changesName).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    );
    // A crash can leave the changes of a replaced snapshot behind.
    const changes = saved?.baseId === snapshot.baseId ? saved : undefined;

    const backup = path.join(target, "fork-backup");
    yield* fs.makeDirectory(backup, { recursive: true });
    yield* fs.copyFile(path.join(stateDir, name), path.join(backup, name));
    if (changes !== undefined) {
      yield* fs.copyFile(path.join(stateDir, changesName), path.join(backup, changesName));
    }

    // An upstream build's own history is already in a layout its reader accepts.
    const isFork = isForkSnapshot(snapshot);
    const documents = changes === undefined ? [snapshot] : [snapshot, changes];
    const realKeys = new Set<unknown>();
    if (isFork) {
      for (const document of documents) {
        for (const entry of Object.values(document.files)) {
          if (!isForkFile(entry)) continue;
          for (const rows of [entry.r, entry.t]) {
            for (const row of rows) if (row[8] !== null && !isEstimate(row)) realKeys.add(row[8]);
          }
        }
      }
    }
    const write = (document: Snapshot, fileName: string) =>
      writeFileStringAtomically({
        filePath: path.join(target, fileName),
        contents: isFork ? encodeConverted(document, realKeys) : JSON.stringify(document),
      });
    const convertedName = isFork ? CONVERTED_FILE_NAME : name;
    if (changes !== undefined) yield* write(changes, `${convertedName}.changes`);
    yield* write(snapshot, convertedName);
    yield* Effect.logInfo("Converted saved usage history to upstream's format.", {
      source: name,
      transcripts: Object.keys(snapshot.files).length,
    });
    return;
  }
});
