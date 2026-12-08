import assert from "node:assert/strict";
import { test } from "node:test";
import { PendingSendStore } from "../src/core/pending-send";

test("暂存后可取出，取出即删除（防重复重发）", () => {
  const store = new PendingSendStore({ ttlMs: 60_000, now: () => 0 });
  store.set("oc_1", "继续跑一遍回归");
  assert.equal(store.peek("oc_1")?.text, "继续跑一遍回归");
  assert.deepEqual(store.take("oc_1"), { text: "继续跑一遍回归", expired: false });
  assert.equal(store.take("oc_1"), undefined, "第二次点重发应拿不到");
});

test("过期返回 expired=true（提示重新发送）", () => {
  let now = 0;
  const store = new PendingSendStore({ ttlMs: 1000, now: () => now });
  store.set("oc_1", "x");
  now = 5000;
  assert.deepEqual(store.take("oc_1"), { text: "x", expired: true });
});

test("sweep 只清过期项，返回清掉的条数", () => {
  let now = 0;
  const store = new PendingSendStore({ ttlMs: 1000, now: () => now });
  store.set("a", "1");
  now = 600;
  store.set("b", "2");
  now = 1200;
  assert.equal(store.sweep(), 1, "a 过期，b 还在窗口内");
  assert.equal(store.peek("a"), undefined);
  assert.equal(store.peek("b")?.text, "2");
  assert.equal(store.size, 1);
});

test("不同会话互不干扰", () => {
  const store = new PendingSendStore({ ttlMs: 60_000, now: () => 0 });
  store.set("oc_1", "a");
  store.set("oc_2", "b");
  assert.equal(store.take("oc_1")?.text, "a");
  assert.equal(store.peek("oc_2")?.text, "b");
});
