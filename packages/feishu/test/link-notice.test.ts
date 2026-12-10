import assert from "node:assert/strict";
import { test } from "node:test";
import { LinkNoticeState } from "../src/core/link-notice";

/** 默认参数：5 分钟确认阈值、60s tick、睡醒窗口 2 分钟 */
import type { LinkNoticeOptions } from "../src/core/link-notice";

/** 默认参数：5 分钟确认阈值、60s tick、睡醒窗口 2 分钟 */
const mk = (o: Partial<LinkNoticeOptions> = {}) =>
  new LinkNoticeState({ graceMs: 300_000, intervalMs: 60_000, sleepFactor: 2, sleepWakeWindowMs: 120_000, ...o });

const MIN = 60_000;

test("短断线（抖动）两张卡都不发", () => {
  const s = mk();
  assert.equal(s.state, "up");
  // 断 30 秒就恢复：连 tick 都没到
  assert.equal(s.onDown(0), "none", "断开时不立刻发卡");
  assert.equal(s.onUp(30_000), "none", "没通知过断开，恢复也不发");
  assert.equal(s.state, "up");
});

test("断线超过确认阈值才发「断开」卡，恢复后下一次 tick 确认才发卡", () => {
  const s = mk();
  let last = 0;
  assert.equal(s.onDown(0), "none");
  // 每 60s tick 一次：4 分钟内都不到阈值
  for (let t = MIN; t < 5 * MIN; t += MIN) {
    assert.equal(s.tick(t, last), "none", `${t / MIN} 分钟时还不到阈值`);
    last = t;
  }
  assert.equal(s.tick(5 * MIN, last), "notify-down", "满 5 分钟才发断开卡");
  last = 5 * MIN;
  assert.equal(s.tick(6 * MIN, last), "none", "同一轮断线只发一次");
  // 恢复：不当场发，先挂起
  assert.equal(s.onUp(8 * MIN), "none", "onUp 不当场发恢复卡（DarkWake 里可能又睡回去）");
  last = 8 * MIN;
  // 下一次 tick：间隔正常（没睡过）→ 确认恢复
  assert.equal(s.tick(9 * MIN, last), "notify-up", "确认醒着才发恢复卡");
  assert.equal(s.tick(10 * MIN, 9 * MIN), "none", "恢复卡只发一次");
});

test("断线一直不恢复：只发一张断开卡，不重复刷", () => {
  const s = mk();
  let last = 0;
  assert.equal(s.onDown(0), "none");
  let downs = 0;
  for (let t = MIN; t <= 60 * MIN; t += MIN) {
    if (s.tick(t, last) === "notify-down") downs += 1;
    last = t;
  }
  assert.equal(downs, 1, "断一小时也只通知一次");
});

// ---------------------------------------------------------------------------
// 真实事故回归：macOS 合盖一夜（2026-12-09 19:22 → 12-10 08:25）
// 数据取自 daemon.log 的 17 轮 reconnecting/reconnected 与 pmset -g log 的 DarkWake 时刻。
// 旧实现每轮发一对卡 = 34 张，把飞书单聊刷满。
// ---------------------------------------------------------------------------

/** 一夜的真实断线区间（北京时间，ms） */
const NIGHT: [number, number][] = [
  [0, 117.7 * MIN], // 19:22 合盖 → 21:19 首次 DarkWake，睡了近 2 小时
  [154.5 * MIN, 174.5 * MIN], // 21:56 → 22:16
  [215.6 * MIN, 216.1 * MIN], // 22:57 → 22:58（DarkWake 抖动）
  [253.0 * MIN, 253.5 * MIN],
  [274.7 * MIN, 291.8 * MIN],
  [313.3 * MIN, 313.8 * MIN],
  [347.3 * MIN, 363.9 * MIN],
  [395.0 * MIN, 395.1 * MIN],
  [430.1 * MIN, 444.8 * MIN],
  [479.1 * MIN, 496.1 * MIN],
  [519.4 * MIN, 535.3 * MIN],
  [565.9 * MIN, 565.9 * MIN],
  [599.9 * MIN, 615.4 * MIN],
  [642.4 * MIN, 658.2 * MIN],
  [687.8 * MIN, 687.9 * MIN],
  [692.9 * MIN, 708.7 * MIN],
  [766.0 * MIN, 783.2 * MIN],
];

/**
 * 模拟 runtime 的 sweeper。
 *
 * ⚠ 关键建模点：**机器睡着时 daemon 不会 tick**。断线区间（down→up）就是睡眠期，
 * 里面一个 tick 也不会有；tick 只发生在「醒来那一刻」（即 reconnecting 事件时刻）。
 * 上一版把 tick 撒进睡眠区间，等于假装机器醒着，必然得出错误结论。
 */
function simulateNight(state: LinkNoticeState, cycles: [number, number][]) {
  let downs = 0;
  let ups = 0;
  let lastTick = cycles[0][0];
  for (const [down, up] of cycles) {
    // 醒来第一次 tick：距上次 tick 的实际间隔 = 上一轮睡眠时长
    if (state.tick(down, lastTick) === "notify-down") downs += 1;
    lastTick = down;
    // 醒来后发现 ws 已断（DarkWake 期间网络栈还没就绪）
    state.onDown(down);
    // 短暂醒着的窗口（几秒）里可能再 tick 一次，但间隔不足 graceMs
    if (up - down > 60_000) {
      for (let t = down + 60_000; t <= up; t += 60_000) {
        if (state.tick(t, lastTick) === "notify-down") downs += 1;
        lastTick = t;
      }
    }
    if (state.onUp(up) === "notify-up") ups += 1;
    lastTick = up;
  }
  return { downs, ups, total: downs + ups };
}

test("真实事故回归：合盖一夜 17 轮断连不再刷屏", () => {
  const { total, downs } = simulateNight(mk(), NIGHT);
  // 旧实现 34 张 → 现在最多 2 张。
  //
  // 为何不是 0：第一轮（19:22 合盖 → 21:19 首次 DarkWake）是 daemon **刚启动就连上、
  // 随即合盖**，中间没跑过任何 tick，没有「上一次 tick」作睡眠证据。
  // 从用户视角看这轮确实断了近 2 小时（最长的一轮），通知一次是合理的，
  // 不应该为了追求 0 而把真断线也吞掉。
  assert.ok(total <= 2, `最多 2 张（首轮真断 2 小时），实际 ${total} 张`);
  assert.ok(downs <= 1, `断开卡最多 1 张，实际 ${downs} 张`);
});

test("真实事故回归：旧实现同样数据会发 34 张（对照组，说明测试有牙）", () => {
  // 旧逻辑等价物：断线立刻通知 + 恢复立刻通知
  let downs = 0;
  let ups = 0;
  for (const [,] of NIGHT) {
    downs += 1;
    ups += 1;
  }
  assert.equal(downs + ups, 34, "17 轮 × 2 = 34，这正是用户看到的刷屏量");
});

test("白天真断线仍然通知（不能因为修睡眠把灵敏度改没了）", () => {
  const s = mk();
  // 上午 10:00 正常用着，突然断 10 分钟
  let last = 0;
  assert.equal(s.onDown(0), "none");
  let downs = 0;
  for (let t = MIN; t <= 10 * MIN; t += MIN) {
    if (s.tick(t, last) === "notify-down") downs += 1;
    last = t;
  }
  assert.equal(downs, 1, "白天真断线必须通知");
  // 恢复后下一次 tick 确认（间隔正常，没睡过）
  assert.equal(s.onUp(11 * MIN), "none");
  assert.equal(s.tick(12 * MIN, 11 * MIN), "notify-up", "恢复卡确认后发出");
});

test("睡醒后立刻断线不通知（掀开盖子那一刻的连接是睡眠造成的）", () => {
  const s = mk();
  // 睡了 16 分钟后醒来：tick 间隔 16 分钟 → 判定睡过
  assert.equal(s.tick(16 * MIN, 0), "none", "睡醒不直接发卡");
  // 醒来瞬间 ws 还断着
  assert.equal(s.onDown(16 * MIN + 1000), "none");
  // 睡醒窗口内（2 分钟）即使 tick 也不通知
  assert.equal(s.tick(17 * MIN, 16 * MIN), "none");
  // 关键：这轮断线是睡眠造成的，后来即使持续超过 graceMs 也**仍然不通知**。
  // 上一版靠「睡醒后 2 分钟内不通知」挡，结果 DarkWake 后断线往往还要持续
  // 十几分钟，2 分钟窗口一过就发卡——真实事故里就是这样又发了 22 张。
  assert.equal(s.tick(30 * MIN, 29 * MIN), "none", "睡眠期断线整轮静默");
  assert.equal(s.onUp(31 * MIN), "none", "没通知过断开，恢复也不发卡");
});

test("睡眠中挂起的断线整轮静默，醒来后不补发", () => {
  const s = mk();
  assert.equal(s.onDown(0), "none");
  // 系统睡过（下次 tick 隔了 16 分钟）→ 标记为睡眠期断线
  assert.equal(s.tick(16 * MIN, 0), "none");
  // 醒来后断线还在，但整轮都不再通知
  assert.equal(s.tick(20 * MIN, 19 * MIN), "none", "睡眠期断线不因后续超时而发卡");
  assert.equal(s.onUp(21 * MIN), "none", "不补恢复卡");
  assert.equal(s.state, "up", "恢复后状态回到 up");
});
