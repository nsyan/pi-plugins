import assert from "node:assert/strict";
import { test } from "node:test";
import { LinkNoticeState } from "../src/core/link-notice";

test("正常断开/恢复各通知一次", () => {
  const s = new LinkNoticeState({ flapWindowMs: 60_000 });
  assert.equal(s.state, "up");
  assert.equal(s.onDown(1000), "notify-down");
  assert.equal(s.onDown(2000), "none", "重复的断开事件不再发卡");
  assert.equal(s.onUp(3000), "notify-up");
  assert.equal(s.onUp(4000), "none", "重复的恢复事件不再发卡");
});

test("抖动合并：窗口内反复断连不刷屏，恢复也不补卡", () => {
  const s = new LinkNoticeState({ flapWindowMs: 60_000 });
  assert.equal(s.onDown(1000), "notify-down");
  assert.equal(s.onUp(2000), "notify-up");
  assert.equal(s.onDown(3000), "none", "1 分钟内的再次断开不发卡");
  assert.equal(s.state, "down");
  assert.equal(s.onUp(4000), "none", "没发过「断开」就不发「恢复」，否则更困惑");
});

test("被节流的断开如果一直不恢复：tick 在窗口后补一张", () => {
  const s = new LinkNoticeState({ flapWindowMs: 60_000 });
  assert.equal(s.onDown(1000), "notify-down");
  assert.equal(s.onUp(2000), "notify-up");
  assert.equal(s.onDown(3000), "none");
  assert.equal(s.tick(30_000), "none", "窗口内不补");
  assert.equal(s.tick(70_000), "notify-down", "窗口过后仍断着 → 补一张");
  assert.equal(s.tick(130_000), "none", "补过就不再重复");
  assert.equal(s.onUp(140_000), "notify-up", "恢复闭环");
});

test("tick 在正常连接下不发任何卡", () => {
  const s = new LinkNoticeState({ flapWindowMs: 60_000 });
  assert.equal(s.tick(10_000), "none");
});
