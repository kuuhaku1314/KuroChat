import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";

const hook = registerHooks({ load(url, context, next) {
  if (!url.endsWith(".tsx")) return next(url, context);
  const source = readFileSync(new URL(url), "utf8");
  return { format: "module", shortCircuit: true, source: transformSync(source, { loader: "tsx", jsx: "automatic" }).code };
} });
const { StreamingTable } = await import("../apps/mobile/src/StreamingTable.tsx");
const { ExternalLink } = await import("../apps/mobile/src/ExternalLink.tsx");
hook.deregister();

const options = {
  components: { table: ({ children }) => h("div", { className: "table-scroll" }, h("table", null, children)),
    a: ({ href, children }) => h(ExternalLink, { href }, children) },
  remarkPlugins: [remarkGfm, remarkMath], rehypePlugins: [rehypeKatex],
};
const markdown = source => h(Markdown, { ...options, skipHtml: true }, source);
const html = element => renderToStaticMarkup(element).replace(/>\n+</g, "><");

test("table rows preserve GFM cell markup, column counts, alignment and safe links", () => {
  const header = "| A | B | C |\r\n| :- | :-: | -: |\r\n";
  const rows = [
    "| 30.6 | 测试 | 25% | 额外 |",
    "| 26 |",
    "| | 内部\t空格 | |",
    "| 钙\\|铁 | `a\\|b` | $x^2$ |",
    "| **粗体** | [示例](https://example.org) | ~~刪除~~ |",
    "| 不安全 | [链接](javascript:alert) | <b>文字</b> |",
    "| www.example.org | name@example.org | &amp; |",
    "| | 下一行 | 3 |",
    "| | 下一行 | 3 |",
  ];
  for (let i = 0; i <= rows.length; i++) {
    const source = header + rows.slice(0, i).join("\r\n");
    const table = h(StreamingTable, { ...options, source, renderMarkdown: () => { throw Error("unexpected fallback"); } });
    assert.equal(html(table), html(markdown(source)));
  }
  const source = header + rows[0] + "\n\n## 小结\n\n结束。";
  assert.equal(html(h(StreamingTable, { ...options, source, renderMarkdown: markdown })), html(markdown(source)));
});

test("ambiguous table boundaries and document references use the full renderer", () => {
  const samples = [
    "> | A |\n> | --- |\n> | 内容 |",
    "| A | B |\n| --- |\n| 1 | 2 |",
    "| A |\n| --- |\n| 1 |\n# 标题",
    "| A |\n| --- |\n| [链接][ref] |\n\n[ref]: https://example.org",
    "| A |\n| --- |\n| [^1] |\n\n[^1]: 脚注",
  ];
  for (const source of samples) {
    const calls = [];
    const renderMarkdown = text => { calls.push(text); return markdown(text); };
    assert.equal(html(h(StreamingTable, { ...options, source, renderMarkdown })), html(markdown(source)));
    assert.deepEqual(calls, [source]);
  }
});
