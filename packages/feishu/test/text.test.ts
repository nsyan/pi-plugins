import { test } from "node:test";
import assert from "node:assert/strict";
import { byteLength, truncateBytes } from "../src/core/text.js";

test("truncateBytes：未超预算时原样返回，且标记未截断", () => {
  const s = "普通文本 abc";
  const r = truncateBytes(s, 1024);
  assert.equal(r.text, s);
  assert.equal(r.truncated, false);
  assert.equal(r.bytes, byteLength(s));
});

test("truncateBytes：按字节而不是码元截断中文（回归：28K 字符 ≈ 84KB 曾超 30KB 上限）", () => {
  const s = "汉".repeat(20_000); // 60_000 字节，20_000 码元
  const r = truncateBytes(s, 28 * 1024);
  assert.equal(r.truncated, true);
  assert.ok(byteLength(r.text) <= 28 * 1024, `实际 ${byteLength(r.text)} 字节`);
  assert.ok(byteLength(r.text) > 28 * 1024 - 3, "不应该提前停太多");
  assert.ok(r.text.length < s.length);
});

test("truncateBytes：不切在代理对中间（emoji 不留半截）", () => {
  const emoji = "😀"; // 4 字节，2 码元
  const s = emoji.repeat(10);
  for (let budget = 0; budget <= 44; budget++) {
    const r = truncateBytes(s, budget);
    assert.ok(byteLength(r.text) <= budget);
    assert.equal(r.text.length % 2, 0, `budget=${budget} 切出了半个代理对`);
    // 每一段都必须是完整 emoji
    assert.equal(r.text, emoji.repeat(r.text.length / 2));
  }
});

test("truncateBytes：预算为 0 或负数时给空串而不是抛错", () => {
  assert.deepEqual(truncateBytes("abc", 0), { text: "", truncated: true, bytes: 0 });
  assert.deepEqual(truncateBytes("abc", -5), { text: "", truncated: true, bytes: 0 });
});

test("truncateBytes：ASCII 与中文混合按真实字节数算", () => {
  const s = "a" + "汉".repeat(10); // 1 + 30 = 31 字节
  assert.equal(byteLength(s), 31);
  const r = truncateBytes(s, 31);
  assert.equal(r.truncated, false);
  assert.equal(r.text, s);
  const r2 = truncateBytes(s, 30);
  assert.equal(r2.text, "a" + "汉".repeat(9) + "汉".slice(0, 0)); // 30 字节正好装 1+9*3=28 字节 + 切在汉字边界
  assert.ok(byteLength(r2.text) <= 30);
  assert.equal(r2.truncated, true);
});
