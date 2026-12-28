import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { citationSources, copyReplyMarkdown, remarkHidePendingCitations, remarkSourceLinks } from "../apps/mobile/src/citations.ts";

const url = "https://science.nasa.gov/moon/";
const wrapper = `([science.nasa.gov](${url}))`;
const annotation = (text, token, link = url) => {
  const start = text.indexOf(token);
  assert.notEqual(start, -1);
  return { url: link, title: "NASA", range: { start, end: start + token.length } };
};
const source = { url, title: "NASA" };
const article = { url: "https://www.hongxiu.com/book/123/456", title: "文章" };

function render(text, citations = [], preview = false) {
  const groups = [];
  const html = renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [preview ? remarkHidePendingCitations : remarkSourceLinks(text, citations)],
    components: {
      a({ node, href, children }) {
        if (node.properties.className?.includes("source-chip")) {
          groups.push(JSON.parse(node.properties.dataSourceGroup));
        }
        return createElement("a", { href }, children);
      },
    },
  }, text));
  return { html, groups };
}

test("a source list preserves the first title and order for duplicate URLs", () => {
  const first = { url, title: "月球资料" };
  const second = { url: "https://www.esa.int/", title: "ESA" };
  assert.deepEqual(citationSources([first, second, { ...first, title: "再次引用" }]), [first, second]);
});

test("citations at closing Markdown delimiters stay outside the formatted span", () => {
  for (const text of ["这是**关键结论**", "运行 `npm test`", "*斜体*", "价格 $x$", "## **加粗标题**"]) {
    const citations = [annotation(text, text)];
    const { html, groups } = render(text, citations);
    assert.deepEqual(groups, [[source]], text);
    assert.doesNotMatch(html, /<a [^>]+>.*<\/(?:strong|em|code)>/);
    assert.equal(copyReplyMarkdown(text, citations), text);
  }
});

test("citation chips use known site names while retaining independent hosts and full destination URLs", () => {
  const cases = [
    ["en.wikipedia.org", "Wikipedia"],
    ["www.zhihu.com", "知乎"],
    ["docs.github.com", "GitHub Docs"],
    ["someone.github.io", "someone.github.io"],
    ["en.wikipedia.org.example.net", "en.wikipedia.org.example.net"],
    ["notwikipedia.org", "notwikipedia.org"],
    ["wiki.example.net", "wiki.example.net"],
  ];
  for (const [host, label] of cases) {
    const url = `https://${host}/guide?lang=en#overview`;
    const citation = { url, title: "文章标题" };
    const text = `更多资料。 ([${host}](${url}))`;
    const { html, groups } = render(text, [citation]);
    assert.equal(html, `<p>更多资料。<a href="${url}">${label}</a></p>`);
    assert.deepEqual(groups, [[citation]]);
    assert.equal(render(text, [], true).html, html);
    assert.equal(copyReplyMarkdown(text, [citation]), "更多资料。");
  }
});

test("grouped chips prefer the supplied site name and keep article titles, destinations and copied prose intact", () => {
  const first = { url: "https://en.wikipedia.org/wiki/Git#History", title: "Git", siteName: "Wikipedia English" };
  const second = { url: "https://docs.github.com/en/get-started?ref=guide", title: "Set up Git", siteName: "GitHub Documentation" };
  const text = `可从这里入门。 ([en.wikipedia.org](${first.url})) ([docs.github.com](${second.url}))`;
  const { html, groups } = render(text, [first, second]);
  assert.equal(html, `<p>可从这里入门。<a href="${first.url}">Wikipedia English +1</a></p>`);
  assert.deepEqual(groups, [[first, second]]);
  assert.equal(copyReplyMarkdown(text, [first, second]), "可从这里入门。");
});

test("streaming prose hides even partial native citation markers, while code and ordinary links stay literal", () => {
  const marker = "\uE200cite\uE202turn2search1\uE201";
  const preview = text => render(text, [], true).html;
  for (let i = 1; i <= marker.length; i++) assert.equal(preview("结果" + marker.slice(0, i)), "<p>结果</p>");
  assert.equal(preview("结果" + marker + "。"), "<p>结果。</p>");
  assert.equal(preview("`" + marker + "`"), "<p><code>" + marker + "</code></p>");
  assert.equal(preview("[1](" + url + ")"), '<p><a href="' + url + '">1</a></p>');
  const numbered = `[2](${url})`;
  const text = "及 " + numbered;
  assert.deepEqual(render(text, [annotation(text, numbered)]).groups, [[source]]);
  assert.equal(copyReplyMarkdown(text, [annotation(text, numbered)]), "及 ");
});

test("wrapped domain and numeric placeholders attach to their respective sentence endings", () => {
  const numbered = `[2](${url})`;
  const text = `🌙**资料**${wrapper}。另见月球轨道（${numbered}）。（月球）`;
  const citations = [annotation(text, wrapper), annotation(text, numbered)];
  const { html, groups } = render(text, citations);
  assert.deepEqual(groups, [[source], [source]]);
  const chip = `<a href="${url}">NASA</a>`;
  assert.equal(html, `<p>🌙<strong>资料</strong>。${chip}另见月球轨道。${chip}（月球）</p>`);
  assert.equal(copyReplyMarkdown(text, citations), "🌙**资料**。另见月球轨道。（月球）");
  const standalone = render(numbered, [annotation(numbered, numbered)]);
  assert.deepEqual(standalone.groups, [[source]]);
  assert.equal(standalone.html, `<p><a href="${url}">NASA</a></p>`);
});

test("ordinary prose, hand-written numbers, descriptive links and unrelated domain links survive", () => {
  const link = `[官方原文](${url})`;
  const text = `🌙月球。 [1] (${link}) ${wrapper}`;
  const citations = [
    annotation(text, "月球"), annotation(text, `(${link})`),
    annotation(text, wrapper, "https://example.com/"),
  ];
  const ordinary = `🌙月球。 [1] (${link})`;
  assert.equal(copyReplyMarkdown(text, citations), ordinary);
  const { html, groups } = render(text, citations);
  assert.deepEqual(groups, [[source], [source]]);
  assert.match(html, /🌙月球。<a [^>]*>NASA<\/a> \[1\] \(<a [^>]*>官方原文<\/a>\)/);
  const unrelated = { url: "https://example.org/unrelated", title: "其他" };
  assert.deepEqual(render(text, [unrelated]), render(text));
  assert.equal(copyReplyMarkdown(text, [unrelated]), text);
  for (const plainLink of [`[science.nasa.gov](${url})`, `([science.nasa.gov](https://example.org/))`, `[2](${url})`]) {
    assert.deepEqual(render(plainLink, [source]), render(plainLink));
    assert.equal(copyReplyMarkdown(plainLink, [source]), plainLink);
  }
});

test("overlapping annotations preserve every character and group only valid ranges", () => {
  const text = "🌙中文资料以及更多";
  const primary = annotation(text, "中文资料");
  const secondary = annotation(text, "资料以及", "https://example.com/");
  const sameSpan = { ...primary, url: "https://example.org/" };
  const invalid = { ...primary, range: { start: 1, end: 9 } };
  const citations = [secondary, primary, sameSpan, invalid];
  const { html, groups } = render(text, citations);
  assert.match(html, /^<p>🌙中文资料以及更多<a /u);
  assert.match(html, / \+2<\/a><\/p>$/);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map(s => s.url), [primary.url, sameSpan.url, secondary.url]);
  assert.deepEqual(render(text, [invalid, { ...secondary, range: { start: 0, end: 4000 } }]).groups, []);
  assert.equal(copyReplyMarkdown(text, citations), text);
  assert.deepEqual(citationSources([primary, sameSpan, secondary, invalid]), [primary, sameSpan, secondary]);
});

test("a complete source URL recovers stored links with missing or stale offsets and either parenthesis style", () => {
  for (const [open, close] of [["(", ")"], ["（", "）"]]) {
    const text = `结论。 ${open}[hongxiu.com](${article.url})${close}`;
    for (const citation of [article, { ...article, range: { start: 900, end: 950 } }]) {
      const { html, groups } = render(text, [citation]);
      assert.deepEqual(groups, [[article]]);
      assert.equal(html, `<p>结论。<a href="${article.url}">红袖添香</a></p>`);
      assert.equal(copyReplyMarkdown(text, [citation]), "结论。");
    }
    const preview = render(text, [], true);
    assert.equal(preview.html, render(text, [article]).html);
    assert.equal(preview.groups[0][0].url, article.url);
  }
});

test("each sentence deduplicates by full URL and preserves different articles from the same site", () => {
  const other = { ...article, url: "https://www.hongxiu.com/book/123/789", title: "另一篇" };
  const link = citation => `([hongxiu.com](${citation.url}))`;
  const text = `第一段。 ${link(article)} ${link(other)} ${link(article)}\n\n第二段。 ${link(other)}`;
  const { html, groups } = render(text, [other, article]);
  assert.deepEqual(groups, [[article, other], [other]]);
  assert.equal(html, `<p>第一段。<a href="${article.url}">红袖添香 +1</a></p>\n<p>第二段。<a href="${other.url}">红袖添香</a></p>`);
  assert.equal(copyReplyMarkdown(text, [other, article]), "第一段。\n\n第二段。");
  assert.deepEqual(render(`结论。 ${link(other)}`, [article]).groups, []);
});

test("two sentences retain separate chips and multiple sites for one sentence share one chip", () => {
  const code = { url: "https://github.com/example/project", title: "项目" };
  const forum = { url: "https://www.v2ex.com/t/123", title: "讨论" };
  const text = `第一句。 ([hongxiu.com](${article.url}))第二句！ ([github.com](${code.url})) （[v2ex.com](${forum.url})）`;
  const { html, groups } = render(text, [forum, code, article]);
  assert.deepEqual(groups, [[article], [code, forum]]);
  assert.equal(html, `<p>第一句。<a href="${article.url}">红袖添香</a>第二句！<a href="${code.url}">GitHub +1</a></p>`);
  assert.equal(copyReplyMarkdown(text, [forum, code, article]), "第一句。第二句！");
});

test("precise text ranges stay with their sentences across emphasis and are independent of metadata order", () => {
  const text = "第一句讲**月球**。第二句讲太阳！";
  const citations = [annotation(text, "太阳", article.url), annotation(text, "月球")];
  const { html, groups } = render(text, citations);
  assert.deepEqual(groups.map(group => group.map(s => s.url)), [[url], [article.url]]);
  assert.equal(html, `<p>第一句讲<strong>月球</strong>。<a href="${url}">NASA</a>第二句讲太阳！<a href="${article.url}">红袖添香</a></p>`);
  assert.equal(copyReplyMarkdown(text, citations), text);
});

test("late source metadata never turns an arbitrary prose link into a preview chip", () => {
  const link = `([hongxiu.com](${article.url}))`;
  const inline = `用户填写的地址 ${link} 需要确认。`;
  assert.deepEqual(render(inline, [], true), render(inline));
  const descriptive = `详情。 ([阅读原文](${article.url}))`;
  assert.deepEqual(render(descriptive, [], true), render(descriptive));
  assert.deepEqual(render(descriptive, [article]), render(descriptive));
  assert.equal(copyReplyMarkdown(descriptive, [article]), descriptive);
});

test("copy retains Markdown syntax, code indentation, literal code markers and descriptive links byte for byte", () => {
  const marker = "\uE200cite\uE202turn0search0\uE201";
  const example = `\`${wrapper} ${marker}\`\n\n~~~txt\n  ${wrapper} ${marker}\n~~~\n\n`;
  const plain = `### 🌙轨道\n\n${example}**资料**。 [原网页](${url})。`;
  const text = `${plain} ${wrapper}${marker}`;
  const citations = [source, annotation(text, wrapper)];
  assert.equal(copyReplyMarkdown(text, citations), plain);
  const { html, groups } = render(text, citations);
  assert.deepEqual(groups, [[source]]);
  assert.ok(html.includes(`<code>${wrapper} ${marker}</code>`));
  assert.ok(html.includes(`  ${wrapper} ${marker}\n</code></pre>`));
});

test("an annotated OpenAI private-use citation token has an accessible link instead of a tool identifier", () => {
  const marker = "\uE200cite\uE202turn0search0\uE201";
  const text = "月球" + marker;
  const annotations = [annotation(text, marker)];
  const { html, groups } = render(text, annotations);
  assert.doesNotMatch(html, /turn0search0|\uE200|\uE202|\uE201/);
  assert.deepEqual(groups, [[source]]);
  assert.ok(html.includes(`<a href="${url}">NASA</a>`));
  assert.equal(copyReplyMarkdown(text, annotations), "月球");
  assert.deepEqual(render(text).groups, []);
  assert.equal(copyReplyMarkdown(text), "月球");
});
