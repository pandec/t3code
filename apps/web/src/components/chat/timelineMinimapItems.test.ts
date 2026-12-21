import { describe, expect, it } from "vite-plus/test";

import { markdownPlainText } from "./timelineMinimapItems";

describe("markdownPlainText", () => {
  it("uses the text of file links without their targets", () => {
    expect(markdownPlainText("Where does [math.ts](src/math.ts) cover this **now**?")).toBe(
      "Where does math.ts cover this now?",
    );
  });

  it("keeps single tildes as the user message bubble shows them", () => {
    const text = "Deploy takes 2~3 days, review 4~5 days";
    expect(markdownPlainText(text, { singleTilde: false })).toBe(text);
  });

  it("leaves out a GitHub alert marker the message shows as the callout's label", () => {
    const text = "> [!NOTE]  \n> Run the tests first.";
    expect(markdownPlainText(text)).toBe("Run the tests first.");
    const reply = "Done.\n\n> [!warning]\n> The cache is cold.\n\n> [!TIP] Keep this.";
    expect(markdownPlainText(reply)).toBe("Done. The cache is cold. [!TIP] Keep this.");
    expect(markdownPlainText("> \\[!NOTE\\]\n> Literal.")).toBe("[!NOTE] Literal.");
  });

  it("runs the text inside inline HTML together, as the reply shows it", () => {
    const text = "Press <kbd><kbd>Ctrl</kbd>+<kbd>C</kbd></kbd>, then <b>`vp test`.</b>";
    expect(markdownPlainText(text)).toBe("Press Ctrl+C, then vp test.");
  });

  it("previews Codex citations, follow-ups and templates as the chip and label they show", () => {
    const prompt =
      'Is <div class="x"> in :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} or `:codex-file-citation{path="/a.ts"}`?';
    expect(markdownPlainText(prompt, { escapeHtml: true, singleTilde: false })).toBe(
      'Is <div class="x"> in app.ts or :codex-file-citation{path="/a.ts"}?',
    );
    const reply =
      'See :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} and :codex-followup[**run** `vp test`]{prompt="Run the tests"}.\n\n::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/skills/hello" display_name="Hello World" artifact_kind="document"}';
    expect(markdownPlainText(reply)).toBe(
      "See app.ts and run vp test. Hello World (Document template)",
    );
  });

  it("runs the text inside u, mark and small together, as the reply shows it", () => {
    const text = "<mark>**Note**: run</mark> <u>`vp test`.</u> <small>See *docs*.</small>";
    expect(markdownPlainText(text)).toBe("Note: run vp test. See docs.");
  });

  it("runs the text inside a details summary together, as the reply shows it", () => {
    const text =
      "<details>\n<summary>Test output (<code>vp test</code>)</summary>\n\nAll 12 tests passed.\n\n</details>";
    expect(markdownPlainText(text)).toBe("Test output (vp test) All 12 tests passed.");
  });

  it("runs the text inside a definition list's terms and details together", () => {
    const text = "<dl>\n<dt><code>--force</code>:</dt>\n<dd>Skips the <b>check</b>.</dd>\n</dl>";
    expect(markdownPlainText(text)).toBe("--force: Skips the check.");
  });

  it("keeps raised and lowered numbers apart from the digits before them", () => {
    expect(
      markdownPlainText("Capacity is 10<sup>6</sup> rows of H<sub>2</sub>O, decay 10<sup>-3</sup>"),
    ).toBe("Capacity is 10⁶ rows of H₂O, decay 10⁻³");
  });

  it("keeps paragraphs inside a definition's details apart", () => {
    const text = "<dl><dt>Term</dt><dd><p>One.</p><p>Two.</p></dd></dl>";
    expect(markdownPlainText(text)).toBe("Term One. Two.");
  });

  it("keeps task list markers, as copied text does", () => {
    expect(
      markdownPlainText("- [x] Ship it\n- [ ] Tell people", {
        escapeHtml: true,
        singleTilde: false,
      }),
    ).toBe("[x] Ship it [ ] Tell people");
    expect(markdownPlainText("- [x] Tests\n\n- [ ] Docs")).toBe("[x] Tests [ ] Docs");
  });

  it("keeps adjacent badge labels apart, linked or not", () => {
    expect(
      markdownPlainText(
        "[![build](https://x/b.svg)](https://x/ci)[![coverage](https://x/c.svg)](https://x/cov)![](https://x/e.svg)![license](https://x/l.svg)",
      ),
    ).toBe("build coverage license");
  });
});
