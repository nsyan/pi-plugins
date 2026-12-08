import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPinned, PI_WEB_STATE_FILE } from "../src/core/pi-web-state";
import { orderByPinned, parseSessionFile, type IndexEntry } from "../src/core/session-index";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "feishu-pin-"));
}

function entry(id: string, modified: string): IndexEntry {
  return {
    id,
    path: `/tmp/${id}.jsonl`,
    cwd: "/tmp/proj",
    modified,
    messageCount: 1,
    firstMessage: "x",
    fingerprint: { size: 1, mtimeMs: 1 },
    branchCount: 0,
    compactionCount: 0,
  };
}

// ---------- loadPinned ----------

test("loadPinned：只收 number 型 pinnedAt，剔除脏字段", () => {
  const dir = tmpDir();
  try {
    const p = join(dir, PI_WEB_STATE_FILE);
    writeFileSync(
      p,
      JSON.stringify({
        version: 1,
        sessions: {
          "a-uuid": { pinnedAt: 1796172293788 },
          "b-uuid": { pinnedAt: "1796172293788" }, // 字符串：拒收
          "c-uuid": { pinnedAt: Number.NaN }, // NaN：拒收
          "d-uuid": {}, // 未置顶
          "e-uuid": null,
        },
      }),
    );
    const s = loadPinned(p);
    assert.equal(s.mtimeMs > 0, true);
    assert.deepEqual([...s.pinned.entries()], [["a-uuid", 1796172293788]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPinned：文件缺失 → 空置顶 + mtime 0（降级不抛错）", () => {
  const s = loadPinned(join(tmpDir(), "nope", PI_WEB_STATE_FILE));
  assert.equal(s.pinned.size, 0);
  assert.equal(s.mtimeMs, 0);
});

test("loadPinned：半截 JSON → 空置顶 + mtime 0（坏读不进缓存）", () => {
  const dir = tmpDir();
  try {
    const p = join(dir, PI_WEB_STATE_FILE);
    writeFileSync(p, '{"version":1,"sessions":{"a-uuid":{"pinnedAt":12');
    const s = loadPinned(p);
    assert.equal(s.pinned.size, 0);
    assert.equal(s.mtimeMs, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPinned：sessions 缺失 → 空置顶", () => {
  const dir = tmpDir();
  try {
    const p = join(dir, PI_WEB_STATE_FILE);
    writeFileSync(p, JSON.stringify({ version: 1, readAt: { x: 1 } }));
    assert.equal(loadPinned(p).pinned.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- orderByPinned ----------

test("orderByPinned：置顶浮顶按 pinnedAt 倒序，其余保持 modified 倒序", () => {
  const pinned = new Map([
    ["old-pin", 1000], // 先置顶
    ["new-pin", 2000], // 后置顶 → 排更前（对齐 pi-web：最近置顶的在最上）
  ]);
  const list = [entry("plain-a", "2026-12-08T10:00Z"), entry("new-pin", "2026-12-07T10:00Z"), entry("plain-b", "2026-12-06T10:00Z"), entry("old-pin", "2026-12-01T10:00Z")];
  const out = orderByPinned(list, pinned);
  assert.deepEqual(out.map((e) => e.id), ["new-pin", "old-pin", "plain-a", "plain-b"]);
});

test("orderByPinned：pinned 里没有的 id 不受影响；空 map 原数组返回", () => {
  const list = [entry("a", "2026-12-08T10:00Z"), entry("b", "2026-12-07T10:00Z")];
  assert.equal(orderByPinned(list, new Map()), list); // 零开销路径：同一引用
  assert.deepEqual(orderByPinned(list, new Map([["ghost", 1]])).map((e) => e.id), ["a", "b"]);
});

test("orderByPinned：pinned id 与 IndexEntry.id（header.id）对齐——解析真实文件形态", () => {
  // 回归锚点：pi-web 状态的 key 是会话 header.id（uuid），不是文件名；parseSessionFile 必须取 header.id
  const dir = tmpDir();
  try {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "session", id: "uuid-123", cwd: "/tmp/p", timestamp: "2026-12-08T00:00:00Z" })}\n${JSON.stringify({ type: "message", id: "m1", parentId: "uuid-123", message: { role: "user", content: "hi" } })}\n`);
    const e = parseSessionFile(file)!;
    assert.equal(e.id, "uuid-123");
    assert.equal(orderByPinned([e], new Map([["uuid-123", 5]]))[0].id, "uuid-123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
