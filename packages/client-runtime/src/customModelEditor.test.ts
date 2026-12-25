import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  definitionFromDraft,
  draftFromDefinition,
  readInstanceCustomModels,
  settleCustomModel,
  withCustomModelIcon,
  withCustomModels,
  type CustomModelDraft,
} from "./customModelEditor.ts";

const draft = (overrides: Partial<CustomModelDraft>): CustomModelDraft => ({
  slug: "my-model",
  name: "",
  descriptors: [],
  ...overrides,
});

describe("custom model editor", () => {
  it("round-trips a definition through the draft, marking the current value as default", () => {
    const definition = definitionFromDraft(
      draft({
        name: " My Model ",
        descriptors: [
          {
            key: "a",
            type: "select",
            id: "reasoningEffort",
            label: "Reasoning",
            choices: [
              { key: "a1", id: "low", label: "Low", isDefault: false },
              { key: "a2", id: "high", label: "", isDefault: true },
            ],
          },
          { key: "b", type: "boolean", id: "fastMode", label: "Fast Mode", choices: [] },
        ],
      }),
    );

    expect(definition).toEqual({
      slug: "my-model",
      name: "My Model",
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "high", isDefault: true },
            ],
            currentValue: "high",
          },
          { id: "fastMode", label: "Fast Mode", type: "boolean" },
        ],
      },
    });

    const reopened = draftFromDefinition(definition);
    expect(reopened.name).toBe("My Model");
    expect(reopened.descriptors.map((descriptor) => descriptor.id)).toEqual([
      "reasoningEffort",
      "fastMode",
    ]);
    expect(reopened.descriptors[0]!.choices.map((choice) => choice.isDefault)).toEqual([
      false,
      true,
    ]);
  });

  it("keeps editing the model a lost reply had added", () => {
    const sent = definitionFromDraft(draft({}));
    const settle = (next: CustomModelDraft, stored = [sent]) =>
      settleCustomModel({ kind: "add" }, next, [], stored, sent, mSource);
    const option = { key: "a", type: "select", id: "", label: "", choices: [] } as const;

    expect(settle(draft({}))).toEqual({ kind: "saved" });
    expect(settle(draft({ descriptors: [option] }))).toMatchObject({ field: "options" });
    expect(settle(draft({ name: "Renamed" }))).toMatchObject({
      kind: "write",
      customModels: [{ slug: "my-model", name: "Renamed" }],
    });
    // Someone else's model of that name is still a duplicate.
    expect(settle(draft({}), [{ ...sent, name: "Theirs" }])).toMatchObject({ field: "slug" });
  });

  it("drops a removed model's icon with the model and keeps the others", () => {
    const icons = { "gpt-6-astra": "codex", "glm-5(high)": "zai", constructor: "claudeAgent" };
    const instance = {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: {
        binaryPath: "claude",
        customModels: ["gpt-6-astra=Astra", "glm-5(high)", "constructor"],
        customModelIcons: icons,
      },
    };
    const [astra, ...others] = readInstanceCustomModels(instance);
    expect(astra).toEqual({ slug: "gpt-6-astra", name: "Astra", capabilities: null });

    const removed = withCustomModels(instance, others);
    expect(removed.config).toEqual({
      binaryPath: "claude",
      customModels: ["glm-5(high)", "constructor"],
      customModelIcons: { "glm-5(high)": "zai", constructor: "claudeAgent" },
    });
    expect(withCustomModels(removed, readInstanceCustomModels(instance)).config).toMatchObject({
      customModelIcons: { "glm-5(high)": "zai", constructor: "claudeAgent" },
    });
    expect(withCustomModels(removed, []).config).toEqual({
      binaryPath: "claude",
      customModels: [],
    });
  });

  it("sets and clears one model's icon", () => {
    const instance = {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: { customModels: ["glm-5"] },
    };
    const set = withCustomModelIcon(instance, "glm-5", "zai");
    expect(set.config).toEqual({ customModels: ["glm-5"], customModelIcons: { "glm-5": "zai" } });
    expect(withCustomModelIcon(set, "glm-5", null)).toEqual(instance);
  });
});
