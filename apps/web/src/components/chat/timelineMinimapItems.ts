import { GITHUB_ALERT_MARKER } from "@t3tools/shared/markdownGithubAlerts";
import { scriptNumber } from "@t3tools/shared/markdownClipboard";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import type { Nodes } from "hast";

import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import { isEscapedAlertQuote, isMarkdownHardBreak, markdownTree } from "~/markdown/wordsHast";

// Elements whose children run together; every other element is separated by a space.
// A tight list item holds its text bare, without the paragraph a loose one wraps it in.
const INLINE_PARENTS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "td",
  "th",
  "em",
  "strong",
  "del",
  "a",
  "code",
  "span",
  "sup",
  "sub",
  // Inline raw HTML the chat keeps.
  "b",
  "i",
  "s",
  "strike",
  "ins",
  "kbd",
  "q",
  "samp",
  "tt",
  "var",
  // Raw HTML blocks that hold one run of text, like a paragraph.
  "summary",
  "dt",
  "dd",
  // Inline raw HTML the chat unwraps to its text.
  "u",
  "mark",
  "small",
  "big",
  "abbr",
  "cite",
  "dfn",
  "font",
  "time",
]);

// Blocks stay apart even inside an element whose inline children run together, like paragraphs in a dd.
const BLOCK_CHILDREN = new Set([
  "p",
  "div",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "dl",
  "table",
  "details",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

function isInlineImage(node: Nodes | undefined): boolean {
  if (node?.type !== "element") return false;
  if (node.tagName === "img") return true;
  if (node.tagName !== "a") return false;
  const children = node.children.filter(
    (child) => child.type !== "text" || child.value.trim() !== "",
  );
  const child = children[0];
  return children.length === 1 && child?.type === "element" && child.tagName === "img";
}

// Labels of neighbouring badge images get a space; an empty image neither adds nor breaks one.
function inlineChildrenText(children: ReadonlyArray<Nodes>): string {
  let text = "";
  let afterLabeledImage = false;
  for (const child of children) {
    const value = markdownNodeText(child);
    if (child.type === "element" && BLOCK_CHILDREN.has(child.tagName)) {
      text += ` ${value} `;
      afterLabeledImage = false;
      continue;
    }
    const image = isInlineImage(child);
    if (image && value === "") continue;
    text += image && afterLabeledImage ? ` ${value}` : value;
    afterLabeledImage = image;
  }
  return text;
}

function markdownNodeText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if (node.type === "element" && node.tagName === "br") return " ";
  if (node.type === "element" && node.tagName === "img") return String(node.properties.alt ?? "");
  if (node.type === "element" && node.tagName === "input" && node.properties.type === "checkbox") {
    return node.properties.checked ? "[x]" : "[ ]";
  }
  if (node.type !== "element" && node.type !== "root") return "";
  // Footnote markers and the footnote list are not part of the message's prose.
  if (
    node.type === "element" &&
    (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
  )
    return "";
  if (node.type === "element" && node.tagName === "blockquote") {
    // A GitHub alert's marker shows as the callout's label, as wordsHast reads it, not as text.
    const paragraph = node.children.find((child) => child.type === "element");
    const first = paragraph?.type === "element" && paragraph.tagName === "p" ? paragraph : null;
    const opening = first?.children[0];
    const alert = opening?.type === "text" ? GITHUB_ALERT_MARKER.exec(opening.value) : null;
    if (
      opening?.type === "text" &&
      alert &&
      !isEscapedAlertQuote(node) &&
      (alert[0].endsWith("\n") ||
        first?.children.length === 1 ||
        isMarkdownHardBreak(first?.children[1]))
    ) {
      opening.value = opening.value.slice(alert[0].length);
    }
  }
  const text =
    node.type === "element" && INLINE_PARENTS.has(node.tagName)
      ? inlineChildrenText(node.children)
      : node.children.map(markdownNodeText).join(" ");
  // Like copied text: 10<sup>6</sup> is not 106.
  if (node.type === "element" && node.children.every((child) => child.type === "text")) {
    const scripted = scriptNumber(node.tagName, text);
    if (scripted !== null) return scripted;
  }
  // A thread autolink's only text is its URL.
  return node.type === "element" && node.tagName === "a" && parseThreadLinkHref(text) !== null
    ? "a thread"
    : text;
}

/** Markdown as one line of the text it renders, without markup or link targets. */
export function markdownPlainText(
  markdown: string,
  options?: { escapeHtml?: boolean; singleTilde?: boolean },
): string {
  return markdownNodeText(markdownTree(renderCodexDirectivesForCopy(markdown), options))
    .replace(/\s+/g, " ")
    .trim();
}
