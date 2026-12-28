import assert from "node:assert/strict";
import test from "node:test";
import { transcriptScroll } from "../apps/mobile/src/use-transcript-scroll.ts";

function viewport(t) {
  let top = 0, resize, visible;
  const rect = y => () => ({ top: y - top });
  const question = { getBoundingClientRect: rect(720) };
  const answer = { getBoundingClientRect: rect(800), previousElementSibling: question };
  const style = new Map();
  const thread = { lastElementChild: answer, style: {
    setProperty: (key, value) => style.set(key, value),
    removeProperty: key => style.delete(key),
    getPropertyValue: key => style.get(key),
  } };
  const box = {
    clientHeight: 500, scrollHeight: 1200,
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.min(value, this.scrollHeight - this.clientHeight); },
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => thread,
  };
  globalThis.getComputedStyle = () => ({ paddingTop: "20px", paddingBottom: "24px", marginBottom: "16px" });
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect() { resize = undefined; }
  };
  t.after(() => {
    delete globalThis.getComputedStyle;
    delete globalThis.ResizeObserver;
  });
  const scroll = transcriptScroll("chat", { current: box }, value => { visible = value; });
  return { box, scroll, style, question, visible: () => visible, grow: pixels => {
    box.scrollHeight += pixels;
    resize([{ target: thread }]);
  } };
}

test("a long answer stays at the question until explicitly followed, including after a resize or completion", t => {
  const { box, scroll, style, visible, grow } = viewport(t);
  const disconnect = scroll.observe("first", true, null);
  assert.equal(box.scrollTop, 700);
  assert.equal(style.get("--reply-space"), "360px");
  grow(900);
  assert.equal(box.scrollTop, 700);
  assert.equal(visible(), true);
  scroll.jump();
  assert.equal(visible(), false);
  grow(300);
  assert.equal(box.scrollTop, 1900);
  box.scrollTop -= 200;
  scroll.update();
  grow(600);
  disconnect();
  scroll.observe("first", false, null);
  assert.equal(box.scrollTop, 1700);
  assert.equal(visible(), true);
});

test("opening history goes to the latest message, regenerating a long prompt leaves the answer in view", t => {
  const { box, question, scroll, grow } = viewport(t);
  const disconnect = scroll.observe("reply:old", false, null);
  grow(500);
  assert.equal(box.scrollTop, 1200);
  disconnect();
  question.getBoundingClientRect = () => ({ top: 20 - box.scrollTop });
  scroll.observe("reply:retry", true, null);
  assert.equal(box.scrollTop, 800 - box.clientHeight * 0.35 - 20);
  grow(1000);
  assert.equal(box.scrollTop, 605);
});
