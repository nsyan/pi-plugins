import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DedupeStore } from "../src/core/dedupe";

test("mark/has 基本语义，重复 mark 幂等且只写一行", () => {
  const dir = mkdtempSync(join(tmpdir(), "dedupe-"));
  const file = join(dir, "dedupe.log");
  try {
    const s = new DedupeStore(file, 6 * 3600_000, () => 1000);
    assert.equal(s.has("e1"), false);
    s.mark("e1");
    s.mark("e1");
    s.mark("e1");
    assert.equal(s.has("e1"), true);
    assert.equal(s.size, 1);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { id: "e1", at: 1000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("重启恢复：TTL 内的条目仍命中（这正是落盘的意义——飞书 6h 内还会重推）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dedupe-"));
  const file = join(dir, "dedupe.log");
  try {
    const s1 = new DedupeStore(file, 6 * 3600_000, () => 1000);
    s1.mark("evt-a");
    s1.mark("evt-b");
    // 「重启」：新实例，时钟只走了 1 小时
    const s2 = new DedupeStore(file, 6 * 3600_000, () => 1000 + 3600_000);
    assert.equal(s2.has("evt-a"), true);
    assert.equal(s2.has("evt-b"), true);
    assert.equal(s2.size, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TTL 外的条目重启后不再命中（超出飞书重推窗口，不可能再来）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dedupe-"));
  const file = join(dir, "dedupe.log");
  try {
    const s1 = new DedupeStore(file, 6 * 3600_000, () => 1000);
    s1.mark("evt-old");
    const s2 = new DedupeStore(file, 6 * 3600_000, () => 1000 + 6 * 3600_000 + 1);
    assert.equal(s2.has("evt-old"), false);
    // 重启后把旧 id 当新事件 mark，不产生重复行问题（幂等写新行）
    s2.mark("evt-old");
    assert.equal(s2.has("evt-old"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("损坏行跳过（daemon 断电半行不致命）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dedupe-"));
  const file = join(dir, "dedupe.log");
  try {
    const s1 = new DedupeStore(file, 6 * 3600_000, () => 1000);
    s1.mark("evt-1");
    // 模拟断电：追加半行
    appendFileSync(file, '{"id":"evt-2","at":');
    const s2 = new DedupeStore(file, 6 * 3600_000, () => 1001);
    assert.equal(s2.has("evt-1"), true);
    assert.equal(s2.has("evt-2"), false);
    s2.mark("evt-2"); // 追加在半行后 → 该行损坏但 evt-2 行完整写在下一行
    assert.equal(s2.has("evt-2"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("无文件（纯内存模式）可用", () => {
  const s = new DedupeStore(undefined, 1000, () => 1);
  s.mark("x");
  assert.equal(s.has("x"), true);
});
