import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReplayDoc, countMarkdownTables, findImageTokens, flattenTables, formatStamp, renderItemMarkdown, truncate } from "../src/core/replay";
import { getPage } from "../src/core/paging";

// ---------- fixture：手工合成三形状（分叉 / 压缩 / context_edit） ----------

function user(id: string, parentId: string | null, text: string) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "user", content: [{ type: "text", text }] } };
}
function assistant(id: string, parentId: string, parts: any[]) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "assistant", content: parts } };
}
function toolResult(id: string, parentId: string, text: string) {
  return { type: "message", id, parentId, timestamp: "t", message: { role: "toolResult", content: [{ type: "text", text }] } };
}
const IMG_B64 = "iVBORw0KGgoAAAANSUhEUg==";

test("基本对话：提问 / 回答 —— 过程调用与统计行一律不出现", () => {
  const branch = [
    user("u1", null, "读一下 policy.ts"),
    assistant("a1", "u1", [
      { type: "text", text: "先看代码。" },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "policy.ts" } },
    ]),
    toolResult("t1", "a1", "export const x = 1;"),
  ];
  const doc = buildReplayDoc({ branchEntries: branch });
  // 只剩提问 + 回答两条：统计行（「N 条消息 · N 次工具调用 · 耗时 X」）已整体移除（用户定案）
  assert.deepEqual(doc.map((i) => i.kind), ["user", "assistant"]);
  assert.equal(doc[0].text, "读一下 policy.ts");
  assert.equal(doc[1].text, "先看代码。");
  const all = doc.map((i) => renderItemMarkdown(i)).join("\n");
  // 注：提问里本来就可能有「policy.ts」这类词，只查工具结果正文不泄漏
  assert.doesNotMatch(all, /export const x/, "工具结果不进回放");
  assert.doesNotMatch(all, /arguments|toolCall/, "工具参数不进回放");
  assert.doesNotMatch(all, /条消息|次工具调用|耗时/, "统计行不进回放");
});

test("带工具调用的多轮会话：不产生任何统计行，工具参数/结果不泄漏", () => {
  const calls = ["bash", "bash", "read", "edit"].map((name, i) => ({ type: "toolCall", id: `c${i}`, name, arguments: { cmd: `secret-${i}` } }));
  const t0 = Date.parse("2026-12-10T01:00:00.000Z");
  const items = buildReplayDoc({
    branchEntries: [
      { ...user("u1", null, "q"), timestamp: new Date(t0).toISOString() },
      { ...assistant("a1", "u1", calls), timestamp: new Date(t0 + 30_000).toISOString() },
      { ...toolResult("t1", "a1", "x".repeat(2000)), timestamp: new Date(t0 + 40_000).toISOString() },
      user("u2", "t1", "继续"),
      assistant("a2", "u2", [{ type: "text", text: "完成" }]),
    ],
  });
  // 首轮 assistant 只有工具调用没有正文 → 不产生任何 item（统计行已移除，无内容的轮次就是空的）
  assert.deepEqual(items.map((i) => i.kind), ["user", "user", "assistant"]);
  const all = items.map((i) => renderItemMarkdown(i)).join("\n");
  assert.doesNotMatch(all, /secret-|bash|read|命令行|读文件/, "不带逐工具明细");
  assert.doesNotMatch(all, /条消息|次工具调用|耗时/, "不带每轮统计行");
  assert.doesNotMatch(all, /x{10,}/, "工具结果不进回放");
});

test("只渲染两种信息：思考过程与装饰条目一律不出现", () => {
  const branch = [
    { type: "model_change", id: "m1", parentId: null, provider: "magpie", modelId: "trae-cn/deepseek-v4.1-flash-max" },
    { type: "thinking_level_change", id: "th1", parentId: "m1", thinkingLevel: "high" },
    user("u1", "th1", "hi"),
    assistant("a1", "u1", [{ type: "thinking", thinking: "我需要先看调用方" }, { type: "text", text: "结论如下" }]),
    { type: "label", id: "l1", parentId: "a1", label: "feishu-fork" },
    { type: "compaction", id: "cp1", parentId: "l1" },
    { type: "session_info", id: "si1", parentId: "cp1", name: "会话名" },
  ];
  const doc = buildReplayDoc({ branchEntries: branch });
  // 只剩 user + assistant 两条；思考强度 / 模型横幅 / 标签 / 压缩全部不渲染
  assert.deepEqual(doc.map((i) => i.kind), ["user", "assistant"]);
  const all = doc.map((i) => renderItemMarkdown(i)).join("\n");
  for (const noise of ["思考强度", "thinkingLevel", "high", "模型 →", "feishu-fork", "上下文已压缩", "我需要先看调用方"]) {
    assert.equal(all.includes(noise), false, `回放不该出现「${noise}」`);
  }
});

test("用户消息里的图片：每张一个 image 项，正文为空也不丢", () => {
  const doc = buildReplayDoc({
    branchEntries: [
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "image", data: IMG_B64, mimeType: "image/png" }] } },
      { type: "message", id: "u2", parentId: "u1", message: { role: "user", content: [{ type: "text", text: "看这张图" }, { type: "image", data: IMG_B64, mimeType: "image/png" }] } },
    ],
  });
  assert.deepEqual(doc.map((i) => i.kind), ["image", "user", "image"]);
  assert.ok(doc[0].image?.hash);
  assert.equal(doc[0].image?.mimeType, "image/png");
  const md = renderItemMarkdown(doc[0]);
  // 占位符是纯 token（不能自带 ![]()）：否则替换时会嵌成 ![图片](![图片](img_v3_…))
  // → 飞书 200570「card contains invalid image keys」，整卡发不出去
  assert.equal(md, `__pi_img_${doc[0].image!.hash}__`);
  assert.deepEqual(findImageTokens(md).length, 1);
  // 模拟 runtime 的替换：结果必须是单个合法的 markdown 图片
  const replaced = md.split(md).join(`![图片](img_v2_real)`);
  assert.equal(replaced, "![图片](img_v2_real)");
});

test("context_edit 隐藏项：hiddenIds 里的条目不渲染", () => {
  const all = [user("u1", null, "被替换的问题"), assistant("a1", "u1", [{ type: "text", text: "旧回答" }])];
  const doc = buildReplayDoc({ branchEntries: all, allEntries: all, hiddenIds: new Set(["u1"]) });
  assert.equal(doc.some((i) => i.text.includes("被替换的问题")), false);
});

test("空内容消息不产生空块", () => {
  const doc = buildReplayDoc({ branchEntries: [user("u1", null, ""), user("u2", "u1", "")] });
  assert.deepEqual(doc, []);
});

test("truncate 保留前缀并标记", () => {
  assert.equal(truncate("abc", 10), "abc");
  assert.match(truncate("a".repeat(20), 5), /^aaaaa\n…（截断）$/);
});

// ---------- 表格配额（回归：超 5 个表格 → 飞书 11310 整卡被拒 → 点「回放」没反应） ----------

const TABLE = ["| a | b |", "| --- | --- |", "| 1 | 2 |", "| 3 | 4 |"].join("\n");

test("countMarkdownTables / flattenTables：表格计数与降级", () => {
  assert.equal(countMarkdownTables(TABLE), 1);
  assert.equal(countMarkdownTables(`${TABLE}\n\n${TABLE}`), 2);
  assert.equal(countMarkdownTables("普通文本\n| 不是表格"), 0);
  const flat = flattenTables(`${TABLE}\n\n${TABLE}`);
  assert.equal(countMarkdownTables(flat), 0, "降级后不该再剩表格");
  assert.match(flat, /a · b/);
  // keep=1 时保留第一张
  assert.equal(countMarkdownTables(flattenTables(`${TABLE}\n\n${TABLE}`, 1)), 1);
});

test("分页守表格配额：一页最多 4 张表，超出降级为文本", () => {
  // 表格只会在回答正文里（工具结果已不渲染）
  const many = Array.from({ length: 8 }, (_, i) => assistant(`a${i}`, "u1", [{ type: "text", text: `结果 ${i}\n\n${TABLE}` }]));
  const items = buildReplayDoc({ branchEntries: [user("u1", null, "q"), ...many] });
  const po = { budgetBytes: 28 * 1024 };
  let cur: string | undefined;
  let pages = 0;
  let sawFlat = false;
  do {
    const page = getPage(items, cur, po);
    const n = countMarkdownTables(page.text);
    assert.ok(n <= 4, `第 ${pages + 1} 页有 ${n} 个表格，超过飞书上限（会被 11310 拒）`);
    if (/a · b/.test(page.text)) sawFlat = true;
    cur = page.nextCursor;
    pages++;
  } while (cur && pages < 20);
  assert.ok(sawFlat, "超配额的表格必须降级成纯文本行，而不是让整卡发不出去");
});

test("模型报错的那一轮：历史里要看得见错误，而不是显示成「什么都没发生」", () => {
  const doc = buildReplayDoc({
    branchEntries: [
      user("u1", null, "测试"),
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-10T06:55:27.082Z", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429: Trae CN: Your requests have exceeded the quota" } },
    ],
  });
  const a = doc.find((i) => i.kind === "assistant")!;
  assert.match(a.text, /模型没有返回内容.*429/);
});

// ---------- 时间戳（用户定案：`👤 我` / `🤖 Pi` 后面跟 `10月1日 18:09`） ----------

test("时间戳：标签后面跟「M月D日 HH:MM」，本地时区，两位补零", () => {
  assert.equal(formatStamp(new Date(2026, 9, 1, 18, 9).getTime()), "10月1日 18:09");
  assert.equal(formatStamp(new Date(2026, 0, 12, 9, 5).getTime()), "1月12日 09:05");
  const docs = buildReplayDoc({
    branchEntries: [
      { ...user("u1", null, "问"), timestamp: new Date(2026, 9, 1, 18, 9).toISOString() },
      { ...assistant("a1", "u1", [{ type: "text", text: "答" }]), timestamp: new Date(2026, 9, 1, 18, 10).toISOString() },
    ],
  });
  assert.equal(renderItemMarkdown(docs[0]), "**👤 我**\u00a0\u00a0<font color='grey'>10月1日 18:09</font>\n问");
  assert.equal(renderItemMarkdown(docs[1]), "**🤖 Pi**\u00a0\u00a0<font color='grey'>10月1日 18:10</font>\n答");
});

test("时间戳：条目缺时间 / 时间非法时不渲染（不出现 Invalid Date）", () => {
  const doc = buildReplayDoc({ branchEntries: [user("u1", null, "问")] });
  assert.equal(renderItemMarkdown(doc[0]), "**👤 我**\n问");
  const bad = buildReplayDoc({ branchEntries: [{ ...user("u2", null, "问"), timestamp: "not-a-time" }] });
  assert.equal(renderItemMarkdown(bad[0]), "**👤 我**\n问");
});
