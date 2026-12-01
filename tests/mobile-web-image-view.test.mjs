import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Load the real React components with the same automatic JSX runtime used by Vite.
const jsxHook = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const source = readFileSync(new URL(url), "utf8");
    return { format: "module", shortCircuit: true, source: transformSync(source, { loader: "tsx", jsx: "automatic" }).code };
  },
});
const { WebImageResults, WebImageCard } = await import("../apps/mobile/src/WebImageResults.tsx");
jsxHook.deregister();

const result = {
  imageUrl: "https://images.example.com/original.jpg",
  thumbnailUrl: "https://images.example.com/thumb.jpg",
  sourceUrl: "https://example.com/photo",
  caption: "山上的猫",
};
const render = (Component, props) => renderToStaticMarkup(createElement(Component, props));

test("search results start expanded with up to three validated, lazily loaded images", () => {
  const images = [0, 1, 2, 3].map((index) => ({
    ...result, imageUrl: result.imageUrl + "?id=" + index, sourceUrl: result.sourceUrl + index,
  }));
  images.unshift({ ...result, imageUrl: "http://127.0.0.1/private" });
  const html = render(WebImageResults, { images });
  assert.match(html, /收起图片（3）/);
  assert.match(html, /aria-expanded="true"/);
  assert.equal((html.match(/<img /g) ?? []).length, 3);
  assert.equal((html.match(/<a /g) ?? []).length, 6);
  assert.match(html, /href="https:\/\/example.com\/photo0"/);
  assert.doesNotMatch(html, /<link |127\.0\.0\.1|\/photo3/);
  assert.deepEqual([...html.matchAll(/图 ([1-3]) · 山上的猫/g)].map((match) => match[1]), ["1", "2", "3"]);
  const withoutCaptions = render(WebImageResults, { images: images.slice(1, 3).map(({ caption, ...item }) => item) });
  assert.match(withoutCaptions, /<strong>图 2<\/strong>/);
  assert.equal(render(WebImageResults, { images: [] }), "");
});

test("expanded cards use lazy no-referrer thumbnails and keep original and source URLs clickable", () => {
  const html = render(WebImageCard, { image: result, expanded: true });
  assert.match(html, /<img [^>]*src="https:\/\/images.example.com\/thumb.jpg"/);
  assert.match(html, /loading="lazy"/);
  assert.match(html, /referrerPolicy="no-referrer"/i);
  assert.match(html, /href="https:\/\/images.example.com\/original.jpg"/);
  assert.match(html, /href="https:\/\/example.com\/photo"/);
  const { thumbnailUrl, ...originalOnly } = result;
  assert.match(render(WebImageCard, { image: originalOnly, expanded: true }), /src="https:\/\/images.example.com\/original.jpg"/);
  const collapsed = render(WebImageCard, { image: result, expanded: false });
  assert.doesNotMatch(collapsed, /<img /);
  assert.match(collapsed, /href="https:\/\/example.com\/photo"/);
});
