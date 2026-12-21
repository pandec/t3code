// oxlint-disable effecttsgo/global-date -- Fixed wall-clock instants keep calendar-window assertions deterministic.
import { describe, expect, it } from "vite-plus/test";
import type { UsageSource } from "@t3tools/contracts";

import {
  enumerateDays,
  formatTokens,
  makeWindow,
  refreshWindow,
  usageSourceMessages,
} from "./usageFormat.ts";

// Local-time constructors well inside a day, so the resolved calendar day is
// the same in any zone the test machine runs in.
const noonOn = (year: number, monthIndex: number, day: number) =>
  new Date(year, monthIndex, day, 12, 0, 0);

describe("makeWindow", () => {
  it("spans exactly the requested number of days, ending today", () => {
    const window = makeWindow(7, noonOn(2026, 7, 7));
    expect(window.untilDay).toBe("2026-08-07");
    expect(enumerateDays(window.sinceDay, window.untilDay)).toHaveLength(7);
  });
});

describe("refreshWindow", () => {
  it("returns the current window by identity while the day is unchanged", () => {
    const current = makeWindow(7, noonOn(2026, 7, 7));
    expect(refreshWindow(current, 7, noonOn(2026, 7, 7))).toBe(current);
  });

  it("recomputes the window once the clock crosses midnight", () => {
    const current = makeWindow(7, noonOn(2026, 7, 7));
    const next = refreshWindow(current, 7, noonOn(2026, 7, 8));
    expect(next).not.toBe(current);
    expect(next.untilDay).toBe("2026-08-08");
    expect(next.sinceDay).toBe("2026-08-02");
  });

  it("treats time zone as query identity while preserving hourly resolution", () => {
    const now = new Date("2026-08-11T12:37:42.123Z");
    const current = { ...makeWindow(1, now, "hour"), timeZone: "Mars/Olympus" };
    const next = refreshWindow(current, 1, now);

    expect(next).not.toBe(current);
    expect(next.timeZone).not.toBe(current.timeZone);
    expect(next.resolution).toBe("hour");
    expect(next.sinceTime).toBe("2026-08-10T12:37:00.000Z");
    expect(next.untilTime).toBe("2026-08-11T12:37:00.000Z");
  });
});

function malformedSource(count: number, overrides: Partial<UsageSource> = {}): UsageSource {
  return {
    fingerprint: {
      hostId: "demo-host",
      provider: "codex",
      resolvedHomePath: "/demo/codex",
      volumeId: "demo-volume",
    },
    status: "partial",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: count,
    distinctSessions: 1,
    message: `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`,
    ...overrides,
  };
}

describe("usage source messages", () => {
  it("combines different skipped-record counts into one warning", () => {
    const codex = malformedSource(1);
    const claude = malformedSource(11, {
      fingerprint: { ...codex.fingerprint, provider: "claude", resolvedHomePath: "/demo/claude" },
    });

    expect(usageSourceMessages([codex, claude])).toEqual([
      "12 malformed or inconsistent usage record(s) were skipped; usage may be incomplete.",
    ]);
  });
});

describe("token formatting", () => {
  it("uses the app language's decimal separator and keeps English unchanged", () => {
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n))).toEqual([
      "1.50K",
      "1.25M",
      "12.3K",
      "1M",
    ]);
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n, "de"))).toEqual([
      "1,50K",
      "1,25M",
      "12,3K",
      "1M",
    ]);
  });

  it("rounds halfway values up in every unit", () => {
    expect(
      [2_665, 2_675, 10_350, 100_500, 10_350_000, 999_500, -10_350].map((n) => formatTokens(n)),
    ).toEqual(["2.67K", "2.68K", "10.4K", "101K", "10.4M", "1M", "-10.4K"]);
  });
});

describe("hourly usage formatting", () => {
  it("builds an exact minute-aligned 24-hour request", () => {
    const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour");

    expect(window.resolution).toBe("hour");
    expect(window.sinceTime).toBe("2026-08-10T12:37:00.000Z");
    expect(window.untilTime).toBe("2026-08-11T12:37:00.000Z");
  });
});
