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
  /**
   * 单页行数上限（**真正的「一屏」尺度**，缺省不限）。
   * 字节数跟渲染高度不成比例：一样 3KB，中文 26 行、英文/代码 60 行。
   * 飞书客户端一旦超过一屏就把整条消息折起来（只露顶部 + 「展开」），
   * 所以分页要按「渲染行数」守，而不是按字节（历史事故：一页 6100 字被整卡折叠）。
   */
  maxRows?: number;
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
  let rowsUsed = 0;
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
    // 条与条之间是 \n\n：多占一个空行，行数预算也要算进去（否则一页比一屏高一行）
    const gapRows = chunks.length > 0 ? 1 : 0;
    const rows = opts.maxRows == null ? 0 : estimateRows(piece);
    const overBytes = used + size + 2 > opts.budgetBytes;
    const overRows = opts.maxRows != null && rowsUsed + gapRows + rows > opts.maxRows;
    if (used > 0 && (overBytes || overRows)) break;
    // 单条自己就超预算：上游没用 splitOversizedItems 时的兜底（截断而不是让整卡被折/被拒）
    if (used === 0 && overBytes) {
      piece = truncateByBytes(piece, opts.budgetBytes);
    }
    chunks.push(piece);
    used += Buffer.byteLength(piece, "utf8") + 2; // +\n\n 连接符
    rowsUsed += gapRows + rows;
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

/** 飞书卡片默认宽度、正文字号下一行约 44 列（一个汉字按 2 列算） */
export const CARD_ROW_COLS = 44;

/**
 * 单字符显示列宽：CJK / 全角 2 列，其余 1 列。
 * 分页要按「渲染行数」而不是字节数算，否则同样是 3KB，中文 26 行、英文代码 60 行。
 */
export function charCols(ch: string): number {
  const c = ch.codePointAt(0) ?? 0;
  if (
    (c >= 0x1100 && c <= 0x115f) || // 韩文字母
    (c >= 0x2e80 && c <= 0xa4cf) || // CJK 部首 / 假名 / 注音 / 汉字
    (c >= 0xac00 && c <= 0xd7a3) || // 韩文音节
    (c >= 0xf900 && c <= 0xfaff) || // CJK 兼容汉字
    (c >= 0xfe30 && c <= 0xfe6f) ||
    (c >= 0xff00 && c <= 0xff60) || // 全角
    (c >= 0xffe0 && c <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

/** markdown 渲染后大约占几行（按 44 列折行，空行也算一行） */
export function estimateRows(markdown: string, rowCols = CARD_ROW_COLS): number {
  let rows = 0;
  for (const line of markdown.split("\n")) {
    let cols = 0;
    for (const ch of line) cols += charCols(ch);
    rows += Math.max(1, Math.ceil(cols / rowCols));
  }
  return rows;
}

/** 取行首能装进 (maxRows 行, maxBytes 字节) 的最长前缀（至少 1 个字符，不切坏多字节） */
function cutLinePrefix(line: string, maxRows: number, maxBytes: number): string {
  const cols = Math.max(1, maxRows) * CARD_ROW_COLS;
  let out = "";
  let usedCols = 0;
  let usedBytes = 0;
  for (const ch of line) {
    const cw = charCols(ch);
    const cb = Buffer.byteLength(ch, "utf8");
    if (out && (usedCols + cw > cols || usedBytes + cb > maxBytes)) break;
    out += ch;
    usedCols += cw;
    usedBytes += cb;
  }
  return out;
}

/**
 * 按（行数 / 字节）双预算把正文切成多段：行边界优先，单行自己就超预算时按列硬切。
 * 用于「单条就超过一页预算」的长回答：拆分后每段是一页，而不是整条被截断（丢内容）。
 */
export function splitTextByBudget(s: string, opts: { maxBytes: number; maxRows?: number }): string[] {
  const maxRows = opts.maxRows ?? Number.POSITIVE_INFINITY;
  const maxBytes = Math.max(32, opts.maxBytes);
  const out: string[] = [];
  let buf: string[] = [];
  let rows = 0;
  let bytes = 0;
  const flush = () => {
    while (buf.length && buf[0] === "") buf.shift();
    while (buf.length && buf[buf.length - 1] === "") buf.pop();
    if (buf.length) out.push(buf.join("\n"));
    buf = [];
    rows = 0;
    bytes = 0;
  };
  for (const rawLine of s.split("\n")) {
    let line = rawLine;
    // 单行自己就装不下一页：先把它按预算切成几段
    while (line) {
      const lineRows = estimateRows(line);
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (lineRows <= maxRows && lineBytes <= maxBytes) break;
      flush();
      const piece = cutLinePrefix(line, maxRows, maxBytes);
      out.push(piece);
      line = line.slice(piece.length);
    }
    const lineRows = estimateRows(line);
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (rows + lineRows > maxRows || bytes + lineBytes + 1 > maxBytes) flush();
    buf.push(line);
    rows += lineRows;
    bytes += lineBytes + 1;
  }
  flush();
  return out;
}

/** 只按字节拆（保留给老调用方与测试；等价于不带行数预算） */
export function splitTextByBytes(s: string, maxBytes: number): string[] {
  return splitTextByBudget(s, { maxBytes });
}

/**
 * 把超过预算的单条拆成多条（后续片段 `cont: true`，标签带「续」）。
 * 分页器仍按条目切页，所以拆分要在**分页前**做一次：cursor / pageNo / pieces 下标才对得上。
 * 图片条目（占位符）不拆。
 */
export function splitOversizedItems(items: ReplayItem[], maxBytes: number, maxRows?: number): ReplayItem[] {
  const out: ReplayItem[] = [];
  for (const it of items) {
    if (it.kind === "image" || !it.text) {
      out.push(it);
      continue;
    }
    const full = renderItemMarkdown(it);
    const overBytes = Buffer.byteLength(full, "utf8") > maxBytes;
    const overRows = maxRows != null && estimateRows(full) > maxRows;
    if (!overBytes && !overRows) {
      out.push(it);
      continue;
    }
    // 正文预算 = 整页预算 − 标签开销（标签「续」+ 时间戳 + 换行：取两种头部里大的那个）
    const heads = [renderItemMarkdown({ ...it, text: "", cont: false }), renderItemMarkdown({ ...it, text: "", cont: true, ts: undefined })];
    const headBytes = Math.max(...heads.map((h) => Buffer.byteLength(h, "utf8")));
    const headRows = Math.max(...heads.map((h) => estimateRows(h))); // 注意别把 estimateRows 当 map 回调：第二个参数是 rowCols
    const chunks = splitTextByBudget(it.text, {
      maxBytes: Math.max(200, maxBytes - headBytes),
      maxRows: maxRows == null ? undefined : Math.max(2, maxRows - headRows),
    });
    chunks.forEach((text, i) => {
      out.push(i === 0 ? { ...it, text } : { ...it, id: `${it.id}#c${i}`, text, cont: true, ts: undefined });
    });
  }
  return out;
}

/** utf8 安全截断：不切断多字节字符（只当单段仍超预算时的最后一道兜底） */
export function truncateByBytes(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  const suffix = "\n…（截断）";
  let cut = maxBytes - Buffer.byteLength(suffix, "utf8");
  if (cut <= 0) return truncate(s, 10);
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  return `${buf.slice(0, cut).toString("utf8")}${suffix}`;
}
