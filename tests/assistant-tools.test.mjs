import assert from "node:assert/strict";
import test from "node:test";
import { currentTime, runAssistantTool } from "../apps/gateway/src/assistant-tools.ts";
import { calculate } from "../apps/gateway/src/calculator.ts";

test("calculator preserves exact decimal arithmetic, signs and operator order", () => {
  for (const [expression, value] of [
    ["(1299*3)*(1-15/100)", "3312.45"], ["0.1+.2", "0.3"],
    ["-2^2 + 2^3^2 + (4^(-2))", "508.0625"], ["(1/3)*3", "1"],
  ]) assert.deepEqual(calculate(expression), { ok: true, data: { value, exact: true } });
  assert.deepEqual(calculate("2/3").data, {
    value: "0.666666666666666666666667", exact: false, decimalPlaces: 24,
  });
});

test("calculator rejects unbounded arithmetic, division by zero and non-arithmetic input", () => {
  for (const [expression, code] of [
    ["1/0", "DIVISION_BY_ZERO"], ["0^-1", "DIVISION_BY_ZERO"],
    ["10^1001", "CALCULATION_LIMIT"], ["(".repeat(33) + "1" + ")".repeat(33), "CALCULATION_LIMIT"],
    ["process.exit(0)", "INVALID_EXPRESSION"], ["2(3)", "INVALID_EXPRESSION"],
  ]) assert.equal(calculate(expression).error?.code, code);
  assert.equal(runAssistantTool("calculate", '{"expression":"1+2","extra":5}').error?.code, "INVALID_ARGUMENT");
});

test("current time resolves the device zone, explicit timezone and UTC fallback across dates and DST", () => {
  const summer = new Date("2026-07-01T03:30:00Z");
  const winter = new Date("2026-01-01T03:30:00Z");
  const chicago = currentTime("America/Chicago", "Asia/Shanghai", summer).data;
  assert.deepEqual([chicago.localDate, chicago.localTime, chicago.weekday, chicago.iso8601, chicago.source],
    ["2026-06-30", "22:30:00", "Tuesday", "2026-06-30T22:30:00-05:00", "requested"]);
  assert.equal(currentTime("America/Chicago", undefined, winter).data.iso8601, "2025-12-31T21:30:00-06:00");
  assert.equal(currentTime(null, "Asia/Shanghai", summer).data.iso8601, "2026-07-01T11:30:00+08:00");
  assert.equal(currentTime(null, "+00:00", summer).data.source, "device");
  assert.equal(currentTime(null, "+08:00", summer).data.iso8601, "2026-07-01T11:30:00+08:00");
  assert.equal(currentTime(null, "Invalid/City", summer).data.source, "utc_fallback");
  assert.equal(currentTime("Invalid/City", "Asia/Shanghai", summer).error.code, "INVALID_TIMEZONE");
});
