import assert from "node:assert/strict";
import { test } from "node:test";
import { DialogManager } from "../src/core/dialogs";

function setup(timeoutMs = 50) {
  const requests: any[] = [];
  const settled: any[] = [];
  const dm = new DialogManager({
    timeoutMs,
    onRequest: (r) => requests.push(r),
    onSettled: (r, v, reason) => settled.push({ id: r.dialogId, value: v, reason }),
  });
  return { dm, requests, settled };
}

test("confirm：owner 点击 true/false 正常 resolve", async () => {
  const { dm } = setup();
  const { dialogId, promise } = dm.open({ kind: "confirm", title: "SQL 确认", markdown: "UPDATE ...", ownerOpenId: "ou_o" });
  const r = dm.resolve(dialogId, { operatorOpenId: "ou_o", value: true });
  assert.deepEqual(r, { ok: true });
  assert.equal(await promise, true);
  // 已终态：再点幂等拒绝
  const r2 = dm.resolve(dialogId, { operatorOpenId: "ou_o", value: false });
  assert.equal(r2.ok, false);
  assert.match(r2.reason ?? "", /已终态/);
});

test("confirm 超时按拒绝 resolve（false）", async () => {
  const { dm, settled } = setup(20);
  const { dialogId, promise } = dm.open({ kind: "confirm", title: "t", markdown: "m", ownerOpenId: "ou_o" });
  assert.equal(await promise, false);
  assert.equal(settled[0].reason, "timeout");
  assert.equal(dm.resolve(dialogId, { operatorOpenId: "ou_o", value: true }).ok, false);
});

test("select：下标合法校验 + 越界拒绝", async () => {
  const { dm } = setup();
  const { dialogId, promise } = dm.open({ kind: "select", title: "选会话", options: ["a", "b", "c"], ownerOpenId: "ou_o" });
  assert.equal(dm.resolve(dialogId, { operatorOpenId: "ou_o", value: 5 }).ok, false);
  assert.equal(dm.resolve(dialogId, { operatorOpenId: "ou_o", value: 1 }).ok, true);
  assert.equal(await promise, 1);
});

test("非 owner 点击被拒，对话框保持挂起可继续作答", async () => {
  const { dm } = setup();
  const { dialogId, promise } = dm.open({ kind: "confirm", title: "t", markdown: "m", ownerOpenId: "ou_o" });
  const r = dm.resolve(dialogId, { operatorOpenId: "ou_hacker", value: true });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /仅 owner/);
  assert.equal(dm.active(dialogId)?.dialogId, dialogId, "仍挂起");
  dm.resolve(dialogId, { operatorOpenId: "ou_o", value: true });
  assert.equal(await promise, true);
});

test("select 超时 resolve undefined", async () => {
  const { dm } = setup(20);
  const { promise } = dm.open({ kind: "select", title: "t", options: ["a"], ownerOpenId: "ou_o" });
  assert.equal(await promise, undefined);
});

test("input：pendingInput 命中 + 文本作答 + 超时 undefined", async () => {
  const { dm } = setup(30);
  const { dialogId, promise } = dm.open({ kind: "input", title: "输入路径", ownerOpenId: "ou_o" });
  assert.equal(dm.pendingInput("ou_o")?.dialogId, dialogId);
  assert.equal(dm.pendingInput("ou_other"), undefined);
  assert.equal(dm.resolve(dialogId, { operatorOpenId: "ou_o", value: "~/proj" }).ok, true);
  assert.equal(await promise, "~/proj");
  assert.equal(dm.pendingInput("ou_o"), undefined);

  const { promise: p2 } = dm.open({ kind: "input", title: "再来", ownerOpenId: "ou_o" });
  assert.equal(await p2, undefined);
});

test("cancel：confirm 取消按 false 结算", async () => {
  const { dm } = setup();
  const { dialogId, promise } = dm.open({ kind: "confirm", title: "t", markdown: "m", ownerOpenId: "ou_o" });
  assert.equal(dm.cancel(dialogId), true);
  assert.equal(await promise, false);
  assert.equal(dm.cancel(dialogId), false);
});

test("input 拒绝非文本值", async () => {
  const { dm } = setup();
  const { dialogId } = dm.open({ kind: "input", title: "t", ownerOpenId: "ou_o" });
  assert.equal(dm.resolve(dialogId, { operatorOpenId: "ou_o", value: true }).ok, false);
});
