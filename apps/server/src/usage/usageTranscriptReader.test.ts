// @effect-diagnostics nodeBuiltinImport:off - reader fixtures use raw node:fs
// so resume, append, truncation, and malformed-tail behavior stay byte-exact.
import { afterEach, assert, beforeEach, describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { totalTokens, type TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";

import { TEST_FORMATS } from "./usageTestFormats.ts";
import {
  listTranscriptFiles,
  physicalSourceIdOf,
  readPhysicalSourceId,
  readTranscriptRecords,
  transcriptLineGate,
  type TranscriptParseResult,
} from "./usageTranscriptReader.ts";

/**
 * `malformedRecords` is the reader's way of saying "this file's totals are
 * understated". The Codex format yields no record both for lines it could not
 * read and for well-formed lines it deliberately declined to count, so these
 * cover the seam between the two.
 */
async function withCodexTranscript<A>(
  lines: string,
  use: (path: string) => Promise<A>,
): Promise<A> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-usage-reader-"));
  const path = NodePath.join(dir, "rollout.jsonl");
  try {
    await NodeFSP.writeFile(path, lines, "utf8");
    return await use(path);
  } finally {
    await NodeFSP.rm(dir, { force: true, recursive: true });
  }
}

const meta = (overrides: { readonly forkedFromId?: string; readonly timestamp: string }) =>
  JSON.stringify({
    type: "session_meta",
    timestamp: overrides.timestamp,
    payload: {
      type: "session_meta",
      id: "child",
      ...(overrides.forkedFromId ? { forked_from_id: overrides.forkedFromId } : {}),
    },
  });

const turnContext = (timestamp: string) =>
  JSON.stringify({
    type: "turn_context",
    timestamp,
    payload: { type: "turn_context", model: "gpt-5.6-sol" },
  });

const tokenCount = (timestamp: string, inputTokens: number, output: number) =>
  JSON.stringify({
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: inputTokens,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: 0,
        },
      },
    },
  });

describe("readTranscriptRecords", () => {
  it("does not report deliberately dropped fork copies as malformed", async () => {
    const forkInstant = "2026-08-01T05:00:00.000Z";
    const lines =
      [
        meta({ timestamp: forkInstant, forkedFromId: "parent" }),
        turnContext(forkInstant),
        // Copied parent history, written in one burst at the fork instant.
        tokenCount("2026-08-01T05:00:00.001Z", 100, 10),
        tokenCount("2026-08-01T05:00:00.002Z", 200, 20),
        // The child's own first turn, seconds later.
        tokenCount("2026-08-01T05:00:06.000Z", 300, 30),
      ].join("\n") + "\n";

    const result = await withCodexTranscript(lines, (path) =>
      readTranscriptRecords(path, TEST_FORMATS.codex),
    );

    expect(result?.records).toHaveLength(1);
    expect(result?.records[0]?.totals.outputTokens).toBe(30);
    // The two copies were read perfectly; only their usage was declined.
    expect(result?.malformedRecords).toEqual([]);
    expect(result?.undatedMalformedRecords).toBe(0);
  });

  it("still reports a usage line it could not parse as malformed", async () => {
    const start = "2026-08-01T05:00:00.000Z";
    const lines = [
      meta({ timestamp: start }),
      turnContext(start),
      tokenCount("2026-08-01T05:00:01.000Z", 100, 10),
      // Truncated mid-write, as a crashed rollout leaves it.
      '{"type":"event_msg","payload":{"type":"token_count","info":{"last_token',
    ].join("\n");

    const result = await withCodexTranscript(lines, (path) =>
      readTranscriptRecords(path, TEST_FORMATS.codex),
    );

    expect(result?.records).toHaveLength(1);
    expect(result?.undatedMalformedRecords).toBe(0);
    // A line cut before its timestamp cannot be dated.
    expect(result?.tailMalformedRecords).toEqual([]);
    expect(result?.tailUndatedMalformedRecords).toBe(1);
  });

  it("reports an unreadable file as null rather than an empty read", async () => {
    expect(
      await readTranscriptRecords("/nonexistent/rollout.jsonl", TEST_FORMATS.codex),
    ).toBeNull();
  });
});

let dir: string;

beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-reader-test-"));
});

afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

function claudeLine(id: number, outputTokens: number): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId: "session-1",
    message: {
      id: `msg_${id}`,
      model: "claude-fable-5",
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;
}

function codexMetaLine(): string {
  return `${JSON.stringify({
    type: "session_meta",
    timestamp: "2026-08-01T10:00:00Z",
    payload: { type: "session_meta", id: "codex-session-1" },
  })}\n`;
}

function codexModelLine(model: string): string {
  return `${JSON.stringify({
    type: "turn_context",
    timestamp: "2026-08-01T10:00:01Z",
    payload: { type: "turn_context", model },
  })}\n`;
}

function codexTierLine(serviceTier: string): string {
  return `${JSON.stringify({
    type: "event_msg",
    timestamp: "2026-08-01T10:00:01Z",
    payload: { type: "thread_settings_applied", thread_settings: { service_tier: serviceTier } },
  })}\n`;
}

function codexUsageLine(outputTokens: number, secondsOffset: number): string {
  return `${JSON.stringify({
    type: "event_msg",
    timestamp: `2026-08-01T10:00:${String(secondsOffset).padStart(2, "0")}Z`,
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 100, output_tokens: outputTokens } },
    },
  })}\n`;
}

describe("compressed transcripts", () => {
  it("discovers nested plain and zstd JSONL files within the requested window", async () => {
    const nested = NodePath.join(dir, "nested");
    await NodeFSP.mkdir(nested);
    const plain = NodePath.join(dir, "active.jsonl");
    const compressed = NodePath.join(nested, "archived.jsonl.zst");
    const old = NodePath.join(nested, "old.jsonl.zst");
    await NodeFSP.writeFile(plain, claudeLine(1, 5));
    await NodeFSP.writeFile(compressed, NodeZlib.zstdCompressSync(claudeLine(2, 7)));
    await NodeFSP.writeFile(old, NodeZlib.zstdCompressSync(claudeLine(3, 11)));
    await NodeFSP.writeFile(NodePath.join(nested, "unrelated.zst"), "ignored");
    await NodeFSP.writeFile(NodePath.join(nested, "partial.jsonl.zst.tmp"), "ignored");
    await NodeFSP.utimes(old, 1, 1);

    const listed = await listTranscriptFiles(dir, Date.parse("2026-01-01T00:00:00Z"));
    assert.deepStrictEqual(
      listed.files.map((file) => file.path).sort(),
      [plain, compressed].sort(),
    );
    assert.strictEqual(listed.failedPaths, 0);
    assert.isAbove(listed.files.find((file) => file.path === compressed)?.size ?? 0, 0);
  });

  it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "skips transcript-named entries that are not regular files",
    async () => {
      const ordinary = NodePath.join(dir, "ordinary.jsonl");
      await NodeFSP.writeFile(ordinary, claudeLine(1, 5));
      // Opening a FIFO without a writer blocks forever, so a queued one hangs the scan.
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "session.jsonl")]);

      const listed = await listTranscriptFiles(dir, 0);
      assert.deepStrictEqual(
        listed.files.map((file) => file.path),
        [ordinary],
      );
    },
  );

  it("lists files in directory order when more directories wait than it reads at once", async () => {
    for (let index = 0; index < 40; index += 1) {
      const nested = NodePath.join(dir, `project-${index}`, "sessions");
      await NodeFSP.mkdir(nested, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(nested, "a.jsonl"), "");
      await NodeFSP.writeFile(NodePath.join(nested, "..", "b.jsonl"), "");
    }
    // Usage that two transcripts share counts in the first one listed, so the order is part of the result.
    const inOrder = async (folder: string): Promise<string[]> => {
      const paths: string[] = [];
      for (const entry of await NodeFSP.readdir(folder, { withFileTypes: true })) {
        const child = NodePath.join(folder, entry.name);
        if (entry.isDirectory()) paths.push(...(await inOrder(child)));
        else paths.push(child);
      }
      return paths;
    };
    const listed = await listTranscriptFiles(dir, 0);
    assert.deepStrictEqual(
      listed.files.map((file) => file.path),
      await inOrder(dir),
    );
  });

  it.each([
    { parser: "native", streamingThresholdBytes: undefined },
    { parser: "projected", streamingThresholdBytes: 1024 },
  ])(
    "matches plain Codex records and unfinished tails through long lines ($parser)",
    async ({ streamingThresholdBytes }) => {
      const plain = NodePath.join(dir, "rollout.jsonl");
      const compressed = plain + ".zst";
      const large = codexUsageLine(9, 5).replace(
        '"payload":',
        '"padding":' + JSON.stringify("日本語 é".repeat(128 * 1024)) + ',"payload":',
      );
      const content =
        codexMetaLine() +
        codexModelLine("gpt-6-astra") +
        codexTierLine("ultrafast") +
        large +
        codexUsageLine(13, 6).replace('"output_tokens":13', '"output_tokens":"invalid"') +
        codexUsageLine(21, 8).trimEnd();
      await NodeFSP.writeFile(plain, content);
      await NodeFSP.writeFile(compressed, NodeZlib.zstdCompressSync(content));

      const options =
        streamingThresholdBytes === undefined ? undefined : { streamingThresholdBytes };
      const expected = await readTranscriptRecords(plain, TEST_FORMATS.codex, undefined, options);
      const actual = await readTranscriptRecords(
        compressed,
        TEST_FORMATS.codex,
        undefined,
        options,
      );
      assert.isNotNull(expected);
      assert.isNotNull(actual);
      assert.strictEqual(expected.records.length, 1);
      assert.strictEqual(expected.tailRecords.length, 1);
      assert.deepStrictEqual(actual.records, expected.records);
      assert.deepStrictEqual(actual.tailRecords, expected.tailRecords);
      assert.strictEqual(expected.malformedRecords.length, 1);
      assert.deepStrictEqual(actual.malformedRecords, expected.malformedRecords);
      assert.strictEqual(actual.records[0]?.speed, "ultrafast");
      assert.isFalse(actual.resumed);
      assert.strictEqual(actual.position.resumeOffset, 0);
    },
  );

  it("ignores a prior resume position and rereads compressed rollouts from their start", async () => {
    const plain = NodePath.join(dir, "rollout.jsonl");
    const content = codexMetaLine() + codexModelLine("gpt-6-astra") + codexUsageLine(9, 5);
    await NodeFSP.writeFile(plain, content);
    const first = await readTranscriptRecords(plain, TEST_FORMATS.codex);
    assert.isNotNull(first);

    const compressed = plain + ".zst";
    await NodeFSP.writeFile(compressed, NodeZlib.zstdCompressSync(content + codexUsageLine(21, 8)));
    const actual = await readTranscriptRecords(compressed, TEST_FORMATS.codex, first.position);
    assert.isNotNull(actual);
    assert.isFalse(actual.resumed);
    assert.deepStrictEqual(
      actual.records.map((record) => record.totals.outputTokens),
      [9, 21],
    );
    const repeated = await readTranscriptRecords(compressed, TEST_FORMATS.codex, actual.position);
    assert.isNotNull(repeated);
    assert.isFalse(repeated.resumed);
    assert.deepStrictEqual(repeated.records, actual.records);
  });

  it("returns null for zstd decoder errors rather than caching an empty parse", async () => {
    const path = NodePath.join(dir, "corrupt.jsonl.zst");
    await NodeFSP.writeFile(path, "not a zstd frame");
    assert.isNull(await readTranscriptRecords(path, TEST_FORMATS.claude));
  });
});

describe("readTranscriptRecords resume", () => {
  it.each([
    { mode: "buffered", streamingThresholdBytes: Infinity, dated: false },
    { mode: "streaming", streamingThresholdBytes: 0, dated: false },
    { mode: "buffered", streamingThresholdBytes: Infinity, dated: true },
    { mode: "streaming", streamingThresholdBytes: 0, dated: true },
  ])(
    "counts malformed tails once across $mode reads and resume (dated: $dated)",
    async ({ dated, ...options }) => {
      // Undated lines are the reader's own detection; dated ones are the reducer's diagnostics.
      const committedCount = (result: TranscriptParseResult) =>
        dated ? result.malformedRecords.length : result.undatedMalformedRecords;
      const tailCount = (result: TranscriptParseResult) =>
        dated ? result.tailMalformedRecords.length : result.tailUndatedMalformedRecords;
      const otherKind = (result: TranscriptParseResult) =>
        dated
          ? result.undatedMalformedRecords + result.tailUndatedMalformedRecords
          : result.malformedRecords.length + result.tailMalformedRecords.length;
      const format: TranscriptUsageFormat<{ errors: number }> = {
        ...TEST_FORMATS.claude,
        selectFields: { ...TEST_FORMATS.claude.selectFields, usage: true },
        state: {
          initial: () => ({ errors: 0 }),
          schema: Schema.Struct({ errors: Schema.Number }),
        },
        parseLine(line, state) {
          return this.parseProjected(JSON.parse(line), state);
        },
        parseProjected(value, state) {
          if (
            typeof value === "object" &&
            value !== null &&
            "usage" in value &&
            value.usage === "malformed"
          ) {
            state.errors += 1;
            return [];
          }
          return TEST_FORMATS.claude.parseProjected(value, undefined);
        },
        ...(dated
          ? { readMalformedRecords: (state: { errors: number }) => Array(state.errors).fill(0) }
          : {}),
      };
      const path = NodePath.join(dir, "diagnostics.jsonl");
      const malformed = JSON.stringify({ usage: "malformed" });
      // Completed lines enter the projected parser only when they cross a stream chunk.
      const committed = `${JSON.stringify({ usage: "malformed", padding: "x".repeat(256 * 1024) })}\n${claudeLine(1, 5)}`;
      await NodeFSP.writeFile(path, committed + malformed);

      const first = await readTranscriptRecords(path, format, undefined, options);
      assert.isNotNull(first);
      assert.deepStrictEqual(
        first.records.map((record) => record.totals.outputTokens),
        [5],
      );
      assert.deepStrictEqual(first.tailRecords, []);
      assert.strictEqual(first.position.resumeOffset, Buffer.byteLength(committed));
      assert.deepStrictEqual(first.position.state, { errors: 1 });
      assert.strictEqual(committedCount(first), 1);
      assert.strictEqual(tailCount(first), 1);
      assert.strictEqual(otherKind(first), 0);

      const savedPosition = JSON.parse(JSON.stringify(first.position));
      await NodeFSP.appendFile(path, `\n${claudeLine(2, 7)}${malformed}\n`);
      const resumed = await readTranscriptRecords(path, format, savedPosition, options);
      assert.isNotNull(resumed);
      assert.isTrue(resumed.resumed);
      assert.deepStrictEqual(
        resumed.records.map((record) => record.totals.outputTokens),
        [7],
      );
      assert.deepStrictEqual(resumed.position.state, { errors: 3 });
      // The resumed read re-reads the formerly tentative tail as a completed line.
      assert.strictEqual(committedCount(resumed), 2);
      assert.strictEqual(tailCount(resumed), 0);
      assert.strictEqual(otherKind(resumed), 0);

      const full = await readTranscriptRecords(path, format, undefined, options);
      assert.isNotNull(full);
      assert.deepStrictEqual([...first.records, ...resumed.records], full.records);
      assert.deepStrictEqual(resumed.tailRecords, full.tailRecords);
      assert.deepStrictEqual(resumed.position, full.position);
      assert.strictEqual(committedCount(first) + committedCount(resumed), committedCount(full));
      assert.strictEqual(tailCount(resumed), tailCount(full));
    },
  );

  it("parses only appended lines when resuming a grown file", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    await NodeFSP.writeFile(path, claudeLine(1, 5) + claudeLine(2, 7));
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 2);
    assert.isFalse(first.resumed);
    assert.deepStrictEqual(first.malformedRecords, []);

    await NodeFSP.appendFile(path, claudeLine(3, 11));
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.strictEqual(second.records.length, 1);
    assert.strictEqual(second.records[0]?.totals.outputTokens, 11);

    const full = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(full);
    assert.deepStrictEqual([...first.records, ...second.records], [...full.records]);
  });

  it("carries the Codex reducer state across the resume boundary", async () => {
    const path = NodePath.join(dir, "rollout.jsonl");
    await NodeFSP.writeFile(
      path,
      codexMetaLine() + codexModelLine("gpt-5.2-codex") + codexTierLine("ultrafast"),
    );
    const first = await readTranscriptRecords(path, TEST_FORMATS.codex);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 0);

    await NodeFSP.appendFile(path, codexUsageLine(9, 5));
    const second = await readTranscriptRecords(path, TEST_FORMATS.codex, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.strictEqual(second.records.length, 1);
    assert.strictEqual(second.records[0]?.model, "gpt-5.2-codex");
    assert.strictEqual(second.records[0]?.speed, "ultrafast");
    assert.strictEqual(second.records[0]?.sessionId, "codex-session-1");
  });

  it("reports the request a rewound Codex snapshot discards, across a resume", async () => {
    const counters = (input: number, output: number) => ({
      input_tokens: input,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: output,
      reasoning_output_tokens: 0,
      total_tokens: input + output,
    });
    const snapshot = (second: number, last: unknown, total: unknown) =>
      `${JSON.stringify({
        type: "event_msg",
        timestamp: `2026-08-01T10:00:0${second}Z`,
        payload: {
          type: "token_count",
          info: { last_token_usage: last, total_token_usage: total },
        },
      })}\n`;
    const anonymousRequest = (second: number, usage: unknown) =>
      `${JSON.stringify({
        type: "token_usage_record",
        timestamp: `2026-08-01T10:00:0${second}Z`,
        payload: { usage },
      })}\n`;
    const path = NodePath.join(dir, "rollout.jsonl");
    await NodeFSP.writeFile(
      path,
      codexMetaLine() +
        codexModelLine("gpt-5.2-codex") +
        snapshot(2, counters(100, 20), counters(100, 20)) +
        anonymousRequest(5, counters(40, 8)) +
        anonymousRequest(6, counters(20, 4)),
    );
    const first = await readTranscriptRecords(path, TEST_FORMATS.codex);
    assert.isNotNull(first);
    assert.deepStrictEqual(first.malformedRecords, []);

    // The rewound snapshot bills only the 20/4 request; the 40/8 one is lost.
    await NodeFSP.appendFile(path, snapshot(7, counters(20, 4), counters(60, 12)));
    const resumed = await readTranscriptRecords(path, TEST_FORMATS.codex, first.position);
    assert.isNotNull(resumed);
    assert.isTrue(resumed.resumed);
    assert.deepStrictEqual(
      resumed.records.map((record) => totalTokens(record.totals)),
      [24],
    );
    // The reducer dates the lost request by the snapshot that discarded it.
    const lostAt = [Date.parse("2026-08-01T10:00:07Z")];
    assert.deepStrictEqual(resumed.malformedRecords, lostAt);
    assert.strictEqual(resumed.undatedMalformedRecords, 0);

    const full = await readTranscriptRecords(path, TEST_FORMATS.codex);
    assert.isNotNull(full);
    assert.deepStrictEqual(full.malformedRecords, lostAt);
  });

  it("suppresses a Codex duplicate usage event that straddles the boundary", async () => {
    const path = NodePath.join(dir, "rollout.jsonl");
    await NodeFSP.writeFile(
      path,
      codexMetaLine() + codexModelLine("gpt-5.2-codex") + codexUsageLine(9, 5),
    );
    const first = await readTranscriptRecords(path, TEST_FORMATS.codex);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 1);

    // Codex duplicates token_count at stream boundaries, including after resume points.
    await NodeFSP.appendFile(path, codexUsageLine(9, 5) + codexUsageLine(21, 8));
    const second = await readTranscriptRecords(path, TEST_FORMATS.codex, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [21],
    );
  });

  it("defers an unterminated trailing line to tailRecords, then consumes it once terminated", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    const unterminated = claudeLine(2, 7).trimEnd();
    await NodeFSP.writeFile(path, claudeLine(1, 5) + unterminated);
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 1);
    assert.strictEqual(first.tailRecords.length, 1);
    assert.strictEqual(first.tailRecords[0]?.totals.outputTokens, 7);

    await NodeFSP.appendFile(path, `\n${claudeLine(3, 11)}`);
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [7, 11],
    );
    assert.strictEqual(second.tailRecords.length, 0);
  });

  it.each([
    { mode: "buffered", streamingThresholdBytes: Infinity },
    { mode: "streaming", streamingThresholdBytes: 0 },
  ])(
    "resumes an initial Codex carried-total tail without rebilling it ($mode)",
    async (options) => {
      const path = NodePath.join(dir, "continuation.jsonl");
      const usage = (input: number, output: number) => ({
        input_tokens: input,
        output_tokens: output,
      });
      const event = (last: unknown, cumulative: unknown) =>
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:05Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: last, total_token_usage: cumulative },
          },
        });
      const firstLine = event(usage(100, 20), usage(500, 60));
      await NodeFSP.writeFile(
        path,
        codexMetaLine() + codexModelLine("gpt-6-astra") + codexTierLine("ultrafast") + firstLine,
      );
      const first = await readTranscriptRecords(path, TEST_FORMATS.codex, undefined, options);
      assert.isNotNull(first);
      assert.strictEqual(first.records.length, 0);
      assert.deepStrictEqual(
        first.tailRecords.map((r) => [r.totals.outputTokens, r.speed]),
        [[20, "ultrafast"]],
      );
      assert.deepStrictEqual(first.malformedRecords, []);

      await NodeFSP.appendFile(path, `\n${firstLine}\n${event(usage(10, 2), usage(510, 62))}\n`);
      const resumed = await readTranscriptRecords(
        path,
        TEST_FORMATS.codex,
        JSON.parse(JSON.stringify(first.position)),
        options,
      );
      const full = await readTranscriptRecords(path, TEST_FORMATS.codex, undefined, options);
      assert.isNotNull(resumed);
      assert.isNotNull(full);
      assert.isTrue(resumed.resumed);
      assert.deepStrictEqual(resumed.records, full.records);
      assert.deepStrictEqual(
        resumed.records.map((r) => [r.totals.outputTokens, r.speed]),
        [
          [20, "ultrafast"],
          [2, "ultrafast"],
        ],
      );
      assert.deepStrictEqual(resumed.tailRecords, []);
      assert.deepStrictEqual(resumed.malformedRecords, []);
      assert.deepStrictEqual(resumed.position, full.position);
    },
  );

  it.each([
    { mode: "buffered", streamingThresholdBytes: Infinity },
    { mode: "streaming", streamingThresholdBytes: 0 },
  ])(
    "bills a Codex request whose turn was interrupted before its token_count ($mode)",
    async (options) => {
      const path = NodePath.join(dir, "rollout.jsonl");
      const usage = (input: number, output: number) => ({
        input_tokens: input,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: output,
        reasoning_output_tokens: 0,
        total_tokens: input + output,
      });
      const context = (turn: number) => ({
        type: "turn_context",
        timestamp: `2026-11-02T10:00:0${turn * 4 - 4}.000Z`,
        payload: { turn_id: `turn-${turn}`, model: "gpt-6-sol" },
      });
      const request = (turn: number, id: number, timestamp: string, last: unknown) => ({
        type: "token_usage_record",
        timestamp,
        payload: { turn_id: `turn-${turn}`, response_id: `resp_${id}`, usage: last },
      });
      const tokenCount = (timestamp: string, last: unknown, total: unknown) => ({
        type: "event_msg",
        timestamp,
        payload: {
          type: "token_count",
          info: { last_token_usage: last, total_token_usage: total },
        },
      });
      const lines = [
        {
          type: "session_meta",
          timestamp: "2026-11-02T10:00:00.000Z",
          payload: { id: "aborted-turn-repro", model_provider: "openai" },
        },
        context(1),
        request(1, 1, "2026-11-02T10:00:01.000Z", usage(100, 20)),
        tokenCount("2026-11-02T10:00:01.001Z", usage(100, 20), usage(100, 20)),
        // Interrupted after this request finished: no token_count reports it.
        request(1, 2, "2026-11-02T10:00:02.000Z", usage(150, 10)),
        {
          type: "event_msg",
          timestamp: "2026-11-02T10:00:03.000Z",
          payload: { type: "turn_aborted", turn_id: "turn-1", reason: "interrupted" },
        },
        context(2),
        request(2, 3, "2026-11-02T10:00:05.000Z", usage(200, 30)),
        tokenCount("2026-11-02T10:00:05.001Z", usage(200, 30), usage(450, 60)),
      ];
      // Lines longer than a read chunk take the projected path when streaming.
      const padding = "x".repeat(256 * 1024);
      await NodeFSP.writeFile(
        path,
        lines.map((line) => `${JSON.stringify({ padding, ...line })}\n`).join(""),
      );

      const result = await readTranscriptRecords(path, TEST_FORMATS.codex, undefined, options);
      assert.isNotNull(result);
      const requests = [...result.records, ...result.tailRecords]
        .map((record) => totalTokens(record.totals))
        .toSorted((a, b) => a - b);
      assert.deepStrictEqual(
        {
          billedTokens: requests.reduce((sum, tokens) => sum + tokens, 0),
          requests,
          malformedRecords: result.malformedRecords.length,
        },
        { billedTokens: 510, requests: [120, 160, 230], malformedRecords: 0 },
      );
    },
  );

  it("re-parses from the start when the guard bytes no longer match", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    await NodeFSP.writeFile(path, claudeLine(1, 5));
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);

    await NodeFSP.writeFile(path, claudeLine(4, 13) + claudeLine(5, 17));
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isFalse(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [13, 17],
    );
  });

  it("re-parses a grown replacement file even when its guard bytes match", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    await NodeFSP.writeFile(path, claudeLine(1, 5) + claudeLine(2, 7));
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);

    const replacement = NodePath.join(dir, "claude.jsonl.tmp");
    await NodeFSP.writeFile(replacement, claudeLine(1, 9) + claudeLine(2, 7) + claudeLine(3, 13));
    await NodeFSP.rename(replacement, path);
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isFalse(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [9, 7, 13],
    );
  });

  it("re-parses from the start when the file shrank below the resume point", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    await NodeFSP.writeFile(path, claudeLine(1, 5) + claudeLine(2, 7));
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);

    await NodeFSP.writeFile(path, claudeLine(3, 11));
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isFalse(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [11],
    );
  });

  it("parses a line larger than one stream chunk", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    const bigLine = `${JSON.stringify({
      type: "assistant",
      timestamp: "2026-08-01T10:00:00Z",
      requestId: "req_big",
      sessionId: "session-1",
      padding: "x".repeat(512 * 1024),
      message: {
        id: "msg_big",
        model: "claude-fable-5",
        usage: { input_tokens: 10, output_tokens: 42 },
      },
    })}\n`;
    await NodeFSP.writeFile(path, bigLine + claudeLine(2, 7));

    const parsed = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(parsed);
    assert.deepStrictEqual(
      parsed.records.map((record) => record.totals.outputTokens),
      [42, 7],
    );
  });

  it("keeps a CRLF Codex reducer line whose marker straddles a stream chunk", async () => {
    const path = NodePath.join(dir, "rollout.jsonl");
    const crlf = (line: string) => line.replace("\n", "\r\n");
    const modelLine = crlf(codexModelLine("gpt-5.2-codex"));
    const head = crlf(codexMetaLine());
    const fillerBytes =
      256 * 1024 - Buffer.byteLength(head) - modelLine.indexOf("turn_context") - 4;
    const fillerEnvelope = crlf(`${JSON.stringify({ type: "response_item", output: "" })}\n`);
    const padding = "é".repeat((fillerBytes - Buffer.byteLength(fillerEnvelope)) / 2);
    const filler = crlf(`${JSON.stringify({ type: "response_item", output: padding })}\n`);
    const content = head + filler + modelLine + crlf(codexUsageLine(40, 2));
    await NodeFSP.writeFile(path, content);

    const result = await readTranscriptRecords(path, TEST_FORMATS.codex);
    assert.isNotNull(result);
    assert.strictEqual(result.records.length, 1);
    assert.strictEqual(result.records[0]?.model, "gpt-5.2-codex");
    assert.strictEqual(result.records[0]?.sessionId, "codex-session-1");
    assert.strictEqual(result.position.resumeOffset, Buffer.byteLength(content));
  });
});

describe("transcriptLineGate", () => {
  const gates = {
    one: transcriptLineGate(['"usage"']),
    several: transcriptLineGate(['"token_count"', '"session_meta"', '"a.b(c)"']),
  };
  const markers = { one: ['"usage"'], several: ['"token_count"', '"session_meta"', '"a.b(c)"'] };

  it("matches markers beside multi-byte and malformed UTF-8", () => {
    const invalid = Buffer.from([0xff, 0xc3]);
    for (const kind of ["one", "several"] as const) {
      for (const marker of markers[kind]) {
        assert.isTrue(gates[kind](Buffer.from(`{"text":"日本語 é",${marker}:1}`)));
        assert.isTrue(gates[kind](Buffer.concat([invalid, Buffer.from(marker), invalid])));
        assert.isFalse(gates[kind](Buffer.from(`{"text":"日本語 é ${marker.slice(1, -1)}"}`)));
      }
    }
  });
});

describe("readPhysicalSourceId", () => {
  const scope = "0123456789abcdef0123456789abcdef";
  const windowsPath = "C:\\Users\\User\\.claude\\projects";

  // One NTFS directory the Windows server reads natively and the WSL server
  // through drvfs. The temp dir stands in for the drive's mount point.
  async function drvfsFixture(extraMounts: (escapedMountPoint: string) => string = () => "") {
    const mountPoint = NodePath.join(dir, "drive c");
    await NodeFSP.mkdir(NodePath.join(mountPoint, "Users", "User", ".claude", "projects"), {
      recursive: true,
    });
    const escaped = mountPoint.replaceAll(" ", "\\040");
    const mountInfoPath = NodePath.join(dir, "mountinfo");
    await NodeFSP.writeFile(
      mountInfoPath,
      [
        "24 1 8:32 / / rw,relatime shared:1 - ext4 /dev/sdc rw,discard",
        `81 24 0:61 / ${escaped} rw,noatime shared:2 - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd`,
        extraMounts(escaped),
      ].join("\n"),
    );
    return { mountPoint, mountInfoPath };
  }

  it("names a drvfs directory as the Windows server names it, whatever its typed case", async () => {
    const { mountPoint, mountInfoPath } = await drvfsFixture();
    const wslId = await readPhysicalSourceId(
      `${mountPoint}/users/user/.claude/projects`,
      scope,
      "linux",
      mountInfoPath,
    );
    assert.strictEqual(wslId, physicalSourceIdOf(scope, windowsPath));
  });

  it("gives no identity to native or shadowing Linux mounts, or without a desktop scope", async () => {
    const { mountPoint, mountInfoPath } = await drvfsFixture(
      (escaped) => `90 81 8:48 / ${escaped}/Users rw,relatime - ext4 /dev/sdd rw`,
    );
    const projects = `${mountPoint}/Users/User/.claude/projects`;
    assert.isUndefined(await readPhysicalSourceId(projects, scope, "linux", mountInfoPath));
    assert.isUndefined(await readPhysicalSourceId(dir, scope, "linux", mountInfoPath));
    assert.isUndefined(await readPhysicalSourceId(projects, undefined, "linux", mountInfoPath));
  });
});
