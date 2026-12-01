import assert from "node:assert/strict";
import test from "node:test";
import { citationSources, remarkCitations } from "../apps/mobile/src/citations.ts";

const pos = (start, end) => ({ start: { offset: start }, end: { offset: end } });
const rawText = (value, start) => ({ type: "text", value, position: pos(start, start + value.length) });

test("citation markers preserve Chinese and emoji and remain outside existing Markdown links", () => {
  const text = "🌙资料 [原文](https://example.test/) 后文";
  const linkEnd = text.indexOf(" 后文");
  const node = {
    type: "paragraph",
    position: pos(0, text.length),
    children: [
      rawText("🌙资料 ", 0),
      { type: "link", url: "https://example.test/", position: pos(5, linkEnd), children: [rawText("原文", 6)] },
      rawText(" 后文", linkEnd),
    ],
  };
  const first = { url: "https://science.nasa.gov/moon/", title: "月球资料", range: { start: 2, end: 4 } };
  const second = { url: "https://www.esa.int/", title: "参考", range: { start: 6, end: 8 } };
  const citations = [first, second, { ...first, range: undefined }];
  const sources = citationSources(citations);
  assert.equal(sources.length, 2);
  remarkCitations(text, citations, sources)()({ type: "root", children: [node] });
  assert.deepEqual(node.children.map((child) => child.value ?? child.url), [
    "🌙资料", first.url, " ", "https://example.test/", second.url, " 后文",
  ]);
  assert.equal(node.children[3].children[0].value, "原文");
});

test("a provider-annotated domain link uses one inline citation", () => {
  const url = "https://science.nasa.gov/moon/";
  const lead = "🌙月球。 ";
  const link = `[science.nasa.gov](${url})`;
  const source = `${lead}(${link})`;
  const marker = { url, title: "NASA Moon", range: { start: lead.length, end: source.length } };
  const paragraph = {
    type: "paragraph", position: pos(0, source.length), children: [
      rawText(`${lead}(`, 0),
      { type: "link", url, position: pos(lead.length + 1, source.length - 1), children: [{ type: "text", value: "science.nasa.gov" }] },
      rawText(")", source.length - 1),
    ],
  };
  remarkCitations(source, [marker], [marker])()({ type: "root", children: [paragraph] });
  const links = paragraph.children.filter(({ type }) => type === "link");
  assert.equal(links.length, 1);
  assert.equal(links[0].children[0].value, "1");
});
