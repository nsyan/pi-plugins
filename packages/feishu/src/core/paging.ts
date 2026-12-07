/**
 * 回放分页：按字节预算把回放项打包成卡片页。
 * 游标分页（cursor = 条目下标），「第 n 页」只是给用户的位置提示（设计 §7.2.5）。
 */
import { Buffer } from "node:buffer";
import { renderItemMarkdown, truncate, type ReplayItem, type ReplayView } from "./replay.js";

export interface PageOpts {
  budgetBytes: number;
  view: ReplayView;
  toolResultMaxChars?: number;
}

export interface PageResult {
  text: string;
  /** 1-based 位置提示 */
  pageNo: number;
  hasNext: boolean;
  /** 传回下一页调用；undefined = 最后一页 */
  nextCursor?: string;
}

export function encodeCursor(i: number): string {
  return `c1_${i}`;
}

export function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  if (!cursor.startsWith("c1_")) throw new Error(`非法游标：${cursor}`);
  const n = Number(cursor.slice(3));
  if (!Number.isInteger(n) || n < 0) throw new Error(`非法游标：${cursor}`);
  return n;
}

export function getPage(items: ReplayItem[], cursor: string | undefined, opts: PageOpts): PageResult {
  const start = decodeCursor(cursor);
  if (start > items.length) throw new Error(`游标越界：${start} / ${items.length}`);
  const chunks: string[] = [];
  let used = 0;
  let i = start;
  while (i < items.length) {
    let piece = renderItemMarkdown(items[i], opts.view, opts.toolResultMaxChars ?? 600);
    const size = Buffer.byteLength(piece, "utf8");
    if (used > 0 && used + size + 2 > opts.budgetBytes) break;
    if (used === 0 && size > opts.budgetBytes) {
      piece = truncateByBytes(piece, opts.budgetBytes);
    }
    chunks.push(piece);
    used += Buffer.byteLength(piece, "utf8") + 2; // +\n\n 连接符
    i++;
  }
  const hasNext = i < items.length;
  return {
    text: chunks.join("\n\n"),
    pageNo: Math.floor(start / 1) + 1,
    hasNext,
    nextCursor: hasNext ? encodeCursor(i) : undefined,
  };
}

/** 总页数（给卡片上的「n / total」提示用；一次性渲染全部项的代价 ~百毫秒级，§6） */
export function countPages(items: ReplayItem[], opts: PageOpts): number {
  let cursor: string | undefined;
  let n = 0;
  do {
    const p = getPage(items, cursor, opts);
    cursor = p.nextCursor;
    n++;
  } while (cursor);
  return n;
}

/** utf8 安全截断：不切断多字节字符 */
export function truncateByBytes(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  const suffix = "\n…（截断）";
  let cut = maxBytes - Buffer.byteLength(suffix, "utf8");
  if (cut <= 0) return truncate(s, 10);
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  return `${buf.slice(0, cut).toString("utf8")}${suffix}`;
}
