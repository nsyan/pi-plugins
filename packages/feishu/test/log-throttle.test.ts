import assert from "node:assert/strict";
import { test } from "node:test";
import { LogThrottle, normalizeLogLine } from "../src/core/log-throttle";

test("normalizeLogLine：时间戳/ID/数字抹平，空白归一", () => {
  const a = normalizeLogLine("[2026-12-08T03:04:05.123Z] ws error: getaddrinfo ENOTFOUND open.feishu.cn id=om_9f8e7d6c5b4a3210 retry 3");
  const b = normalizeLogLine("[2026-12-08T03:05:59.001Z] ws error: getaddrinfo ENOTFOUND open.feishu.cn id=om_1111222233334444 retry 9");
  assert.equal(a, b, "同一条错误的不同时间/ID/次数应归一成同一个 key");
  assert.match(a, /<ts>/);
  assert.match(a, /<n>/);
});

test("同一条日志在窗口内只写第一行，换行时补重复汇总", () => {
  let now = 0;
  const t = new LogThrottle({ windowMs: 60_000, now: () => now });
  assert.deepEqual(t.push("ws error: ENOTFOUND a"), ["ws error: ENOTFOUND a"]);
  now += 1000;
  assert.deepEqual(t.push("ws error: ENOTFOUND a"), [], "重复不写");
  now += 1000;
  assert.deepEqual(t.push("ws error: ENOTFOUND a"), []);
  now += 1000;
  assert.deepEqual(t.push("daemon ready"), ["  ↳ 上一条重复 2 次（已合并）", "daemon ready"], "换行时先补汇总");
});

test("窗口过期后同一行会重新写出", () => {
  let now = 0;
  const t = new LogThrottle({ windowMs: 1000, now: () => now });
  t.push("boom");
  now += 500;
  assert.deepEqual(t.push("boom"), []);
  now += 2000;
  assert.deepEqual(t.push("boom"), ["  ↳ 上一条重复 1 次（已合并）", "boom"]);
});

test("flush 补最后一段重复；无重复时返回空", () => {
  let now = 0;
  const t = new LogThrottle({ windowMs: 60_000, now: () => now });
  assert.deepEqual(t.flush(), []);
  t.push("x");
  now += 1;
  t.push("x");
  assert.deepEqual(t.flush(), ["  ↳ 上一条重复 1 次（已合并）"]);
  assert.deepEqual(t.flush(), [], "重复计数已清零");
});
