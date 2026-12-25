import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  getModelSelectionOptionDescriptors,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";

function parseContextWindowOption(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d+)(k|m)$/i.exec(value.trim());
  if (!match?.[1] || !match[2]) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return amount * (match[2].toLowerCase() === "m" ? 1_000_000 : 1_000);
}

export function resolveKnownContextWindowMaxTokens(
  model: ServerProviderModel | null | undefined,
  modelSelection: ModelSelection | null | undefined,
): number | null {
  if (!model || model.isCustom) return null;
  // Pre-report fallback only. Keep in sync with claudeContextWindow in
  // apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts until fixed
  // capacity moves into shared model capability metadata; once a turn reports,
  // the server's reading (measured against the serving model) wins.
  if (model.slug === "claude-opus-4-8" || model.slug === "claude-opus-4-7") {
    return 1_000_000;
  }
  const descriptor = getModelSelectionOptionDescriptors(modelSelection, model.capabilities).find(
    (candidate) => candidate.id === "contextWindow",
  );
  return parseContextWindowOption(getProviderOptionCurrentValue(descriptor));
}

export function emptyContextWindowSnapshot(input: {
  readonly maxTokens: number;
  readonly compactsAutomatically: boolean;
}): ContextWindowSnapshot {
  return {
    usedTokens: 0,
    totalProcessedTokens: null,
    maxTokens: input.maxTokens,
    remainingTokens: input.maxTokens,
    usedPercentage: 0,
    remainingPercentage: 100,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
    lastUsedTokens: null,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastOutputTokens: null,
    lastReasoningOutputTokens: null,
    toolUses: null,
    durationMs: null,
    compactsAutomatically: input.compactsAutomatically,
    autoCompactThreshold: null,
    cost: null,
    updatedAt: new Date().toISOString(),
  };
}

const formats = new Map<string, Intl.NumberFormat>();

function formatNumber(value: number, locale: string | undefined): string {
  const key = locale ?? "";
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false });
    formats.set(key, format);
  }
  return format.format(value);
}

// Callers pass `useFormattingLocale()` so the React Compiler re-formats on a language switch.
export function formatContextWindowTokens(
  value: number | null,
  locale: string | undefined,
): string {
  if (value === null || !Number.isFinite(value)) {
    return formatNumber(0, locale);
  }
  if (value < 1_000) {
    return formatNumber(Math.round(value), locale);
  }
  if (value < 10_000) {
    return `${formatNumber(Math.round(value / 100) / 10, locale)}k`;
  }
  if (value < 999_500) {
    return `${formatNumber(Math.round(value / 1_000), locale)}k`;
  }
  return `${formatNumber(Math.round(value / 100_000) / 10, locale)}m`;
}
