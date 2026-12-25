import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import {
  archivedThreadMatchesSearch,
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  getChangedTypographySettingLabels,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";

describe("archivedThreadMatchesSearch", () => {
  const candidate = {
    environmentLabel: "Grey Mac",
    modelName: "gpt-5.4",
    projectName: "T3 Code",
    projectCwd: "/Users/example/repos/t3code",
    threadTitle: "Add archived thread search",
  };

  it("matches case- and accent-insensitive terms across thread and project metadata", () => {
    expect(archivedThreadMatchesSearch(candidate, "ARCHIVED t3")).toBe(true);
    expect(archivedThreadMatchesSearch(candidate, "example search")).toBe(true);
    expect(archivedThreadMatchesSearch(candidate, "grey 5.4")).toBe(true);
    expect(archivedThreadMatchesSearch({ ...candidate, threadTitle: "Łódź" }, "lodz GRÉY")).toBe(
      true,
    );
  });

  it("requires every search term to match", () => {
    expect(archivedThreadMatchesSearch(candidate, "archived missing")).toBe(false);
  });

  it("treats blank queries as unfiltered", () => {
    expect(archivedThreadMatchesSearch(candidate, "   ")).toBe(true);
  });
});

describe("typography settings restore", () => {
  it("detects family and size changes by font row", () => {
    expect(getChangedTypographySettingLabels(DEFAULT_UNIFIED_SETTINGS)).toEqual([]);
    expect(
      getChangedTypographySettingLabels({
        ...DEFAULT_UNIFIED_SETTINGS,
        fontSizeInterface: 18,
        fontFamilyCode: "Fira Code",
      }),
    ).toEqual(["Interface font", "Code font"]);
    expect(
      getChangedTypographySettingLabels({
        ...DEFAULT_UNIFIED_SETTINGS,
        fontSizeMessage: 16,
      }),
    ).toEqual(["Message font"]);
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
