import assert from "node:assert/strict";
import test from "node:test";
import { formatCount, formatExactCount } from "../web/count-format.js";

test("small counts stay exact; thousands and larger counts use short English units", () => {
  for (const [value, expected] of [
    [0, "0"], [54, "54"], [998, "998"], [999, "999"], [1000, "1K"], [1200, "1.2K"],
    [1234, "1.2K"], [9999, "10K"], [10000, "10K"], [12000, "12K"], [12345, "12K"],
    [100000, "100K"], [123456, "123K"], [999999, "1M"], [1000000, "1M"],
    [1200000, "1.2M"], [12345678, "12M"], [1000000000, "1B"],
  ]) assert.equal(formatCount(value), expected, String(value));
});

test("rounding promotes a complete unit without producing 1000K or excessive decimals", () => {
  for (const [value, expected] of [
    [9949, "9.9K"], [9950, "10K"], [9998, "10K"], [9999, "10K"], [10001, "10K"],
    [999499, "999K"], [999500, "1M"], [999998, "1M"], [999999, "1M"], [1000001, "1M"],
    [999499999, "999M"], [999500000, "1B"],
  ]) assert.equal(formatCount(value), expected, String(value));
});

test("full counts retain every digit and loading placeholders stay visible", () => {
  assert.equal(formatExactCount(0), "0");
  assert.equal(formatExactCount(123456), "123,456");
  assert.equal(formatExactCount(999999), "999,999");
  assert.equal(formatExactCount(Number.MAX_SAFE_INTEGER), "9,007,199,254,740,991");
  assert.equal(formatCount("…"), "…");
  assert.equal(formatExactCount("…"), "…");
});
