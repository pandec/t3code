import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import type { SQLiteDatabase } from "expo-sqlite";
import * as NodeSqlite from "node:sqlite";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import * as MobileDatabase from "./mobile-database";

function sqliteValue(value: unknown): NodeSqlite.SQLInputValue {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  throw new Error("Unsupported SQLite test parameter.");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function makeCacheDatabase(
  options: {
    readonly incrementalAutoVacuum?: boolean;
    readonly failAutoVacuumConversion?: boolean;
    readonly failAutoVacuumOutcomeWrite?: boolean;
    readonly preferenceWriteGate?: Promise<void>;
    readonly onPreferenceWriteStarted?: () => void;
    readonly onPreferenceWriteFinished?: () => void;
    readonly onClose?: () => void;
  } = {},
) {
  const sqlite = new NodeSqlite.DatabaseSync(":memory:");
  const executedSql: string[] = [];
  if (options.incrementalAutoVacuum !== false) {
    sqlite.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  }
  sqlite.exec(`
    PRAGMA user_version = 3;

    CREATE TABLE client_cache (
      environment_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      cache_key TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      payload TEXT NOT NULL,
      payload_bytes INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (environment_id, kind, cache_key)
    ) WITHOUT ROWID;

    CREATE TABLE client_preferences (
      singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE client_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  const database = {
    execAsync: (sql: string) => {
      executedSql.push(sql);
      if (options.failAutoVacuumConversion === true && sql === "VACUUM;") {
        const cause = new Error("vacuum unavailable");
        cause.name = "VacuumConversionError";
        return Promise.reject(cause);
      }
      sqlite.exec(sql);
      return Promise.resolve();
    },
    getFirstAsync: <T>(sql: string, ...params: ReadonlyArray<unknown>): Promise<T | null> => {
      const row = sqlite.prepare(sql).get(...params.map(sqliteValue));
      return Promise.resolve(row === undefined ? null : (row as T));
    },
    runAsync: async (sql: string, ...params: ReadonlyArray<unknown>) => {
      if (options.failAutoVacuumOutcomeWrite === true && sql.includes("INSERT INTO client_meta")) {
        const cause = new Error("meta unavailable");
        cause.name = "MarkerPersistenceError";
        throw cause;
      }
      if (sql.includes("INSERT INTO client_preferences")) {
        options.onPreferenceWriteStarted?.();
        await options.preferenceWriteGate;
      }
      const result = sqlite.prepare(sql).run(...params.map(sqliteValue));
      if (sql.includes("INSERT INTO client_preferences")) {
        options.onPreferenceWriteFinished?.();
      }
      return {
        changes: result.changes,
        lastInsertRowId: Number(result.lastInsertRowid),
      };
    },
    getAllAsync: <T>(sql: string, ...params: ReadonlyArray<unknown>): Promise<T[]> =>
      Promise.resolve(sqlite.prepare(sql).all(...params.map(sqliteValue)) as T[]),
    withExclusiveTransactionAsync: async (run: (transaction: SQLiteDatabase) => Promise<void>) => {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        await run(database as unknown as SQLiteDatabase);
        sqlite.exec("COMMIT");
      } catch (cause) {
        sqlite.exec("ROLLBACK");
        throw cause;
      }
    },
    closeAsync: () => {
      options.onClose?.();
      sqlite.close();
      return Promise.resolve();
    },
  };

  return {
    database: database as unknown as SQLiteDatabase,
    rows: () =>
      sqlite
        .prepare(
          "SELECT cache_key AS cacheKey, payload, schema_version AS schemaVersion FROM client_cache ORDER BY cache_key",
        )
        .all() as unknown as ReadonlyArray<{
        readonly cacheKey: string;
        readonly payload: string;
        readonly schemaVersion: number;
      }>,
    autoVacuum: () => {
      const row = sqlite.prepare("PRAGMA auto_vacuum").get() as
        | { readonly auto_vacuum: number }
        | undefined;
      return row?.auto_vacuum ?? 0;
    },
    autoVacuumOutcome: () => {
      const row = sqlite
        .prepare("SELECT value FROM client_meta WHERE key = 'auto-vacuum-conversion-v1'")
        .get() as { readonly value: string } | undefined;
      return row?.value ?? null;
    },
    executedSql,
    close: () => sqlite.close(),
  };
}

describe("mobile database cache budgets", () => {
  const environmentId = EnvironmentId.make("environment-1");

  it("counts UTF-8 bytes without allocating an encoded copy", () => {
    expect(MobileDatabase.utf8ByteLength("cache")).toBe(5);
    expect(MobileDatabase.utf8ByteLength("é😀")).toBe(6);
  });

  it("skips oversized rows and removes the superseded snapshot", async () => {
    const cache = makeCacheDatabase();
    try {
      const identity = { environmentId, kind: "thread", cacheKey: "thread-1" } as const;
      await MobileDatabase.saveBoundedCacheRecord(
        cache.database,
        { ...identity, schemaVersion: 1, payload: "old" },
        { maxRowBytes: 4, maxTotalBytes: 16, now: 1 },
      );

      const result = await MobileDatabase.saveBoundedCacheRecord(
        cache.database,
        { ...identity, schemaVersion: 2, payload: "oversized" },
        { maxRowBytes: 4, maxTotalBytes: 16, now: 2 },
      );

      expect(result.skipped).toBe(true);
      expect(cache.rows()).toEqual([]);
      expect(await MobileDatabase.loadCacheRecord(cache.database, identity, 3)).toBeNull();
    } finally {
      cache.close();
    }
  });

  it("evicts the least recently accessed row and replaces superseded snapshots", async () => {
    const cache = makeCacheDatabase();
    try {
      const save = (cacheKey: string, payload: string, now: number) =>
        MobileDatabase.saveBoundedCacheRecord(
          cache.database,
          { environmentId, kind: "thread", cacheKey, schemaVersion: 1, payload },
          { maxRowBytes: 8, maxTotalBytes: 8, now },
        );

      await save("thread-1", "1111", 1);
      await save("thread-2", "2222", 2);
      await MobileDatabase.loadCacheRecord(
        cache.database,
        { environmentId, kind: "thread", cacheKey: "thread-1" },
        400_000,
      );
      const result = await save("thread-3", "3333", 400_001);

      expect(result.removedRows).toBe(1);
      expect(cache.rows()).toEqual([
        { cacheKey: "thread-1", payload: "1111", schemaVersion: 1 },
        { cacheKey: "thread-3", payload: "3333", schemaVersion: 1 },
      ]);

      await save("thread-3", "new", 400_002);
      expect(cache.rows()).toEqual([
        { cacheKey: "thread-1", payload: "1111", schemaVersion: 1 },
        { cacheKey: "thread-3", payload: "new", schemaVersion: 1 },
      ]);
    } finally {
      cache.close();
    }
  });

  it("prunes an upgraded cache and enables future incremental vacuuming", async () => {
    const cache = makeCacheDatabase({ incrementalAutoVacuum: false });
    try {
      for (const [index, cacheKey] of ["thread-1", "thread-2", "thread-3"].entries()) {
        await MobileDatabase.saveBoundedCacheRecord(
          cache.database,
          { environmentId, kind: "thread", cacheKey, schemaVersion: 1, payload: "data" },
          { maxRowBytes: 8, maxTotalBytes: 100, now: index + 1 },
        );
      }

      await MobileDatabase.runStartupCacheMaintenance(cache.database, {
        maxTotalBytes: 8,
        vacuumPasses: 2,
        autoVacuumMinAllocatedBytes: 0,
      });

      expect(cache.autoVacuum()).toBe(2);
      expect(cache.autoVacuumOutcome()).toBe("succeeded");
      expect(cache.rows().map((row) => row.cacheKey)).toEqual(["thread-2", "thread-3"]);
    } finally {
      cache.close();
    }
  });

  it("records a failed auto-vacuum conversion and does not retry it", async () => {
    const cache = makeCacheDatabase({
      incrementalAutoVacuum: false,
      failAutoVacuumConversion: true,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const options = { vacuumPasses: 2, autoVacuumMinAllocatedBytes: 0 } as const;
      await MobileDatabase.runStartupCacheMaintenance(cache.database, options);
      await MobileDatabase.runStartupCacheMaintenance(cache.database, options);

      expect(cache.autoVacuumOutcome()).toBe("failed");
      expect(cache.executedSql.filter((sql) => sql === "VACUUM;")).toHaveLength(1);
      expect(cache.executedSql).toContain("PRAGMA journal_mode = WAL;");
      expect(cache.executedSql).toContain("PRAGMA wal_checkpoint(TRUNCATE);");
      expect(cache.executedSql).toContain("PRAGMA optimize;");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "[mobile-database] could not enable incremental auto-vacuum",
        { reason: "VacuumConversionError" },
      );
    } finally {
      warn.mockRestore();
      cache.close();
    }
  });

  it("preserves the conversion cause when recording its failed outcome also fails", async () => {
    const cache = makeCacheDatabase({
      incrementalAutoVacuum: false,
      failAutoVacuumConversion: true,
      failAutoVacuumOutcomeWrite: true,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await MobileDatabase.runStartupCacheMaintenance(cache.database, {
        vacuumPasses: 0,
        autoVacuumMinAllocatedBytes: 0,
      });

      expect(cache.autoVacuumOutcome()).toBeNull();
      expect(warn).toHaveBeenNthCalledWith(
        1,
        "[mobile-database] could not persist auto-vacuum conversion outcome",
        { outcome: "failed", reason: "MarkerPersistenceError" },
      );
      expect(warn).toHaveBeenNthCalledWith(
        2,
        "[mobile-database] could not enable incremental auto-vacuum",
        { reason: "VacuumConversionError" },
      );
    } finally {
      warn.mockRestore();
      cache.close();
    }
  });

  it("defers auto-vacuum conversion until the database reaches the physical size threshold", async () => {
    const cache = makeCacheDatabase({ incrementalAutoVacuum: false });
    try {
      await MobileDatabase.runStartupCacheMaintenance(cache.database, {
        vacuumPasses: 0,
        autoVacuumMinAllocatedBytes: Number.MAX_SAFE_INTEGER,
      });

      expect(cache.autoVacuumOutcome()).toBeNull();
      expect(cache.executedSql).not.toContain("VACUUM;");

      await MobileDatabase.runStartupCacheMaintenance(cache.database, {
        vacuumPasses: 0,
        autoVacuumMinAllocatedBytes: 0,
      });
      expect(cache.autoVacuumOutcome()).toBe("succeeded");
      expect(cache.executedSql.filter((sql) => sql === "VACUUM;")).toHaveLength(1);
    } finally {
      cache.close();
    }
  });
});

describe("mobile database operation ordering", () => {
  it.effect("waits for queued preference saves before closing the database", () =>
    Effect.gen(function* () {
      const writeGate = deferred();
      const writeStarted = deferred();
      const events: string[] = [];
      const cache = makeCacheDatabase({
        preferenceWriteGate: writeGate.promise,
        onPreferenceWriteStarted: () => {
          events.push("preference:start");
          writeStarted.resolve();
        },
        onPreferenceWriteFinished: () => {
          events.push("preference:end");
        },
        onClose: () => {
          events.push("close");
        },
      });
      openDatabaseAsync.mockResolvedValueOnce(cache.database);
      const scope = yield* Scope.make();

      yield* Effect.gen(function* () {
        const database = yield* MobileDatabase.make.pipe(Effect.provideService(Scope.Scope, scope));
        const saveFiber = yield* database.savePreferencesJson("{}", 1).pipe(Effect.forkChild);
        yield* Effect.promise(() => writeStarted.promise);

        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(events).toEqual(["preference:start"]);

        writeGate.resolve();
        yield* Fiber.join(saveFiber);
        yield* Fiber.join(closeFiber);
        expect(events).toEqual(["preference:start", "preference:end", "close"]);
      }).pipe(
        Effect.ensuring(Effect.sync(writeGate.resolve)),
        Effect.ensuring(Scope.close(scope, Exit.void)),
      );
    }),
  );
});

describe("offline pull request cache", () => {
  const environmentId =
    "cached-environment" as import("@t3tools/contracts/baseSchemas").EnvironmentId;
  const otherEnvironment =
    "other-environment" as import("@t3tools/contracts/baseSchemas").EnvironmentId;

  async function sqliteDatabase() {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA user_version = 1");
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        await run(database);
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );

  it.effect(
    "trims pull-request caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const database = yield* MobileDatabase.make;
        const now = 1_700_000_000_000;
        using _now = vi.spyOn(Date, "now").mockReturnValue(now);

        const insert = sqlite.prepare(
          // Fork: rows carry their UTF-8 size in `payload_bytes`.
          `INSERT INTO client_cache
             (environment_id, kind, cache_key, schema_version, payload, payload_bytes, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4, LENGTH(CAST(?4 AS BLOB)), ?5)`,
        );
        // 30-day expired entry and other environment / kind entries that must be untouched.
        insert.run(
          environmentId,
          "pull-request",
          "expired",
          "old",
          now - 30 * 24 * 60 * 60_000 - 1,
        );
        insert.run(
          otherEnvironment,
          "pull-request",
          "other-env",
          "x".repeat(1024),
          now - 40 * 24 * 60 * 60_000,
        );
        insert.run(environmentId, "other-kind", "other-kind", "keep", now - 40 * 24 * 60 * 60_000);

        // Fill 8 entries of 4 MiB each using 4-byte UTF-8 emojis (1,048,576 code points = 4 MiB)
        // plus tied timestamps to exercise deterministic `ORDER BY updated_at DESC, cache_key` eviction.
        const fourMibUtf8 = "😀".repeat(1024 * 1024);
        for (let index = 0; index < 8; index += 1) {
          insert.run(environmentId, "pull-request", `patch-${index}`, fourMibUtf8, now - 1_000);
        }

        // Adding a newest entry pushes total over 32 MiB, evicting the expired entry and `patch-7` (highest key on tie).
        yield* database.saveCache(environmentId, "pull-request", "newest", 1, "ok");

        const remaining = (
          sqlite
            .prepare(
              "SELECT cache_key FROM client_cache WHERE environment_id = ? AND kind = 'pull-request' ORDER BY cache_key",
            )
            .all(environmentId) as Array<{ readonly cache_key: string }>
        ).map((row) => row.cache_key);

        expect(remaining).toEqual([
          "newest",
          "patch-0",
          "patch-1",
          "patch-2",
          "patch-3",
          "patch-4",
          "patch-5",
          "patch-6",
        ]);

        // Verify other environment and other kind rows survived intact.
        const untouched = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? OR kind = ?",
          )
          .get(otherEnvironment, "other-kind") as { readonly count: number };
        expect(untouched.count).toBe(2);

        // Verify 256-row cap with small entries.
        sqlite.exec(
          `DELETE FROM client_cache WHERE environment_id = '${environmentId}' AND kind = 'pull-request'`,
        );
        for (let index = 0; index < 257; index += 1) {
          insert.run(
            environmentId,
            "pull-request",
            `row-${String(index).padStart(3, "0")}`,
            "x",
            now - 1_000,
          );
        }
        yield* database.saveCache(environmentId, "pull-request", "row-top", 1, "x");
        const countRow = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'",
          )
          .get(environmentId) as { readonly count: number };
        expect(countRow.count).toBe(256);
      }),
  );

  it.effect("skips schema migration on reopen once user_version is current", () =>
    Effect.gen(function* () {
      const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec("PRAGMA user_version = 1");
      const withExclusiveTransactionAsync = vi.fn(
        async (run: (transaction: unknown) => Promise<void>) => {
          await run(database);
        },
      );
      const database = {
        execAsync: async (sql: string) => {
          sqlite.exec(sql);
        },
        runAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).run(...args),
        getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).get(...args),
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        withExclusiveTransactionAsync,
        closeAsync: async () => undefined,
      };
      openDatabaseAsync.mockResolvedValueOnce(database).mockResolvedValueOnce(database);

      const first = yield* MobileDatabase.make;
      yield* first.saveCache(environmentId, "shell", "snapshot", 1, '{"ok":true}');
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);

      const reopened = yield* MobileDatabase.make;
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
      expect(yield* reopened.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
      sqlite.close();
    }),
  );
});
