import assert from "node:assert/strict";
import test from "node:test";
import { hasUnsafePageLink, pageLinks } from "../apps/gateway/src/page-links.ts";

const user = (...parts) => ({ role: "user", parts: parts.map(part => typeof part === "string" ? { type: "text", text: part } : part) });
const previous = user("https://example.org/old");

test("reading uses only text from the latest user turn containing links, including on follow-up", () => {
  const context = [
    previous, { ...user("https://example.org/wrong"), role: "assistant" },
    user("看一下 https://a.example.org", { type: "document", name: "https://files.example.org" }, "再对比 https://b.example.org"),
    { ...user("https://example.org/made-up"), role: "assistant" },
    user("第二个具体说了什么？", { type: "inlineImage", data: "https://ignored.example.org" }),
  ];
  assert.deepEqual(pageLinks(context), ["https://a.example.org/", "https://b.example.org/"]);
  assert.deepEqual(pageLinks(context.slice(-2)), []);
  assert.deepEqual(pageLinks([{ ...user("https://example.org"), role: "tool" }]), []);
  assert.deepEqual(pageLinks([user("请解释 example.org 和 //example.org")]), []);
});

test("link parsing respects punctuation, balanced parentheses, query parameters and canonical order", () => {
  const text = "比较[文档](HTTPS://EXAMPLE.ORG:443/wiki/API_(v2)?x=2&y=1#heading)、" +
    "《http://example.com:80/，》和 `https://例子.中国/原文?id=8`。";
  assert.deepEqual(pageLinks([user(text)]), [
    "https://example.org/wiki/API_(v2)?x=2&y=1", "http://example.com/", new URL("https://例子.中国/原文?id=8").href,
  ]);
  assert.deepEqual(pageLinks([user("见<https://example.org/a#chapter>, https://example.org/a，**https://example.org/b**！")]),
    ["https://example.org/a", "https://example.org/b"]);
  assert.deepEqual(pageLinks([user("https://example.org/1,https://example.org/2.")]), ["https://example.org/1", "https://example.org/2"]);
  assert.deepEqual(pageLinks([user("[https://example.org](https://example.org) 和 __https://example.org/~__")]),
    ["https://example.org/", "https://example.org/~"]);
  assert.equal(hasUnsafePageLink(text), false);
  assert.equal(hasUnsafePageLink("2026 年电影推荐"), false);
  assert.deepEqual(pageLinks([user("-https://example.org/guide")]), ["https://example.org/guide"]);
  assert.ok(hasUnsafePageLink("+https://example.org/?access_token=private"));
});

test("unsafe URLs disable the whole set without renumbering pages or reviving an earlier link", () => {
  const invalid = [
    "ftp://example.org", "file:///tmp/a", "https:///example.org", "https://", "https://localhost",
    "http://intranet", "http://printer.local", "https://router.home.arpa", "https://service.internal.",
    "http://127.0.0.1", "http://0x7f000001", "http://169.254.169.254/", "http://[::1]", "https://[::ffff:10.0.0.1]/",
    "https://8.8.8.8", "https://a..com/", "https://-prefix.example.org", "http://example.org:8080/",
    "https://user:pass@example.org", "https://@example.org", "https://example.org\\other",
    "https://example.org/a?access_token=private", "https://example.org/?%74oken=x", "https://example.org/?ApiKey=x",
    "https://example.org/a?ok=1&amp;signature=x", "https://example.org/#access_token=x", "https://example.org/a?sig=x",
    "https://example.org/?X-Amz-Date=20261212", "https://example.org/?next=https%3A%2F%2Fexample.com%2F%3Fkey%3Dx",
  ];
  for (const url of invalid) {
    assert.deepEqual(pageLinks([previous, user(url)]), [], url);
    assert.deepEqual(pageLinks([user("https://example.org/a", url, "https://example.org/b")]), [], url);
    assert.equal(hasUnsafePageLink("总结 " + url), true, url);
  }
});

test("link limits apply to both pasted and canonicalized URLs and reject oversized sets", () => {
  const limit = "https://example.com/".padEnd(2048, "a");
  assert.deepEqual(pageLinks([user(limit)]), [limit]);
  const four = [1, 2, 3, 4].map(i => "https://example.org/" + i);
  assert.deepEqual(pageLinks([user(...four)]), []);
  assert.deepEqual(pageLinks([user(...four.slice(0, 3), four[0])]), four.slice(0, 3));
  for (const input of [limit + "a", "https://example.org/" + "字".repeat(300), four.join(" ")]) {
    assert.deepEqual(pageLinks([previous, user(input)]), []);
    assert.equal(hasUnsafePageLink(input), true);
  }
});
