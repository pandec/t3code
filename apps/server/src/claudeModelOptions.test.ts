import { describe, expect, it } from "@effect/vitest";

import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { compileClaudeModelSelection } from "./claudeModelOptions.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  scopeClaudeModelCatalog,
} from "./provider/ClaudeModelCatalog.ts";

const selection = (
  model: string,
  options: NonNullable<ModelSelection["options"]>,
): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claude_test"),
  model,
  options,
});

describe("compileClaudeModelSelection", () => {
  it("compiles context, effort, and settings together", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-4-6", [
          { id: "contextWindow", value: "1m" },
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
        ]),
      ),
    ).toMatchObject({
      apiModelId: "claude-opus-4-6[1m]",
      effort: "max",
      settings: { fastMode: true },
    });
  });

  it("runs Ultracode at the chosen effort and reads the old Ultracode effort as xhigh", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [
          { id: "effort", value: "high" },
          { id: "ultracode", value: true },
        ]),
      ),
    ).toMatchObject({ effort: "high", settings: { ultracode: true } });
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [{ id: "effort", value: "ultracode" }]),
      ),
    ).toMatchObject({ effort: "xhigh", settings: { ultracode: true } });
    const legacyTurnedOff = compileClaudeModelSelection(
      selection("claude-opus-5-5", [
        { id: "effort", value: "ultracode" },
        { id: "ultracode", value: false },
      ]),
    );
    expect(legacyTurnedOff.effort).toBe("xhigh");
    expect(legacyTurnedOff.settings.ultracode).toBe(false);
    expect(
      compileClaudeModelSelection(selection("claude-opus-5-5", [{ id: "effort", value: "high" }]))
        .settings,
    ).not.toHaveProperty("ultracode");
  });

  it("takes a thread's full auto-compact window only while the selection runs on a 1M window", () => {
    const full = { id: "autoCompact", value: "full" };
    const window = (model: string, options: NonNullable<ModelSelection["options"]>) =>
      compileClaudeModelSelection(selection(model, options)).autoCompactWindow;
    expect(window("claude-opus-5-6", [full])).toBe("1000000");
    expect(window("claude-haiku-4-5", [full])).toBeUndefined();
    expect(window("claude-opus-4-6", [{ id: "contextWindow", value: "1m" }, full])).toBe("1000000");
    expect(window("claude-opus-4-6", [{ id: "contextWindow", value: "200k" }, full])).toBe(
      undefined,
    );
    // Default must not restart or update a process that started before the option existed.
    const unset = compileClaudeModelSelection(selection("claude-opus-5-6", []));
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-6", [{ id: "autoCompact", value: "default" }]),
      ),
    ).toEqual(unset);
    expect(
      compileClaudeModelSelection(selection("claude-opus-5-6", [full])).queryIdentity,
    ).not.toBe(unset.queryIdentity);
  });

  it("uses the model default SDK effort alongside prompt-injected effort", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-sonnet-4-6", [{ id: "effort", value: "ultrathink" }]),
      ),
    ).toMatchObject({ effort: "high", promptEffort: "ultrathink" });
  });

  it.each(["gateway-route"])(
    "keeps explicit effort and thinking for %s outside the local catalog",
    (model) => {
      for (const thinking of [true, false]) {
        expect(
          compileClaudeModelSelection(
            selection(model, [
              { id: "effort", value: "max" },
              { id: "thinking", value: thinking },
            ]),
          ),
        ).toMatchObject({
          apiModelId: model,
          effort: "max",
          settings: { alwaysThinkingEnabled: thinking },
        });
      }
      const unconfigured = compileClaudeModelSelection(selection(model, []));
      expect(unconfigured.effort).toBeUndefined();
      expect(unconfigured.settings).toEqual({});
    },
  );

  it("passes explicit thinking through for a configured custom model without a thinking option", () => {
    const catalog = scopeClaudeModelCatalog(BUNDLED_CLAUDE_MODEL_CATALOG, [
      {
        slug: "gateway-sol",
        name: "Gateway Sol",
        capabilities: {
          optionDescriptors: [
            { id: "fastMode", label: "Fast mode", type: "boolean", currentValue: false },
          ],
        },
      },
    ]);
    for (const thinking of [true, false]) {
      expect(
        compileClaudeModelSelection(
          selection("gateway-sol", [{ id: "thinking", value: thinking }]),
          catalog,
        ),
      ).toMatchObject({
        apiModelId: "gateway-sol(high)",
        settings: { alwaysThinkingEnabled: thinking },
      });
    }
  });
});
