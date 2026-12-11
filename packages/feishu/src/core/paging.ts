/**
 * 回放分页：按字节预算把回放项打包成卡片页。
 * 游标分页（cursor = 条目下标），「第 n 页」只是给用户的位置提示（设计 §7.2.5）。
 *
 * 除了字节预算，还必须守**表格配额**：飞书单卡最多 5 个 table（富文本组件内 4 个），
 * 超了整卡被拒 230099/11310「card table number over limit」。
 * 历史事故：工具结果里的表格凑满一页 6 个以上 → 点「回放」完全没反应。
 */
import { Buffer } from "node:buffer";
import { countMarkdownTables, flattenTables, renderItemMarkdown, truncate, type ReplayItem } from "./replay.js";
import { REPLAY_PAGE_MAX_TABLES } from "./constants.js";

export interface PageOpts {
  budgetBytes: number;
  /** 单页表格上限（飞书硬限 5，留 1 个余量） */
  maxTables?: number;
  /** 单页条数上限（约一屏，缺省不限）：长会话按字节切一页能滚好几屏，配合顶部翻页太累 */
  maxItems?: number;
}

export interface PageResult {
  text: string;
  /** 逐条渲染的 markdown（与本页条目一一对应；text 就是它们用 \n\n 连接的结果）。
   *  气泡布局按条目上色用，平铺布局直接用 text。 */
  pieces: string[];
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
  const maxTables = opts.maxTables ?? REPLAY_PAGE_MAX_TABLES;
  const chunks: string[] = [];
  let used = 0;
  let tables = 0;
  let i = start;
  while (i < items.length) {
    if (opts.maxItems != null && chunks.length >= opts.maxItems) break;
    let piece = renderItemMarkdown(items[i]);
    let pieceTables = countMarkdownTables(piece);
    // 表格配额：超过上限就把超出的表格降级成纯文本行（保留剩余配额内的表格排版）
    if (tables + pieceTables > maxTables) {
      piece = flattenTables(piece, Math.max(0, maxTables - tables));
      pieceTables = countMarkdownTables(piece);
    }
    const size = Buffer.byteLength(piece, "utf8");
    if (used > 0 && used + size + 2 > opts.budgetBytes) break;
    if (used === 0 && size > opts.budgetBytes) {
      piece = truncateByBytes(piece, opts.budgetBytes);
    }
    chunks.push(piece);
    used += Buffer.byteLength(piece, "utf8") + 2; // +\n\n 连接符
    tables += pieceTables;
    i++;
  }
  const hasNext = i < items.length;
  return {
    text: chunks.join("\n\n"),
    pieces: chunks,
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
