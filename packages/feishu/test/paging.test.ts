import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { countPages, decodeCursor, encodeCursor, getPage, truncateByBytes } from "../src/core/paging";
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
