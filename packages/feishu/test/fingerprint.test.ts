import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionFingerprints } from "../src/pi/fingerprint";

test("指纹：unknown → capture → match → 修改后 changed → update 恢复 match", () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-"));
  const p = join(dir, "s.jsonl");
  try {
    writeFileSync(p, "line1\n");
    const fp = new SessionFingerprints();
    assert.equal(fp.check(p), "unknown", "无基线");
    fp.capture(p);
    assert.equal(fp.check(p), "match");
    // 外部写入（改内容 + 显式改 mtime 避免同毫秒碰撞）
    writeFileSync(p, "line1\nline2\n");
    const t = new Date(Date.now() + 5000);
    utimesSync(p, t, t);
    assert.equal(fp.check(p), "changed");
    // prompt 完成后推进基线（daemon 自己 flush）
    fp.update(p);
    assert.equal(fp.check(p), "match");
    fp.forget(p);
    assert.equal(fp.check(p), "unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("指纹：文件消失视为 changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-"));
  const p = join(dir, "s.jsonl");
  try {
    writeFileSync(p, "x");
    const fp = new SessionFingerprints();
    fp.capture(p);
    rmSync(p);
    assert.equal(fp.check(p), "changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("指纹：同 size 不同 mtime 也算 changed（内容不变但被动过的兜底）", () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-"));
  const p = join(dir, "s.jsonl");
  try {
    writeFileSync(p, "same");
    const fp = new SessionFingerprints();
    fp.capture(p);
    const t = new Date(Date.now() + 60_000);
    utimesSync(p, t, t); // 只改时间不改内容
    assert.equal(fp.check(p), "changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
