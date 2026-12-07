import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_IDLE_SEC, MAX_IDLE_SEC, clampIdleMs, idleTimeoutMs, startIdleTimer } from "../src/core/timeout.js";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("idleTimeoutMs", () => {
  it("没给值用默认 60s", () => {
    assert.equal(idleTimeoutMs(), DEFAULT_IDLE_SEC * 1000);
    assert.equal(idleTimeoutMs(undefined, undefined), 60_000);
  });

  it("主机 defaults 作为回退，显式参数优先", () => {
    assert.equal(idleTimeoutMs(undefined, 30), 30_000);
    assert.equal(idleTimeoutMs(15, 30), 15_000);
  });

  it("非法值退回默认值，而不是当成不超时", () => {
    // 0 / 负数 / NaN 若被当成「无上限」，静默卡死就再也收不回来了。
    assert.equal(idleTimeoutMs(0), DEFAULT_IDLE_SEC * 1000);
    assert.equal(idleTimeoutMs(-5), DEFAULT_IDLE_SEC * 1000);
    assert.equal(idleTimeoutMs(Number.NaN), DEFAULT_IDLE_SEC * 1000);
    assert.equal(idleTimeoutMs(Number.POSITIVE_INFINITY), DEFAULT_IDLE_SEC * 1000);
  });

  it("上限 3600s，小数向下取整", () => {
    assert.equal(idleTimeoutMs(99_999), MAX_IDLE_SEC * 1000);
    assert.equal(idleTimeoutMs(1.9), 1000);
  });
});

describe("startIdleTimer", () => {
  it("一直不 touch 就在 idleMs 后到期一次", async () => {
    const seen: string[] = [];
    startIdleTimer({ idleMs: 30, onExpire: (reason) => seen.push(reason) });
    await tick(90);
    assert.deepEqual(seen, ["idle"]);
  });

  it("touch 续期：持续有输出就一直不杀", async () => {
    const seen: string[] = [];
    const timer = startIdleTimer({ idleMs: 60, onExpire: (reason) => seen.push(reason) });
    for (let i = 0; i < 6; i += 1) {
      await tick(30);
      timer.touch();
    }
    // 总时长 180ms 已超过 idleMs 60ms，但没有一次静默超过 60ms。
    assert.deepEqual(seen, []);
    timer.stop();
  });

  it("续期之后静默仍然会到期", async () => {
    const seen: string[] = [];
    const timer = startIdleTimer({ idleMs: 40, onExpire: (reason) => seen.push(reason) });
    await tick(20);
    timer.touch();
    await tick(20);
    assert.deepEqual(seen, [], "第一次静默 20ms 时不该到期");
    await tick(60);
    assert.deepEqual(seen, ["idle"], "touch 之后重新计满 40ms 才到期");
  });

  it("撞到硬顶时报 ceiling，即使一直在输出", async () => {
    const seen: string[] = [];
    const timer = startIdleTimer({ idleMs: 20, ceilingMs: 100, onExpire: (reason) => seen.push(reason) });
    // 每 10ms 输出一次，远短于 idleMs，但总时长会超过 ceiling。
    for (let i = 0; i < 20; i += 1) {
      await tick(10);
      timer.touch();
    }
    assert.deepEqual(seen, ["ceiling"]);
  });

  it("stop 之后 touch 与到期都不再触发", async () => {
    const seen: string[] = [];
    const timer = startIdleTimer({ idleMs: 20, onExpire: (reason) => seen.push(reason) });
    timer.stop();
    timer.touch();
    await tick(60);
    assert.deepEqual(seen, []);
  });

  it("只回调一次：到期后再 touch 不会复活", async () => {
    const seen: string[] = [];
    const timer = startIdleTimer({ idleMs: 20, onExpire: (reason) => seen.push(reason) });
    await tick(50);
    timer.touch();
    await tick(50);
    assert.deepEqual(seen, ["idle"]);
  });
});

describe("clampIdleMs（传输层入参是毫秒）", () => {
  it("毫秒入参按毫秒收，不再当秒", () => {
    // 回归：80ms 曾被 idleTimeoutMs 当成 80s，超时用例跑满 5s 也不触发。
    assert.equal(clampIdleMs(80), 80);
    assert.equal(clampIdleMs(60_000), 60_000);
  });

  it("缺省与非正值退回 60s", () => {
    assert.equal(clampIdleMs(undefined), 60_000);
    assert.equal(clampIdleMs(0), 60_000);
    assert.equal(clampIdleMs(-1), 60_000);
    assert.equal(clampIdleMs(Number.NaN), 60_000);
  });

  it("上限 3600s 折成毫秒", () => {
    assert.equal(clampIdleMs(99_999_999), MAX_IDLE_SEC * 1000);
  });
});
