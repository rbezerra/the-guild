import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isMarkdownArtifact,
  parseMarkdown,
  renderMarkdownToFragment,
  sanitizeMarkdownUrl,
} from "../src/observer/public/markdown.js";

/**
 * Lightweight strict DOM harness that implements only safe DOM construction primitives
 * and throws immediately on any unsafe HTML injection or inline style writes (CSP guard).
 */
function createFakeDocument() {
  class FakeNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.childNodes = [];
      this.parentNode = null;
    }

    appendChild(child) {
      if (child.nodeType === 11) {
        // DocumentFragment: move all children into this node
        const kids = child.childNodes.slice();
        child.childNodes.length = 0;
        for (const k of kids) {
          this.appendChild(k);
        }
        return child;
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }

    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }

    set textContent(val) {
      this.childNodes = [];
      const str = String(val ?? "");
      if (str.length > 0) {
        const textNode = new FakeText(str);
        textNode.parentNode = this;
        this.childNodes.push(textNode);
      }
    }
  }

  class FakeText extends FakeNode {
    constructor(data) {
      super(3);
      this.data = String(data);
    }

    get textContent() {
      return this.data;
    }

    set textContent(val) {
      this.data = String(val ?? "");
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1);
      this.tagName = String(tagName).toLowerCase();
      this.attributes = new Map();
      this.disabled = false;
      this.checked = false;

      for (const forbidden of ["innerHTML", "outerHTML", "insertAdjacentHTML", "style"]) {
        Object.defineProperty(this, forbidden, {
          enumerable: false,
          get() {
            throw new Error(`Forbidden DOM property read: ${forbidden}`);
          },
          set() {
            throw new Error(`Forbidden DOM property write: ${forbidden}`);
          },
        });
      }
    }

    get className() {
      return this.attributes.get("class") ?? "";
    }

    set className(val) {
      this.attributes.set("class", String(val));
    }

    setAttribute(name, value) {
      const lower = String(name).toLowerCase();
      if (lower === "style") {
        throw new Error("CSP violation: inline style attribute is forbidden");
      }
      if (lower.startsWith("on")) {
        throw new Error(`XSS violation: inline event attribute "${lower}" is forbidden`);
      }
      this.attributes.set(lower, String(value));
    }

    getAttribute(name) {
      const lower = String(name).toLowerCase();
      return this.attributes.has(lower) ? this.attributes.get(lower) : null;
    }
  }

  class FakeFragment extends FakeNode {
    constructor() {
      super(11);
    }
  }

  return {
    createDocumentFragment() {
      return new FakeFragment();
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    createTextNode(text) {
      return new FakeText(text);
    },
    write() {
      throw new Error("document.write is forbidden");
    },
  };
}

function findAll(root, predicate, out = []) {
  for (const child of root.childNodes) {
    if (predicate(child)) {
      out.push(child);
    }
    if (child.childNodes && child.childNodes.length > 0) {
      findAll(child, predicate, out);
    }
  }
  return out;
}

function findElements(root, tagName) {
  const target = tagName.toLowerCase();
  return findAll(root, (n) => n.nodeType === 1 && n.tagName === target);
}

function hasNestedTag(root, tagName, inside = false) {
  const target = tagName.toLowerCase();
  for (const child of root.childNodes) {
    const matches = child.nodeType === 1 && child.tagName === target;
    if (matches && inside) {
      return true;
    }
    if (child.childNodes && child.childNodes.length > 0) {
      if (hasNestedTag(child, target, inside || matches)) {
        return true;
      }
    }
  }
  return false;
}

describe("observer/markdown: artifact detection and URL sanitization", () => {
  it("detects .md artifacts case-insensitively and by text/markdown contentType", () => {
    assert.equal(isMarkdownArtifact("spec.md"), true);
    assert.equal(isMarkdownArtifact("logs/NOTES.MD"), true);
    assert.equal(isMarkdownArtifact("drafts/article-pt-BR.md"), true);
    assert.equal(isMarkdownArtifact("unknown", "text/markdown; charset=utf-8"), true);
    assert.equal(isMarkdownArtifact("unknown", "TEXT/MARKDOWN"), true);

    assert.equal(isMarkdownArtifact("artifacts/gauntlet-report-1.json", "application/json; charset=utf-8"), false);
    assert.equal(isMarkdownArtifact("artifacts/attempt-1.patch", "text/plain; charset=utf-8"), false);
    assert.equal(isMarkdownArtifact("logs/run.log", "text/plain; charset=utf-8"), false);
    assert.equal(isMarkdownArtifact("notes.md.bak", "text/plain; charset=utf-8"), false);
    assert.equal(isMarkdownArtifact("", ""), false);
  });

  it("sanitizes Markdown URLs strictly to http(s) and rejects control-char obfuscation", () => {
    assert.equal(
      sanitizeMarkdownUrl("https://github.com/rbezerra/the-guild"),
      "https://github.com/rbezerra/the-guild"
    );
    assert.equal(
      sanitizeMarkdownUrl("  <http://example.com/path?a=1#top>  "),
      "http://example.com/path?a=1#top"
    );
    assert.equal(
      sanitizeMarkdownUrl("https://en.wikipedia.org/wiki/Foo_(bar)"),
      "https://en.wikipedia.org/wiki/Foo_(bar)"
    );

    for (const bad of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "java\tscript:alert(1)",
      "ht\ttps://example.com",
      "https://example.com\nfoo",
      "data:text/html,<script>1</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/123",
      "mailto:test@example.com",
      "//evil.example/script.js",
      "/relative/path",
      "<>",
      "",
      null,
      undefined,
    ]) {
      assert.equal(sanitizeMarkdownUrl(bad), "", `Expected unsafe URL to be rejected: ${JSON.stringify(bad)}`);
    }
  });
});

describe("observer/markdown: blocks, headings, paragraphs, interruption, and CRLF", () => {
  it("renders ATX headings h1-h6, trailing hash trimming, paragraphs, hard breaks, and CRLF", () => {
    const doc = createFakeDocument();
    const md = [
      "# Title One ##",
      "## C#",
      "### Issue #33 ###",
      "#### H4",
      "##### H5",
      "###### H6",
      "#",
      "",
      "First line  ",
      "second line\\",
      "third line",
      "soft continuation",
    ].join("\r\n");

    const frag = renderMarkdownToFragment(md, doc);
    assert.equal(findElements(frag, "h1").length, 2);
    assert.equal(findElements(frag, "h1")[0].textContent, "Title One");
    assert.equal(findElements(frag, "h1")[1].textContent, "");
    assert.equal(findElements(frag, "h2")[0].textContent, "C#");
    assert.equal(findElements(frag, "h3")[0].textContent, "Issue #33");
    assert.equal(findElements(frag, "h4")[0].textContent, "H4");
    assert.equal(findElements(frag, "h5")[0].textContent, "H5");
    assert.equal(findElements(frag, "h6")[0].textContent, "H6");

    const paras = findElements(frag, "p");
    assert.equal(paras.length, 1);
    assert.equal(findElements(paras[0], "br").length, 2);
    assert.equal(paras[0].textContent, "First linesecond linethird line soft continuation");
  });

  it("supports standard block-level paragraph interruption without blank lines", () => {
    const doc = createFakeDocument();
    const md = [
      "Intro paragraph",
      "## Next Heading",
      "Paragraph before list",
      "- bullet item",
      "Paragraph before ordered",
      "1. ordered item",
      "Paragraph before quote",
      "> quoted line",
      "Paragraph before fence",
      "```js",
      "const x = 1;",
      "```",
      "Paragraph before hr",
      "---",
      "Paragraph before table",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");

    const frag = renderMarkdownToFragment(md, doc);
    assert.equal(findElements(frag, "h2").length, 1);
    assert.equal(findElements(frag, "ul").length, 1);
    assert.equal(findElements(frag, "ol").length, 1);
    assert.equal(findElements(frag, "blockquote").length, 1);
    assert.equal(findElements(frag, "pre").length, 1);
    assert.equal(findElements(frag, "hr").length, 1);
    assert.equal(findElements(frag, "table").length, 1);
    assert.equal(findElements(frag, "p").length, 8);
  });

  it("returns an empty fragment for empty or whitespace-only input", () => {
    const doc = createFakeDocument();
    assert.equal(renderMarkdownToFragment("", doc).childNodes.length, 0);
    assert.equal(renderMarkdownToFragment("   \r\n\t\n  ", doc).childNodes.length, 0);
  });
});

describe("observer/markdown: lists, nested lists, and read-only task checkboxes", () => {
  it("renders unordered, ordered with custom start, nested mixed lists, checkpoints, and task checkboxes", () => {
    const doc = createFakeDocument();
    const md = [
      "- [ ] Parent task",
      "  - [x] Nested checked child",
      "  - [X] Nested uppercase checked child",
      "- 🛑 Human checkpoint bullet",
      "",
      "3. Third step",
      "   * Nested star bullet",
      "   + Nested plus bullet",
      "4. Fourth step",
    ].join("\n");

    const frag = renderMarkdownToFragment(md, doc);
    const uls = findElements(frag, "ul");
    assert.ok(uls.length >= 2);

    const firstUl = uls[0];
    const parentTaskLi = firstUl.childNodes[0];
    assert.equal(parentTaskLi.tagName, "li");
    assert.equal(parentTaskLi.className, "md-task-item");
    // .md-task-line followed by nested <ul> stacked vertically as sibling
    assert.equal(parentTaskLi.childNodes[0].tagName, "div");
    assert.equal(parentTaskLi.childNodes[0].className, "md-task-line");
    assert.equal(parentTaskLi.childNodes[1].tagName, "ul");

    const checkboxes = findElements(frag, "input");
    assert.equal(checkboxes.length, 3);
    assert.equal(checkboxes[0].getAttribute("type"), "checkbox");
    assert.equal(checkboxes[0].disabled, true);
    assert.equal(checkboxes[0].checked, false);
    assert.equal(checkboxes[1].disabled, true);
    assert.equal(checkboxes[1].checked, true);
    assert.equal(checkboxes[1].getAttribute("checked"), "");
    assert.equal(checkboxes[2].disabled, true);
    assert.equal(checkboxes[2].checked, true);

    assert.equal(firstUl.childNodes[1].textContent, "🛑 Human checkpoint bullet");

    const ols = findElements(frag, "ol");
    assert.equal(ols.length, 1);
    assert.equal(ols[0].getAttribute("start"), "3");
    assert.equal(ols[0].childNodes.length, 2);
  });
});

describe("observer/markdown: GFM pipe tables, blockquotes, horizontal rules, and fenced code", () => {
  it("renders GFM pipe tables with alignment classes, short delimiters, escaped pipes, and code-span pipes", () => {
    const doc = createFakeDocument();
    const md = [
      "| # | Left | Center | Right |",
      "| - | :- | :-: | -: |",
      "| 1 | `a | b` | **bold** | trailing \\|",
      "| 2 | short |",
      "| 3 | x | y | z | extra-ignored |",
      "",
      "No Outer | Pipes",
      ":--- | ---: |",
      "alpha \\| beta | gamma",
      "",
      "---",
    ].join("\n");

    const frag = renderMarkdownToFragment(md, doc);
    const tables = findElements(frag, "table");
    assert.equal(tables.length, 2);

    const t1 = tables[0];
    const t1Headers = findElements(t1, "th");
    assert.equal(t1Headers.length, 4);
    assert.equal(t1Headers[0].className, "");
    assert.equal(t1Headers[1].className, "md-align-left");
    assert.equal(t1Headers[2].className, "md-align-center");
    assert.equal(t1Headers[3].className, "md-align-right");

    const t1Rows = findElements(findElements(t1, "tbody")[0], "tr");
    assert.equal(t1Rows.length, 3);
    // Row 1: code span with pipe preserved, inline bold parsed, escaped trailing pipe preserved
    assert.equal(findElements(t1Rows[0].childNodes[1], "code")[0].textContent, "a | b");
    assert.equal(findElements(t1Rows[0].childNodes[2], "strong")[0].textContent, "bold");
    assert.equal(t1Rows[0].childNodes[3].textContent, "trailing |");
    // Row 2: short row padded to 4 columns
    assert.equal(t1Rows[1].childNodes.length, 4);
    assert.equal(t1Rows[1].childNodes[3].textContent, "");
    // Row 3: excess column truncated to 4 columns
    assert.equal(t1Rows[2].childNodes.length, 4);

    // Table without outer pipes
    const t2Rows = findElements(findElements(tables[1], "tbody")[0], "tr");
    assert.equal(t2Rows[0].childNodes[0].textContent, "alpha | beta");
    assert.equal(t2Rows[0].childNodes[1].textContent, "gamma");

    // Standalone --- remains an <hr>, never a table
    assert.equal(findElements(frag, "hr").length, 1);
  });

  it("renders nested blockquotes and horizontal rules matched before unordered lists", () => {
    const doc = createFakeDocument();
    const md = [
      "> Outer quote",
      "> > Nested quote",
      "> > - Nested list item",
      "> > ```txt",
      "> > quoted code",
      "> > ```",
      "",
      "---",
      "***",
      "___",
      "- - -",
      "* * *",
      "_ _ _",
    ].join("\n");

    const frag = renderMarkdownToFragment(md, doc);
    assert.equal(findElements(frag, "blockquote").length, 2);
    assert.equal(findElements(frag, "pre").length, 1);
    assert.equal(findElements(frag, "hr").length, 6);
    // Only the single list inside the blockquote; `- - -` and `* * *` must not create lists
    assert.equal(findElements(frag, "ul").length, 1);
  });

  it("renders backtick, tilde, nested 4-backtick, and unclosed EOF fenced code blocks", () => {
    const doc = createFakeDocument();
    const md = [
      "````markdown",
      "# Not a heading",
      "```js",
      "const inner = true;",
      "```",
      "````",
      "",
      "~~~python",
      "def greet():",
      "    return '**literal**'",
      "~~~",
      "",
      "```sh",
      "echo truncated-at-eof",
    ].join("\n");

    const frag = renderMarkdownToFragment(md, doc);
    const pres = findElements(frag, "pre");
    assert.equal(pres.length, 3);
    assert.equal(findElements(frag, "h1").length, 0);
    assert.equal(findElements(frag, "strong").length, 0);

    const langLabels = findAll(frag, (n) => n.nodeType === 1 && n.className === "md-code-lang");
    assert.deepEqual(
      langLabels.map((n) => n.textContent),
      ["markdown", "python", "sh"]
    );
    assert.ok(pres[0].textContent.includes("```js"));
    assert.ok(pres[1].textContent.includes("**literal**"));
    assert.equal(pres[2].textContent, "echo truncated-at-eof");
  });
});

describe("observer/markdown: inline formatting, escapes, XSS, nested links, and performance", () => {
  it("renders inline code, emphasis, strikethrough, escapes, and preserves snake_case identifiers", () => {
    const doc = createFakeDocument();
    const md =
      "Use `code`, `` `nested` ``, **bold**, *italic*, ***both***, ~~old~~, " +
      "\\*escaped\\*, \\_under\\_, \\#hash, \\\\slash, and guild_observer_autofollow / max_artificer_attempts.";

    const frag = renderMarkdownToFragment(md, doc);
    const codes = findElements(frag, "code");
    assert.deepEqual(
      codes.map((c) => c.textContent),
      ["code", "`nested`"]
    );
    assert.equal(findElements(frag, "strong").length, 2);
    assert.equal(findElements(frag, "em").length, 2);
    assert.equal(findElements(frag, "del")[0].textContent, "old");

    const fullText = frag.textContent;
    assert.ok(fullText.includes("*escaped*"));
    assert.ok(fullText.includes("_under_"));
    assert.ok(fullText.includes("#hash"));
    assert.ok(fullText.includes("\\slash"));
    assert.ok(fullText.includes("guild_observer_autofollow"));
    assert.ok(fullText.includes("max_artificer_attempts"));
  });

  it("neutralizes XSS payloads, blocks unsafe URLs, avoids <img>, and prevents nested <a> elements", () => {
    const doc = createFakeDocument();
    const md = [
      "<script>alert(1)</script> <img src=x onerror=alert(1)> <svg onload=alert(1)>",
      "",
      "[bad1](javascript:alert(1)) [bad2](JAVASCRIPT:alert(1)) [bad3](java\tscript:alert(1))",
      "[bad4](ht\ttps://example.com) [bad5](data:text/html,<script>1</script>) [bad6](vbscript:1)",
      "[bad7](file:///etc/passwd) [bad8](//evil.example) <javascript:alert(1)>",
      "",
      "[GitHub](https://github.com/rbezerra/the-guild) and [Wiki](https://en.wikipedia.org/wiki/Foo_(bar))",
      "Autolink: <https://example.com/docs>",
      "",
      "![diagram](https://example.com/a.png) and ![xss](javascript:alert(1))",
      "Badge: [![CI](https://img.shields.io/badge.svg)](https://github.com/rbezerra/the-guild)",
      "Nested: [outer [inner](https://a.test)](https://b.test)",
      "Escaped image: \\![escaped](https://example.com/e.png)",
    ].join("\n");

    const frag = renderMarkdownToFragment(md, doc);

    // Zero dangerous or external-fetching elements
    assert.equal(findElements(frag, "script").length, 0);
    assert.equal(findElements(frag, "img").length, 0);
    assert.equal(findElements(frag, "svg").length, 0);
    assert.equal(findElements(frag, "iframe").length, 0);
    assert.equal(hasNestedTag(frag, "a"), false, "Rendered DOM must never contain nested <a> elements");

    // Raw HTML tags rendered strictly as literal text
    assert.ok(frag.textContent.includes("<script>alert(1)</script>"));
    assert.ok(frag.textContent.includes("<img src=x onerror=alert(1)>"));
    assert.ok(frag.textContent.includes("<svg onload=alert(1)>"));

    // Only safe http(s) links survive, all with target="_blank" and rel="noopener noreferrer"
    const links = findElements(frag, "a");
    assert.deepEqual(
      links.map((a) => a.getAttribute("href")),
      [
        "https://github.com/rbezerra/the-guild",
        "https://en.wikipedia.org/wiki/Foo_(bar)",
        "https://example.com/docs",
        "https://example.com/a.png",
        "https://github.com/rbezerra/the-guild",
        "https://b.test",
        "https://example.com/e.png",
      ]
    );
    for (const a of links) {
      assert.equal(a.getAttribute("target"), "_blank");
      assert.equal(a.getAttribute("rel"), "noopener noreferrer");
    }

    // Badge link contains <span class="md-image-fallback">[Image: CI]</span> inside <a>
    const badgeLink = links[4];
    const badgeSpan = findElements(badgeLink, "span")[0];
    assert.ok(badgeSpan);
    assert.equal(badgeSpan.className, "md-image-fallback");
    assert.equal(badgeSpan.textContent, "[Image: CI]");
  });

  it("handles deeply nested structures and 50,000+ pathological unmatched delimiters in linear time", () => {
    const doc = createFakeDocument();

    // Deeply nested blockquotes, lists, and emphasis (must not stack overflow)
    const deepQuote = `${"> ".repeat(80)}deep text`;
    const deepList = Array.from({ length: 40 }, (_, i) => `${"  ".repeat(i)}- item ${i}`).join("\n");
    const deepEmph = `${"*".repeat(120)}inner${"*".repeat(120)}`;
    assert.ok(parseMarkdown(deepQuote).length > 0);
    assert.ok(parseMarkdown(deepList).length > 0);
    assert.ok(renderMarkdownToFragment(deepEmph, doc).textContent.includes("inner"));

    // Pathological single-line unmatched delimiters (50,000+ tokens)
    const inputs = [
      "*a ".repeat(50000),
      "_a ".repeat(50000),
      "**a ".repeat(50000),
      "~~a ".repeat(50000),
      "`".repeat(50000),
      "[".repeat(50000),
      "[a]".repeat(50000),
      "[a]((".repeat(25000) + ")",
    ];

    const startMs = Date.now();
    for (const sample of inputs) {
      const frag = renderMarkdownToFragment(sample, doc);
      assert.ok(frag.childNodes.length > 0);
    }
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 5000, `Pathological inputs took too long (${elapsedMs}ms)`);
  });
});
