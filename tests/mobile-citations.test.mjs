import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { citationSources, remarkHidePendingCitations, remarkSourceLinks } from "../apps/mobile/src/citations.ts";

const url = "https://science.nasa.gov/moon/";
const wrapper = `([science.nasa.gov](${url}))`;
const annotation = (text, token, link = url) => {
  const start = text.indexOf(token);
  assert.notEqual(start, -1);
  return { url: link, title: "NASA", range: { start, end: start + token.length } };
};
const render = (text, citations) => renderToStaticMarkup(createElement(Markdown, {
  remarkPlugins: [remarkSourceLinks(text, citations)],
}, text));

test("a source list preserves the first title and order for duplicate URLs", () => {
  const first = { url, title: "月球资料" };
  const second = { url: "https://www.esa.int/", title: "ESA" };
  assert.deepEqual(citationSources([first, second, { ...first, title: "再次引用" }]), [first, second]);
});

test("streaming prose hides even partial native citation markers, while code and ordinary links stay literal", () => {
  const marker = "\uE200cite\uE202turn2search1\uE201";
  const preview = source => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkHidePendingCitations] }, source));
  for (let i = 1; i <= marker.length; i++) assert.equal(preview("结果" + marker.slice(0, i)), "<p>结果</p>");
  assert.equal(preview("结果" + marker + "。"), "<p>结果。</p>");
  assert.equal(preview("`" + marker + "`"), "<p><code>" + marker + "</code></p>");
  assert.equal(preview("[1](" + url + ")"), '<p><a href="' + url + '">1</a></p>');
  const numbered = `[2](${url})`;
  const text = "及 " + numbered;
  assert.match(render(text, [annotation(text, numbered)]), /<p>及 <a [^>]*>↗<\/a><\/p>/);
});

test("annotated domain and number placeholders offer inline source links without numbers or stray parentheses", () => {
  const numbered = `[2](${url})`;
  const text = `🌙**资料**${wrapper}。另见月球轨道（${numbered}）。（月球）`;
  const html = render(text, [annotation(text, wrapper), annotation(text, numbered)]);
  assert.equal(html, `<p>🌙<strong>资料</strong><a href="${url}">science.nasa.gov</a>。<a href="${url}" title="NASA">另见月球轨道</a>。（月球）</p>`);
  const standalone = render(numbered, [annotation(numbered, numbered)]);
  assert.match(standalone, /class="source-pointer"/);
  assert.match(standalone, />↗<\/a>/);
});

test("ordinary prose, hand-written numbers, descriptive links and unrelated domain links survive", () => {
  const link = `[官方原文](${url})`;
  const text = `🌙月球。 [1] (${link}) ${wrapper}`;
  const citations = [
    annotation(text, "月球"), annotation(text, `(${link})`),
    annotation(text, wrapper, "https://example.com/"),
  ];
  assert.equal(render(text, citations), render(text, []).replace("月球", `<a href="${url}" title="NASA">月球</a>`));
});

test("overlapping and malformed annotations preserve every character and keep a single click target per phrase", () => {
  const text = "🌙中文资料以及更多";
  const primary = annotation(text, "中文资料");
  const secondary = annotation(text, "资料以及", "https://example.com/");
  const sameSpan = { ...primary, url: "https://example.org/" };
  const invalid = { ...primary, range: { start: 1, end: 9 } };
  const html = render(text, [primary, sameSpan, secondary, invalid]);
  assert.equal(html, `<p>🌙<a href="${url}" title="NASA">中文资料</a><a href="${secondary.url}" title="NASA">以及</a>更多</p>`);
  assert.deepEqual(citationSources([primary, sameSpan, secondary, invalid]), [primary, sameSpan, secondary]);
});

test("source annotations cannot rewrite a code sample or a link without matching offsets", () => {
  const text = `\`${wrapper}\`\n\n${wrapper}`;
  const html = render(text, [annotation(text, wrapper), { url, title: "月球资料" }]);
  assert.match(html, /<code>\(\[science\.nasa\.gov\]/);
  assert.match(html, /\(<a href="https:\/\/science\.nasa\.gov\/moon\/">science\.nasa\.gov<\/a>\)/);
});

test("an annotated OpenAI private-use citation token has an accessible link instead of a tool identifier", () => {
  const marker = "\uE200cite\uE202turn0search0\uE201";
  const text = "月球" + marker;
  const html = render(text, [annotation(text, marker)]);
  assert.doesNotMatch(html, /turn0search0|\uE200|\uE202|\uE201/);
  assert.match(html, /title="查看来源：NASA" class="source-pointer">↗<\/a>/);
});
