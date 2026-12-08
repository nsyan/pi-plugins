import assert from "node:assert/strict";
import { test } from "node:test";
import { CardQueue } from "../src/core/card-queue";

const card = (id: string, text = id) => ({ messageId: id, text });

test("入队返回展示序号：运行中的算第 1 条", () => {
  const q = new CardQueue();
  assert.equal(q.enqueue("c1", card("om_1")), 2);
  assert.equal(q.enqueue("c1", card("om_2")), 3);
  assert.equal(q.list("c1").length, 2);
  assert.equal(q.size, 2);
});

test("promote 取队首；取空后会话键被清掉", () => {
  const q = new CardQueue();
  q.enqueue("c1", card("om_1"));
  q.enqueue("c1", card("om_2"));
  assert.equal(q.promote("c1")?.messageId, "om_1");
  assert.deepEqual(q.list("c1").map((c) => c.messageId), ["om_2"]);
  assert.equal(q.promote("c1")?.messageId, "om_2");
  assert.equal(q.promote("c1"), undefined);
  assert.equal(q.size, 0, "空队列不占 size");
});

test("clear 返回被清掉的卡（用于把卡改成「已取消」）", () => {
  const q = new CardQueue();
  q.enqueue("c1", card("om_1"));
  q.enqueue("c1", card("om_2"));
  q.enqueue("c2", card("om_9"));
  assert.deepEqual(q.clear("c1").map((c) => c.messageId), ["om_1", "om_2"]);
  assert.deepEqual(q.list("c1"), []);
  assert.equal(q.list("c2").length, 1, "其它会话不受影响");
});

test("keep：队列被外部裁短时保留前 n 张", () => {
  const q = new CardQueue();
  q.enqueue("c1", card("om_1"));
  q.enqueue("c1", card("om_2"));
  q.enqueue("c1", card("om_3"));
  assert.deepEqual(q.keep("c1", 1).map((c) => c.messageId), ["om_2", "om_3"]);
  assert.deepEqual(q.list("c1").map((c) => c.messageId), ["om_1"]);
  assert.deepEqual(q.keep("c1", 5), [], "n 大于长度时不丢东西");
});

test("promoteByText：按 user 消息文本匹配排队卡（含命令展开的前后缀）", () => {
  const q = new CardQueue();
  q.enqueue("c1", card("om_1", "再看一下 guard.ts"));
  q.enqueue("c1", card("om_2", "继续"));
  assert.deepEqual(q.promoteByText("c1", "（展开后）再看一下 guard.ts"), { next: card("om_1", "再看一下 guard.ts"), skipped: [] });
  assert.deepEqual(q.promoteByText("c1", "继续"), { next: card("om_2", "继续"), skipped: [] });
  assert.equal(q.list("c1").length, 0);
});

test("promoteByText：不匹配时不动队列（首条消息 / 终端侧消息）", () => {
  const q = new CardQueue();
  q.enqueue("c1", card("om_1", "排队中的那条"));
  assert.deepEqual(q.promoteByText("c1", "另一条完全不同的消息"), { skipped: [] });
  assert.equal(q.list("c1").length, 1, "队列保持不变");
  assert.deepEqual(q.promoteByText("c1", "   "), { skipped: [] }, "空文本直接忽略");
});

test("promoteByText：中间命中时，前面的卡作为 skipped 返回", () => {
  const q = new CardQueue();
  q.enqueue("c1", card("om_1", "A"));
  q.enqueue("c1", card("om_2", "B"));
  const r = q.promoteByText("c1", "B");
  assert.equal(r.next?.messageId, "om_2");
  assert.deepEqual(r.skipped.map((c) => c.messageId), ["om_1"]);
  assert.equal(q.list("c1").length, 0);
});
