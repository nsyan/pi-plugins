import assert from "node:assert/strict";
import { test } from "node:test";
import { LRUPool } from "../src/core/pool";

test("LRU：超 max 驱逐最旧（按 touch 时间，不是插入序）", async () => {
  let now = 1000;
  const disposed: string[] = [];
  const pool = new LRUPool<string>({
    max: 2,
    now: () => now,
    dispose: async (key) => {
      disposed.push(key);
    },
  });
  await pool.set("a", "A");
  now += 10;
  await pool.set("b", "B");
  now += 10;
  pool.get("a"); // touch a → a 比 b 新
  now += 10;
  const { evicted } = await pool.set("c", "C");
  assert.equal(evicted?.key, "b", "b 是最久未使用，应被驱逐");
  assert.deepEqual(disposed, ["b"]);
  assert.equal(pool.has("a"), true);
  assert.equal(pool.has("c"), true);
  assert.equal(pool.stats.evictions, 1);
});

test("set 已存在的 key：替换值并 touch，不触发驱逐", async () => {
  const pool = new LRUPool<string>({ max: 2, now: () => 0, dispose: () => {} });
  await pool.set("a", "A1");
  await pool.set("b", "B");
  await pool.set("a", "A2");
  assert.equal(pool.get("a"), "A2");
  assert.equal(pool.stats.size, 2);
  assert.equal(pool.stats.evictions, 0);
});

test("delete 触发 dispose(remove)；重复 delete 返回 false", async () => {
  const reasons: string[] = [];
  const pool = new LRUPool<string>({
    max: 2,
    dispose: (_k, _v, reason) => {
      reasons.push(reason);
    },
  });
  await pool.set("a", "A");
  assert.equal(await pool.delete("a"), true);
  assert.deepEqual(reasons, ["remove"]);
  assert.equal(await pool.delete("a"), false);
  assert.equal(pool.has("a"), false);
});

test("oldest 返回最久未使用项，get 会 touch", async () => {
  let now = 0;
  const pool = new LRUPool<string>({ max: 2, now: () => now, dispose: () => {} });
  await pool.set("a", "A");
  now = 5;
  await pool.set("b", "B");
  assert.deepEqual(pool.oldest(), { key: "a", lastUsedAt: 0 });
  pool.get("a"); // touch → 现在 b 最旧
  assert.deepEqual(pool.oldest(), { key: "b", lastUsedAt: 5 });
});

test("max 至少为 1，超出即驱逐", async () => {
  let now = 0;
  const pool = new LRUPool<string>({ max: 0, now: () => now, dispose: () => {} });
  assert.equal(pool.stats.max, 1);
  await pool.set("a", "A");
  now = 5;
  await pool.set("b", "B"); // a 被驱逐
  assert.equal(pool.has("a"), false);
  assert.equal(pool.has("b"), true);
  assert.equal(pool.stats.evictions, 1);
});
