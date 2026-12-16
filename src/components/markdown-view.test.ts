import type { TemplateResult } from "lit";
import { describe, expect, it } from "vitest";
import { renderMarkdownBlocks, type MarkdownRenderHandlers } from "./markdown-view";

const handlers: MarkdownRenderHandlers = {
  draftTitles: new Map([["abc123", "Draft Title"]]),
  onJumpItem: () => {},
};

/** Recursively flatten Lit TemplateResult strings + primitive/nested values for structural assertions in Node. */
function flattenTemplate(node: unknown): string {
  if (node == null || typeof node === "symbol" || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenTemplate).join("");
  if (typeof node === "object" && "strings" in node && "values" in node) {
    const t = node as TemplateResult;
    let out = "";
    for (let i = 0; i < t.strings.length; i++) {
      out += t.strings[i];
      if (i < t.values.length) {
        const v = t.values[i];
        out += typeof v === "function" ? "[fn]" : flattenTemplate(v);
      }
    }
    return out;
  }
  return "";
}

describe("marked GFM -> Lit renderer", () => {
  it("renders headings directly followed by a list without requiring a blank line", () => {
    const out = flattenTemplate(renderMarkdownBlocks("### Linked Work\n- Item one #65\n- Item two #64", handlers));
    expect(out).toContain("<h3>Linked Work</h3>");
    expect(out).toContain("<ul class=md-list>");
    expect(out).toContain('href=./?item=65 class="ref-chip"');
    expect(out).toContain(">#65</a>");
    expect(out).toContain('href=./?item=64 class="ref-chip"');
    expect(out).toContain(">#64</a>");
  });

  it("renders GFM tables, task lists, strikethrough, blockquotes, and GitHub alerts", () => {
    const md = [
      "| Col A | Col B |",
      "| --- | ---: |",
      "| **bold** | ~~old~~ |",
      "",
      "- [x] Done",
      "- [ ] Todo",
      "",
      "> [!WARNING]",
      "> Watch out for #42",
    ].join("\n");
    const out = flattenTemplate(renderMarkdownBlocks(md, handlers));
    expect(out).toContain("<table>");
    expect(out).toContain("text-align:right");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<del>old</del>");
    expect(out).toContain("is-task-list");
    expect(out).toContain('type="checkbox"');
    expect(out).toContain('class="md-alert" data-kind=warning');
    expect(out).toContain('<div class="md-alert-title">Warning</div>');
    expect(out).toContain('href=./?item=42 class="ref-chip"');
    expect(out).toContain(">#42</a>");
  });

  it("decodes marked HTML entities without double-escaping and blocks unsafe javascript: links", () => {
    const md = `Use \`a & b < c\` with "quotes" & [bad](javascript:alert(1)) and [good](https://example.com) and #local:abc123`;
    const out = flattenTemplate(renderMarkdownBlocks(md, handlers));
    expect(out).toContain('<code class="inline-code">a & b < c</code>');
    expect(out).toContain('with "quotes" & ');
    expect(out).not.toContain("javascript:");
    expect(out).toContain("href=https://example.com");
    expect(out).toContain('href=./?item=local%3Aabc123 class="ref-chip"');
    expect(out).toContain("@Draft: Draft Title</a>");
  });

  it("renders opfs images and <details> blocks safely", () => {
    const md = `![shot](opfs://abc.png)\n\n<details>\n<summary>More</summary>\n\nInside **bold**\n</details>`;
    const out = flattenTemplate(renderMarkdownBlocks(md, handlers));
    expect(out).toContain("<up-media-img");
    expect(out).toContain("src=opfs://abc.png");
    expect(out).toContain("<summary>More</summary>");
    expect(out).toContain("<strong>bold</strong>");
  });

  it("preserves trailing blocks after an unclosed <details> and renders static chips without click handlers", () => {
    const md = "<details><summary>Open</summary>\n\nTrailing #65 paragraph";
    const out = flattenTemplate(renderMarkdownBlocks(md, {}));
    expect(out).toContain("Trailing ");
    expect(out).toContain('<span class="ref-chip is-static">#65</span>');
    expect(out).not.toContain("<a ");
    expect(out).not.toContain("<button");
  });
});
