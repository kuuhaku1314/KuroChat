const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;
const baseGraphemesPerMs = 0.05;
const catchUpWindowMs = 400;
const clusterLookaheadMs = 160;
const commonStandaloneTail = /^[\p{Unified_Ideograph}\p{Punctuation}\s]$/u;
export const finishRevealMs = 650;

// Re-segment only the last cluster and newly arrived text. SSE boundaries may split
// a flag, a combining accent, or an emoji joined by a zero-width joiner.
function appendBoundaries(ends: number[], text: string, start: number) {
  const tail = text.slice(start);
  if (segmenter) {
    for (const part of segmenter.segment(tail)) ends.push(start + part.index + part.segment.length);
    return;
  }
  // Older Android WebViews lack Intl.Segmenter. Keep common emoji sequences intact.
  let offset = start;
  let previous = "";
  let regionalCount = 0;
  for (const char of tail) {
    const regional = /\p{Regional_Indicator}/u.test(char);
    const joined = previous === "\u200d" || /[\u200d\uFE0E\uFE0F\p{Mark}\p{Emoji_Modifier}]/u.test(char) ||
      (regional && regionalCount % 2 === 1);
    if (previous && !joined) ends.push(offset);
    offset += char.length;
    previous = char;
    regionalCount = regional ? regionalCount + 1 : 0;
  }
  if (previous) ends.push(offset);
}

export class ReplyTextReveal {
  private ends: number[];
  private index = 0;
  private lastFrame?: number;
  private lastAppend = 0;
  private credit = 0;
  finishBy?: number;
  visible: number;

  constructor(start = 0) {
    this.ends = [start];
    this.visible = start;
  }

  advance(text: string, now: number) {
    const ends = this.ends;
    if (ends[ends.length - 1] < text.length) {
      if (ends.length > 1) ends.pop();
      appendBoundaries(ends, text, ends[ends.length - 1]);
      this.lastAppend = now;
    }
    const remaining = ends.length - 1 - this.index;
    const elapsed = this.lastFrame === undefined ? 0 : Math.min(48, Math.max(0, now - this.lastFrame));
    const rate = Math.max(baseGraphemesPerMs + remaining / catchUpWindowMs,
      this.finishBy === undefined ? 0 : remaining / Math.max(1, this.finishBy - now + elapsed));
    this.credit += this.lastFrame === undefined ? 1 : elapsed * rate;
    this.lastFrame = now;
    const steps = Math.floor(this.credit);
    this.credit -= steps;
    // Keep a short lookahead for a cluster that might be continued in the next event.
    const holdTail = this.finishBy === undefined && now - this.lastAppend < clusterLookaheadMs && ends.length > 1 &&
      !commonStandaloneTail.test(text.slice(ends[ends.length - 2]));
    const limit = ends.length - 1 - Number(holdTail);
    this.index = Math.max(this.index, Math.min(limit, this.index + steps));
    this.visible = Math.max(this.visible, ends[this.index]);
    if (this.visible === text.length) {
      this.lastFrame = undefined;
      this.credit = 0;
    }
    return this.visible;
  }
}
