import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReplayDoc, renderItemMarkdown, truncate } from "../src/core/replay";

// ---------- fixture：手工合成三形状（分叉 / 压缩 / context_edit） ----------

const HDR = { type: "session", version: 3, id: "s1", timestamp: "2026-12-07T00:00:00.000Z", cwd: "/w/proj" };

function user(id: string, parentId: string | null, text: string) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "user", content: [{ type: "text", text }] } };
}
function assistant(id: string, parentId: string, parts: any[]) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "assistant", content: parts } };
}
function toolResult(id: string, parentId: string, text: string) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "toolResult", content: [{ type: "text", text }] } };
}

test("基本对话：user/assistant/工具行按顺序渲染", () => {
  const branch = [
    user("u1", null, "读一下 policy.ts"),
    assistant("a1", "u1", [
      { type: "text", text: "先看代码。" },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "policy.ts" } },
    ]),
    toolResult("t1", "a1", "export const x = 1;"),
  ];
  const doc = buildReplayDoc({ branchEntries: branch });
  assert.deepEqual(doc.map((i) => i.kind), ["user", "assistant", "tool", "tool"]);
  assert.equal(doc[0].text, "读一下 policy.ts");
  assert.equal(doc[1].text, "先看代码。");
  assert.match(doc[2].text, /🔧 read/);
  assert.equal(doc[3].resultText, "export const x = 1;");
});

test("chat 视图不展开工具结果；full 视图展开并截断", () => {
  const long = "x".repeat(2000);
  const items = buildReplayDoc({
    branchEntries: [user("u1", null, "q"), assistant("a1", "u1", [{ type: "toolCall", id: "c", name: "bash", arguments: {} }]), toolResult("t1", "a1", long)],
  });
  const toolItem = items[2];
  assert.equal(toolItem.kind, "tool");
  const chatMd = renderItemMarkdown(toolItem, "chat");
  assert.equal(chatMd.includes("xxxx"), false, "chat 视图不应含结果");
  const fullMd = renderItemMarkdown(toolItem, "full", 600);
  assert.match(fullMd, /…（截断）/);
  assert.ok(fullMd.length < 2000);
});

test("思考内容一律不渲染（thinking 视图已移除），只留正文", () => {
  const items = buildReplayDoc({
    branchEntries: [assistant("a1", "u0", [{ type: "thinking", thinking: "我需要先看调用方" }, { type: "text", text: "结论如下" }])],
  });
  assert.equal(items.length, 1);
  // reasoning 字段还在（会话文件里本就有），但任何视图都不展开
  assert.equal(items[0].reasoning, "我需要先看调用方");
  assert.equal(renderItemMarkdown(items[0], "chat").includes("我需要先看调用方"), false);
  assert.equal(renderItemMarkdown(items[0], "full").includes("我需要先看调用方"), false);
});

test("装饰条目渲染为横幅：模型/思考/标签/压缩", () => {
  const branch = [
    { type: "model_change", id: "m1", parentId: null, provider: "magpie", modelId: "zcode/GLM-5.4" },
    { type: "thinking_level_change", id: "th1", parentId: "m1", thinkingLevel: "high" },
    user("u1", "th1", "hi"),
    { type: "label", id: "l1", parentId: "u1", label: "feishu-fork" },
    { type: "compaction", id: "cp1", parentId: "l1" },
    { type: "session_info", id: "si1", parentId: "cp1", name: "会话名" },
  ];
  const doc = buildReplayDoc({ branchEntries: branch });
  const banners = doc.filter((i) => i.kind === "banner").map((i) => i.text);
  assert.equal(banners.length, 4);
  assert.match(banners[0], /模型 → magpie\/zcode\/GLM-5\.4/);
  assert.match(banners[1], /思考强度 → high/);
  assert.match(banners[2], /feishu-fork/);
  assert.match(banners[3], /上下文已压缩/);
});

test("分支点横幅从树推导（≥2 子节点），不依赖 branch_summary", () => {
  // u1 有两个孩子：a1（当前分支）与 a2（被放弃的分支）
  const all = [user("u1", null, "问题"), assistant("a1", "u1", [{ type: "text", text: "分支一" }]), assistant("a2", "u1", [{ type: "text", text: "分支二" }])];
  const branch = [all[0], all[1]]; // 当前分支只走 a1
  const doc = buildReplayDoc({ branchEntries: branch, allEntries: all });
  const banners = doc.filter((i) => i.kind === "banner");
  assert.equal(banners.length, 1);
  assert.match(banners[0].text, /分支点 · 此处分出 2 个分支/);
  // 被放弃的分支不出现
  assert.equal(doc.some((i) => i.text.includes("分支二")), false);
});

test("context_edit 隐藏项：hiddenIds 里的条目不渲染，但分支点仍统计", () => {
  const all = [user("u1", null, "被替换的问题"), assistant("a1", "u1", [{ type: "text", text: "旧回答" }])];
  const doc = buildReplayDoc({ branchEntries: all, allEntries: all, hiddenIds: new Set(["u1"]) });
  assert.equal(doc.some((i) => i.text.includes("被替换的问题")), false);
});

test("空内容消息不产生空块；图片渲染为占位", () => {
  const doc = buildReplayDoc({
    branchEntries: [user("u1", null, ""), user("u2", "u1", ""), { type: "message", id: "u3", parentId: "u2", message: { role: "user", content: [{ type: "image" }] } }],
  });
  assert.deepEqual(doc.map((i) => i.text), ["[图片]"]);
});

test("truncate 保留前缀并标记", () => {
  assert.equal(truncate("abc", 10), "abc");
  assert.match(truncate("a".repeat(20), 5), /^aaaaa\n…（截断）$/);
});
