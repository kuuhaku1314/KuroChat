import assert from "node:assert/strict";
import test from "node:test";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkPendingMath, StreamingMarkdownBlocks } from "../apps/mobile/src/streaming-markdown.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const syntax = text => JSON.parse(JSON.stringify(parser.parse(text).children,
  (key, value) => key === "position" ? undefined : value));

function assertView(view, text) {
  const blocks = [...view.stable, view.active];
  let offset = 0;
  for (const block of blocks) {
    assert.equal(block.start, offset);
    offset += block.source.length;
  }
  assert.equal(blocks.map(block => block.source).join(""), text);
  assert.deepEqual(blocks.flatMap(block => syntax(block.source)), syntax(text), JSON.stringify(text));
}

test("streamed block boundaries preserve Markdown as lines and markers arrive", () => {
  const cases = [
    "段落 🐈\r\n#先别当成标题\r\n\r\n标题\r\n===\r\n\r\n后文",
    "# 列表\n\n1. 第一项\n   - 嵌套一\n\n     嵌套二\n2. 第二项\n\n后文\n---\n\n完",
    "> 引用\n>\n> - 项目\n>   后续\n\n\n  # 标题\n\n    缩进代码\n    尾部",
    "首段\n\n````js\nconst items = {\n\n  [key]: 1,\n};\n```\n````\n\n结束\n",
    "段落\n\n| 项目 | 数量 |\n| :--- | ---: |\n| 售价 | 2 |\n\n公式 $x + y$\n\n$$\nx^2\n\n+ 1\n$$\n\n结尾\n",
    "前文\n\n| 跨行\n| 标题 |\n| --- |\n| 值 |\n\n---\n",
    "    -\n*\n~\n\n最后一段\n",
  ];
  for (const source of cases) {
    const stream = new StreamingMarkdownBlocks();
    for (let i = 1; i <= source.length; i++) assertView(stream.update(source.slice(0, i)), source.slice(0, i));
  }
});

test("closed blocks are reused and an unfinished heading cannot seal a paragraph", () => {
  const stream = new StreamingMarkdownBlocks();
  const prior = stream.update("# 说明\n\n一行正文\n");
  assert.equal(prior.stable.length, 1);
  const next = stream.update("# 说明\n\n一行正文\n#");
  assert.strictEqual(next.stable, prior.stable);
  const later = stream.update("# 说明\n\n一行正文\n#仍是正文\n\n下一段\n");
  assert.strictEqual(later.stable[0], prior.stable[0]);
  assertView(later, "# 说明\n\n一行正文\n#仍是正文\n\n下一段\n");
});

test("reference links and footnotes keep their document scope even when their definitions arrive later", () => {
  for (const source of [
    "查看 [主页][site]\n\n第二段\n\n[site]:\n  https://example.org\n",
    "脚注[^f]\n\n第二段\n\n> [^f]: 注释正文\n\n结尾\n",
    "[ref]: /page\n\n# 标题\n\n见 [ref]。",
  ]) {
    const stream = new StreamingMarkdownBlocks();
    for (let i = 1; i <= source.length; i++) assertView(stream.update(source.slice(0, i)), source.slice(0, i));
    assert.equal(stream.update(source).stable.length, 0);
    const replacement = "新内容\n\n下一段\n";
    const fresh = stream.update(replacement);
    assert.equal(fresh.stable.length, 1);
    assertView(fresh, replacement);
  }
});

test("literal markers in code do not invalidate previous rendered blocks", () => {
  const stream = new StreamingMarkdownBlocks();
  const start = "# 示例\n\n````js\n";
  const stable = stream.update(start).stable[0];
  const source = start + "const dict = { [key]: true };\n\n````\n\n后文\n";
  const next = stream.update(source);
  assert.strictEqual(next.stable[0], stable);
  assertView(next, source);
});

test("unfinished display math is plain text until its real closing fence, including in containers", () => {
  const live = parser().use(remarkPendingMath);
  function blocks(text) {
    const result = [];
    function visit(node) {
      if (["math", "inlineMath", "code"].includes(node.type)) result.push(node);
      for (const child of node.children ?? []) visit(child);
    }
    visit(live.parse(text));
    return result;
  }
  const cases = [
    ["> - $$$\r\n>   x_{1}\r\n>   $$", ">   $$$$"],
    ["- ````math\n  x + 1\n  ```", "  ````"],
    ["$$\nx_{1\n \t", "$$"],
    ["   $$ latex\nx_{1\n$$ with extra text", "$$"],
  ];
  for (const [prefix, end] of cases) {
    const [pending] = blocks(prefix);
    assert.equal(pending.data?.hName, "div");
    assert.deepEqual(pending.data.hChildren, [{ type: "text", value: pending.value }]);
    const [closed] = blocks(prefix + "\n" + end);
    assert.notEqual(closed.data?.hName, "div");
  }
  const [inline, plainCode, closed, open] = blocks("$x$\n\n```js\nlet a;\n```\n\n$$\ny\n$$\n\n$$\nz");
  assert.equal(inline.type, "inlineMath");
  assert.equal(plainCode.lang, "js");
  assert.equal(closed.data.hName, "pre");
  assert.equal(open.data.hName, "div");
});
