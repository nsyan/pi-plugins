import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstanceLock, pidAlive, releaseInstanceLock } from "../src/core/instance-lock.js";

test("单实例锁：第一次抢到，第二个进程抢不到并拿到持有者 pid", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  try {
    const path = join(dir, "daemon.lock");
    assert.deepEqual(acquireInstanceLock(path, { pid: 111 }), { ok: true });
    assert.equal(readFileSync(path, "utf8").trim(), "111");
    // 111 的判活结果由测试注入：视为活着
    assert.deepEqual(acquireInstanceLock(path, { pid: 222, alive: (p) => p === 111 }), { ok: false, holderPid: 111 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("单实例锁：持有者已死（崩溃残留）时接管而不是永久锁死", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  try {
    const path = join(dir, "daemon.lock");
    writeFileSync(path, "999999\n");
    assert.deepEqual(acquireInstanceLock(path, { pid: 333, alive: () => false }), { ok: true });
    assert.equal(readFileSync(path, "utf8").trim(), "333");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("单实例锁：空/损坏的锁文件不阻塞启动", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  try {
    const path = join(dir, "daemon.lock");
    writeFileSync(path, "not-a-pid\n");
    assert.deepEqual(acquireInstanceLock(path, { pid: 444, alive: () => false }), { ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("释放锁：只删自己那把（pid 不匹配不动）", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  try {
    const path = join(dir, "daemon.lock");
    acquireInstanceLock(path, { pid: 555 });
    assert.equal(releaseInstanceLock(path, 666), false, "别人的锁不能删");
    assert.equal(readFileSync(path, "utf8").trim(), "555");
    assert.equal(releaseInstanceLock(path, 555), true);
    assert.equal(releaseInstanceLock(path, 555), false, "重复释放返回 false");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pidAlive：自己的 pid 活着，明显不存在的 pid 判死", () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive(2 ** 22 + 12345), false);
});
