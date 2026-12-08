import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../src/core/file-lock.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "flock-"));
}

test("file-lock：正常执行并在结束后删锁（异常也删）", () => {
  const dir = tmp();
  try {
    const lock = join(dir, "x.lock");
    assert.equal(withFileLock(lock, () => 42), 42);
    assert.equal(existsSync(lock), false, "退出后锁必须删掉");

    assert.throws(
      () =>
        withFileLock(lock, () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(existsSync(lock), false, "抛异常也要删锁，否则永久锁死");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file-lock：被别的进程占着时超时报错，不静默写坏文件", () => {
  const dir = tmp();
  try {
    const lock = join(dir, "x.lock");
    writeFileSync(lock, `${Date.now()} 999\n`);
    const t0 = Date.now();
    assert.throws(() => withFileLock(lock, () => 1, { timeoutMs: 40, retryMs: 5 }), /文件锁超时/);
    const waited = Date.now() - t0;
    assert.ok(waited >= 30, `应该等过重试窗口，实际 ${waited}ms`);
    assert.equal(readFileSync(lock, "utf8").includes("999"), true, "不能删别人的锁");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file-lock：残留锁（持有者崩溃）超时后接管", () => {
  const dir = tmp();
  try {
    const lock = join(dir, "x.lock");
    writeFileSync(lock, `1000 999\n`); // 很早以前的时间戳
    const now = () => 100_000;
    assert.equal(withFileLock(lock, () => "ok", { staleMs: 5000, now }), "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file-lock：同一进程内嵌套抢同一把锁会超时（不是可重入锁）", () => {
  const dir = tmp();
  try {
    const lock = join(dir, "x.lock");
    assert.throws(
      () =>
        withFileLock(
          lock,
          () =>
            withFileLock(lock, () => 1, { timeoutMs: 20 }),
          { timeoutMs: 20 },
        ),
      /文件锁超时/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
