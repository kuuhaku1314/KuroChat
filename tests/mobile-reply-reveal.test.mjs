import assert from "node:assert/strict";
import test from "node:test";
import { ReplyTextReveal, finishRevealMs } from "../apps/mobile/src/reply-text-reveal.ts";

function frames(text, hz) {
  const reveal = new ReplyTextReveal();
  reveal.finishBy = finishRevealMs;
  const offsets = [];
  for (let t = 0; t <= finishRevealMs + 40; t += 1000 / hz) {
    const end = reveal.advance(text, t);
    if (end !== offsets.at(-1)) offsets.push(end);
    if (end === text.length) break;
  }
  return offsets;
}

test("burst text advances across display frames at different refresh rates and drains by the deadline", () => {
  for (const hz of [30, 60, 120]) {
    const text = "新".repeat(240);
    const offsets = frames(text, hz);
    assert.equal(offsets[0], 1);
    assert.equal(offsets.at(-1), text.length);
    assert.ok(offsets.length >= Math.floor(hz / 2));
    assert.ok(offsets.every((end, i) => end - (offsets[i - 1] ?? 0) <= Math.ceil(800 / hz)));
  }
  assert.ok(frames("窗外正在下雨，我们可以听一听雨声。", 60).length >= 12);
});

test("split accents, flags and emoji sequences keep grapheme boundaries on screen", () => {
  const parts = ["测试👩", "🏽‍", "💻、🇨", "🇳和e", "\u0301。"];
  const text = parts.join("");
  const ends = new Set([0, ...Array.from(new Intl.Segmenter().segment(text), s => s.index + s.segment.length)]);
  const reveal = new ReplyTextReveal();
  let arrived = "", now = 0, previous = 0;
  for (const part of parts) {
    arrived += part;
    for (let frame = 0; frame < 7; frame++) {
      const visible = reveal.advance(arrived, now);
      assert.ok(ends.has(visible));
      assert.ok(visible >= previous);
      previous = visible;
      now += 16;
    }
  }
  reveal.finishBy = now + finishRevealMs;
  while (now < reveal.finishBy + 40) {
    assert.ok(ends.has(reveal.advance(arrived, now)));
    now += 16;
  }
  assert.equal(reveal.visible, text.length);
});

test("a restored prefix is already visible and a pause does not accumulate a catch-up burst", () => {
  const reveal = new ReplyTextReveal(4);
  assert.equal(reveal.advance("已有内容", 0), 4);
  assert.equal(reveal.advance("已有内容" + "续".repeat(100), 30_000), 5);
});
