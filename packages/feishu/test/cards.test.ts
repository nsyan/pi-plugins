import assert from "node:assert/strict";
import { test } from "node:test";
import { Buffer } from "node:buffer";
import { buildCard, buildDialogCard, buildFinalCard, buildStreamCard } from "../src/cards/build";

function countComponents(card: any): number {
  let n = 0;
  const walk = (o: any) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (o && typeof o === "object") {
      if (typeof o.tag === "string") n++;
      Object.values(o).forEach(walk);
    }
  };
  walk(card);
  return n;
}

test("普通卡片：schema 2.0 + 按钮 value 带 a 字段 + 转义", () => {
  const card: any = buildCard({
    title: "需要确认",
    tone: "orange",
    markdown: "UPDATE x <y> & z",
    buttons: [{ text: "确认", action: "dialog_ok", args: { id: "d1" }, type: "primary" }],
    note: "仅 owner",
  });
  assert.equal(card.schema, "2.0");
  assert.equal(card.header.template, "orange");
  const btn = card.body.elements[1].actions[0];
  assert.deepEqual(btn.value, { a: "dialog_ok", id: "d1" });
  assert.equal(btn.type, "primary");
  assert.ok(Buffer.byteLength(JSON.stringify(card), "utf8") < 30 * 1024);
});

test("流式卡初始态：streaming_mode=true、markdown_1、停止按钮", () => {
  const card: any = buildStreamCard({ title: "Pi", initialText: "", stopAction: "stop" });
  assert.equal(card.config.streaming_mode, true);
  assert.equal(card.body.elements[0].id, "markdown_1");
  assert.equal(card.body.elements[1].actions[0].value.a, "stop");
});

test("最终卡：streaming_mode=false + 三按钮；截断时多一个查看完整回复", () => {
  const card: any = buildFinalCard({ title: "Pi", markdown: "答案", toolLines: ["🔧 read a.ts"], sessionId: "s1" });
  assert.equal(card.config.streaming_mode, false);
  const actions = card.body.elements.at(-1).actions.map((b: any) => b.value.a);
  assert.deepEqual(actions, ["text", "browse", "fork_last"]);
  const trunc: any = buildFinalCard({ title: "Pi", markdown: "x", sessionId: "s1", truncated: true });
  assert.equal(trunc.body.elements.at(-2).actions[0].value.a, "browse");
});

test("confirm 对话框卡：确认/取消；input 卡：取消 + 作答说明", () => {
  const c: any = buildDialogCard({ dialogId: "d", kind: "confirm", title: "SQL", markdown: "UPDATE" });
  assert.deepEqual(c.body.elements[1].actions.map((b: any) => b.value.a), ["dialog_ok", "dialog_cancel"]);
  const i: any = buildDialogCard({ dialogId: "d", kind: "input", title: "路径" });
  assert.equal(i.body.elements[1].actions[0].value.a, "dialog_cancel");
  assert.match(i.body.elements[0].content, /直接回复/);
});

test("select 对话框卡：≤20 一页无翻页；>20 分页且下标为全局；≤200 组件", () => {
  const small: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: ["a", "b"] });
  assert.equal(small.body.elements[1].actions.length, 3, "2 选项 + 取消");
  const opts = Array.from({ length: 45 }, (_, i) => `项${i}`);
  const p0: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: opts, page: 0 });
  const a0 = p0.body.elements[1].actions;
  assert.equal(a0[0].value.a, "dialog_select");
  assert.equal(a0[0].value.idx, 0);
  assert.equal(a0.at(-2).value.a, "dialog_page");
  assert.equal(a0.at(-2).value.page, 1);
  assert.equal(a0.at(-1).value.a, "dialog_cancel");
  const p2: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: opts, page: 2 });
  const a2 = p2.body.elements[1].actions;
  assert.equal(a2[0].value.a, "dialog_page", "非首页有上一页");
  assert.equal(a2[1].value.idx, 40, "第三页首项全局下标 40");
  assert.ok(countComponents(p0) <= 200, `组件数 ${countComponents(p0)} ≤ 200`);
});

test("按钮文案超长截断", () => {
  const card: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: ["x".repeat(60)] });
  assert.ok(card.body.elements[1].actions[0].text.content.length <= 30);
});
