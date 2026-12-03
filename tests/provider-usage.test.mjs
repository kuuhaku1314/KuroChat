import assert from "node:assert/strict";
import test from "node:test";
import { combineUsage, initialUsage } from "../apps/gateway/src/provider.ts";

test("cache reads and writes are summed independently only when known for every round", () => {
  const known = { inputTokens: 20, outputTokens: 3, cachedInputTokens: 8, cacheWriteInputTokens: 6 };
  const partial = { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0 };
  const expected = { inputTokens: 30, outputTokens: 4, cachedInputTokens: 8 };
  assert.deepEqual(combineUsage(initialUsage, known), known);
  assert.deepEqual(combineUsage(initialUsage, partial), partial);
  assert.deepEqual(combineUsage(known, partial), expected);
  assert.deepEqual(combineUsage(partial, known), expected);
  assert.deepEqual(combineUsage(expected, known), { inputTokens: 50, outputTokens: 7, cachedInputTokens: 16 });
  assert.deepEqual(combineUsage(known, { inputTokens: 5, outputTokens: 0, cacheWriteInputTokens: 2 }),
    { inputTokens: 25, outputTokens: 3, cacheWriteInputTokens: 8 });
  assert.deepEqual(combineUsage(known, known), { inputTokens: 40, outputTokens: 6, cachedInputTokens: 16, cacheWriteInputTokens: 12 });
  assert.equal(combineUsage(combineUsage(known, undefined), known), undefined);
});
