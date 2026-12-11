import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { countPages, decodeCursor, encodeCursor, estimateRows, getPage, splitOversizedItems, splitTextByBytes, truncateByBytes } from "../src/core/paging";
import { renderItemMarkdown } from "../src/core/replay";
import type { ReplayItem } from "../src/core/replay";

function items(n: number, textSize = 100): ReplayItem[] {
  return Array.from({ length: n }, (_, i) => ({ kind: "user" as const, id: `u${i}`, text: "x".repeat(textSize) }));
}

const OPTS = { budgetBytes: 1000 };

test("游标编解码往返", () => {
  for (const n of [0, 1, 42, 12345]) assert.equal(decodeCursor(encodeCursor(n)), n);
  assert.equal(decodeCursor(undefined), 0);
  assert.throws(() => decodeCursor("bad"), /非法游标/);
  assert.throws(() => decodeCursor("c1_-1"), /非法游标/);
});

test("按字节预算分页：每页不超预算，拼接后内容不丢", () => {
  const all = items(20);
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const p = getPage(all, cursor, OPTS);
    assert.ok(Buffer.byteLength(p.text, "utf8") <= OPTS.budgetBytes, `第 ${pages + 1} 页超预算`);
    seen.push(p.text);
    cursor = p.nextCursor;
    pages++;
  } while (cursor);
  assert.ok(pages > 1, "应分成多页");
  const joined = seen.join("\n\n");
  assert.equal((joined.match(/x{100}/g) ?? []).length, 20, "20 条内容都应出现且只出现一次");
});

test("单条超预算时截断而不是无限循环", () => {
  const all: ReplayItem[] = [{ kind: "user", id: "big", text: "y".repeat(5000) }];
  const p = getPage(all, undefined, { budgetBytes: 500 });
  assert.ok(Buffer.byteLength(p.text, "utf8") <= 500);
  assert.match(p.text, /截断/);
  assert.equal(p.hasNext, false);
});

test("maxItems：每页条数上限（约一屏），游标边界仍在条目上", () => {
  const all = items(25, 10);
  const opts = { budgetBytes: 100_000, maxItems: 10 };
  const p1 = getPage(all, undefined, opts);
  assert.equal(p1.pieces.length, 10, "第一页 10 条");
  assert.equal(p1.hasNext, true);
  const p2 = getPage(all, p1.nextCursor, opts);
  assert.equal(p2.pieces.length, 10);
  const p3 = getPage(all, p2.nextCursor, opts);
  assert.equal(p3.pieces.length, 5, "末页剩下 5 条");
  assert.equal(p3.hasNext, false);
  // 三页拼起来不丢内容
  const joined = [p1.text, p2.text, p3.text].join("\n\n");
  assert.equal((joined.match(/x{10}/g) ?? []).length, 250 / 10, "25 条 × 10 字符全在");
});

test("最后一页 hasNext=false，nextCursor=undefined", () => {
  const p = getPage(items(3, 10), undefined, { budgetBytes: 100_000 });
  assert.equal(p.hasNext, false);
  assert.equal(p.nextCursor, undefined);
});

test("空列表返回空页", () => {
  const p = getPage([], undefined, OPTS);
  assert.equal(p.text, "");
  assert.deepEqual(p.pieces, []);
  assert.equal(p.hasNext, false);
});

test("pieces 与本页条目一一对应（气泡布局按条目上色用）", () => {
  const all: ReplayItem[] = items(4, 10);
  const p = getPage(all, undefined, OPTS);
  assert.equal(p.pieces.length, 4);
  assert.equal(p.pieces.join("\n\n"), p.text, "text 就是 pieces 的连接结果");
  const p2 = getPage(all, encodeCursor(2), OPTS);
  assert.deepEqual(p2.pieces, all.slice(2).map((it) => renderItemMarkdown(it)));
});

test("游标越界抛错", () => {
  assert.throws(() => getPage(items(3), encodeCursor(9), OPTS), /越界/);
});

test("countPages 与实际翻页次数一致", () => {
  const all = items(20);
  const n = countPages(all, OPTS);
  let cursor: string | undefined;
  let real = 0;
  do {
    cursor = getPage(all, cursor, OPTS).nextCursor;
    real++;
  } while (cursor);
  assert.equal(n, real);
});

test("truncateByBytes 不切断多字节字符", () => {
  const s = "中文测试内容".repeat(50);
  const out = truncateByBytes(s, 100);
  assert.ok(Buffer.byteLength(out, "utf8") <= 100);
  assert.equal(out.includes("\uFFFD"), false, "不应出现替换字符");
  assert.match(out, /截断/);
});

test("中文内容按字节（而非字符）计预算", () => {
  const all: ReplayItem[] = Array.from({ length: 10 }, (_, i) => ({ kind: "user" as const, id: `u${i}`, text: "中".repeat(100) }));
  const p = getPage(all, undefined, { budgetBytes: 1000 });
  assert.ok(Buffer.byteLength(p.text, "utf8") <= 1000);
  // 每条「中」×100 = 300 字节 + 头部，预算 1000 应只放得下 2 条
  assert.ok((p.text.match(/中{100}/g) ?? []).length <= 3);
});

// ---------- 一页一屏：超长单条拆成多页（用户定案：进会话默认看到最新一屏，飞书不能折叠） ----------

test("单条超预算 → 拆成多段（带「续」），内容不丢、每页不超预算", () => {
  const long = Array.from({ length: 60 }, (_, i) => `第 ${i} 行：${"内容".repeat(10)}`).join("\n");
  const items: ReplayItem[] = [{ kind: "assistant", id: "a1", text: long, ts: 1 }];
  const budget = 1200;
  const split = splitOversizedItems(items, budget);
  assert.ok(split.length > 1, "应拆成多段");
  assert.equal(split[0].cont, undefined, "第一段不带「续」");
  assert.ok(split.slice(1).every((s) => s.cont === true), "后续段带「续」");
  assert.equal(new Set(split.map((s) => s.id)).size, split.length, "各段 id 唯一（cursor 才不撞）");
  const joined = split.map((s) => s.text).join("\n");
  assert.equal(joined.replace(/\n/g, ""), long.replace(/\n/g, ""), "拼回去正文一字不少");
  for (const s of split) assert.ok(Buffer.byteLength(renderItemMarkdown(s), "utf8") <= budget, "每段渲染后仍在一页预算内");
  // 分段后逐页翻：最后一段就是最新内容
  let cursor: string | undefined;
  let pages = 0;
  let last = "";
  do {
    const p = getPage(split, cursor, { budgetBytes: budget });
    last = p.text;
    cursor = p.nextCursor;
    pages++;
  } while (cursor);
  assert.equal(pages, split.length, "每段正好一页");
  assert.match(last, /第 5\d 行/, "最后一页是最新那几行");
});

test("splitTextByBytes：优先在行边界切，utf8 不切坏字符", () => {
  const s = "一".repeat(500);
  const parts = splitTextByBytes(s, 300);
  assert.ok(parts.every((p) => Buffer.byteLength(p, "utf8") <= 300));
  assert.equal(parts.join(""), s);
  assert.ok(parts.every((p) => !p.includes("\uFFFD")));
  const lines = ["段落A".repeat(20), "段落B".repeat(20), "段落C".repeat(20)].join("\n");
  const byLine = splitTextByBytes(lines, 400);
  assert.ok(byLine.length > 1, "多行内容应拆成多段");
  assert.equal(byLine.join("").replace(/\n/g, ""), lines.replace(/\n/g, ""));
});

test("图片条目不拆分（占位符换成 image_key 后才有意义）", () => {
  const img: ReplayItem = { kind: "image", id: "i1", text: "图片", image: { hash: "abcdef12", mimeType: "image/png", data: "x" } };
  assert.deepEqual(splitOversizedItems([img], 10), [img]);
});

// ---------- 行数预算（一页一屏；飞书客户端对超屏消息折叠成「展开」） ----------

test("estimateRows：中文按 2 列、英文按 1 列折算行数", () => {
  assert.equal(estimateRows("中".repeat(22)), 1, "22 个汉字 = 44 列 = 1 行");
  assert.equal(estimateRows("a".repeat(45)), 2, "45 个英文 = 2 行");
  assert.equal(estimateRows("第一行\n第二行"), 2);
  assert.equal(estimateRows("a\n\nb"), 3, "空行也算一行");
});

test("maxRows：分页守行数上限（中文长文不会被切成 60 行一页）", () => {
  // 每 22 个汉字正好一行；12 条 × 4 行 = 48 行 → 行数预算 20 应分多页
  const all: ReplayItem[] = Array.from({ length: 12 }, (_, i) => ({ kind: "assistant" as const, id: `a${i}`, text: "中".repeat(88) }));
  const opts = { budgetBytes: 100_000, maxRows: 20 };
  const p1 = getPage(all, undefined, opts);
  assert.ok(p1.pieces.length > 1, "行数预算应拦住整页");
  let cursor: string | undefined;
  let pages = 0;
  do {
    const p = getPage(all, cursor, opts);
    // 首条自己就压满一页时允许超出（拆分由 splitOversizedItems 负责）
    if (p.pieces.length > 1) assert.ok(estimateRows(p.text) <= 20 + 0, `第 ${pages + 1} 页 ${estimateRows(p.text)} 行超预算`);
    cursor = p.nextCursor;
    pages++;
  } while (cursor);
  assert.ok(pages >= 3, `48 行 / 20 行预算应 ≥3 页，实际 ${pages}`);
});

test("splitOversizedItems 带行数预算：长回答拆成「一屏一段」，每段仍带标签", () => {
  const text = Array.from({ length: 40 }, (_, i) => `第 ${i} 行内容`).join("\n");
  const items: ReplayItem[] = [{ kind: "assistant", id: "a1", text, ts: Date.UTC(2026, 9, 1, 10, 9) }];
  const split = splitOversizedItems(items, 100_000, 12);
  assert.ok(split.length >= 3, `应拆成多段，实际 ${split.length}`);
  for (const s of split) assert.ok(estimateRows(renderItemMarkdown(s)) <= 12, "每段渲染后不超过一屏行数");
  assert.equal(split.slice(1).every((s) => s.cont === true), true);
  assert.match(renderItemMarkdown(split[1]), /（续）/);
  // 拆分不丢字：把行号收集起来比对
  const joined = split.map((s) => s.text).join("\n");
  for (let i = 0; i < 40; i++) assert.ok(joined.includes(`第 ${i} 行内容`), `第 ${i} 行不该丢`);
});
