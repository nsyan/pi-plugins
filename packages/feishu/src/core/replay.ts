/**
 * 回放渲染（core 可测核心）：已投影条目 → 回放项。
 *
 * 输入形状来自 pi 会话 v3 JSONL（实测样本见 docs/research/）：
 * - message: {type:"message", id, parentId, timestamp, message:{role:"user"|"assistant"|"toolResult", content:[parts]}}
 *   parts: {type:"text",text} | {type:"thinking",thinking} | {type:"toolCall",id,name,arguments} | {type:"image",data,mimeType}
 * - 装饰条目: model_change / thinking_level_change / label / branch_summary / compaction / session_info
 *
 * 只渲染两种信息（产品定案，别再加回来）：
 *   ① 用户提问  ② AI 的回答正文
 * - 思考过程（thinking part / thinking_level_change 条目）**一律不渲染**：飞书不是调试器，
 *   思考强度是终端 /thinking 的事，回放里既没有决策价值还占版面。
 * - 装饰条目（模型切换 / 标签 / 压缩 / 分支摘要）**不渲染**：它们是会话文件里的内部状态，
 *   不是对话内容。想看这些去终端或 pi-web。
 * - **过程调用与每轮统计行一律不显示**：曾经试过每轮一行汇总
 *   （`8 条消息 · 7 次工具调用 · 耗时 40s`，照 pi-web 的 ProcessDetailsGroup），
 *   也试过逐工具行，用户反馈都不要——统计行「5 条消息 · 9 次工具调用 · 耗时 1m13s」
 *   对读历史的人零信息量，已整体移除（用户定案：所有对话里都不要这类行）。
 * - 图片渲染成 `__pi_img_<hash>__` 占位符，由 pi 层上传换成飞书 image_key。
 *
 * context_edit 语义由 pi 层用 SDK buildSessionProjection 处理，需隐藏的条目 id 经 hiddenIds 传入——
 * core 不重实现 projection（防与 SDK 漂移，设计 §7.3）。
 */

import { createHash } from "node:crypto";

export interface ReplayImage {
  /** 内容 sha1（十六进制）：上传去重与缓存键 */
  hash: string;
  /** 如 image/png */
  mimeType: string;
  /** base64 原始数据（会话文件里就是这个形态） */
  data: string;
}

export interface ReplayItem {
  kind: "user" | "assistant" | "image";
  id: string;
  /** 消息正文 / 图片占位符 */
  text: string;
  /** image：待上传的图片数据 */
  image?: ReplayImage;
  /** 条目时间（ms）：渲染成标签后的 `10月1日 18:09`；会话文件里缺时间就没有 */
  ts?: number;
  /** 超长条目被拆开的后续片段（标签带「续」）：只有分页器会产生 */
  cont?: boolean;
}

/**
 * 时间戳格式：`10月1日 18:09`（本地时区，不带年份——回放里跨度通常就几天）。
 * 用户定案：`👤 我` / `🤖 Pi` 后面跟这个，回答「这句是什么时候说的」。
 */
export function formatStamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 会话条目的 timestamp（ISO 字符串 / 毫秒数）→ ms；无法解析就 undefined（不显示时间） */
function toMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/** 图片占位符：`__pi_img_<hash>__`，pi 层上传后替换成 `![图片](img_key)`。
 *  ⚠ 占位符本身**不能带 markdown 图片语法**：以前写成 `![图片](__pi_img_x__)`，
 *  而替换时又包了一层 → `![图片](![图片](img_v3_...))`，飞书把整串当成 image_key，
 *  直接报 200570「card contains invalid image keys」，整张卡发不出去。 */
export const IMG_TOKEN_PREFIX = "__pi_img_";
export function imageToken(hash: string): string {
  return `${IMG_TOKEN_PREFIX}${hash}__`;
}
const IMG_TOKEN_RE = /__pi_img_([0-9a-f]{8,64})__/g;

export function findImageTokens(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(IMG_TOKEN_RE)) out.add(m[1]);
  return [...out];
}

/** 装饰条目：会话文件里的内部状态，不是对话内容，一律不渲染 */
const DECORATION = new Set(["model_change", "thinking_level_change", "label", "branch_summary", "compaction", "session_info"]);

export function buildReplayDoc(input: {
  /** 当前分支 root→leaf 的原始条目（含装饰条目） */
  branchEntries: any[];
  /** 全量条目（树）；保留参数位以兼容调用方，本函数不再从中推导分支横幅 */
  allEntries?: any[];
  /** pi 层 projection 后需要隐藏的条目 id（context_edit replacement:null 等） */
  hiddenIds?: ReadonlySet<string>;
}): ReplayItem[] {
  const hidden = input.hiddenIds ?? new Set<string>();
  const items: ReplayItem[] = [];

  for (const e of input.branchEntries) {
    if (DECORATION.has(e.type)) continue;
    if (e.type !== "message") continue; // custom 等类型回放不渲染
    if (hidden.has(e.id)) continue;
    const msg = e.message ?? {};
    const parts: any[] = Array.isArray(msg.content) ? msg.content : [];
    const ts = toMs(e.timestamp);
    if (msg.role === "user") {
      const text = partsText(parts.filter((p: any) => p.type !== "image"));
      if (text) items.push({ kind: "user", id: e.id, text, ts });
      // 用户附带的图片：每张一个 image 项（正文为空时也不会丢）
      for (const [i, p] of parts.filter((p: any) => p.type === "image").entries()) {
        const img = toReplayImage(p);
        if (img) items.push({ kind: "image", id: `${e.id}:img${i}`, text: "图片", image: img });
      }
    } else if (msg.role === "assistant") {
      // 只取 text：thinking part 一律丢弃（不渲染、也不留字段）
      const text = partsText(parts.filter((p: any) => p.type === "text"));
      if (text) items.push({ kind: "assistant", id: e.id, text, ts });
      // 模型报错（额度超限/限流/鉴权）：会话文件里有 errorMessage，但 content 是空的。
      // 不显示它就等于把失败抹成「这一轮什么也没发生」——历史里也该看得见。
      else if (msg.errorMessage) items.push({ kind: "assistant", id: e.id, text: `⚠️ 模型没有返回内容：${String(msg.errorMessage)}`, ts });
    }
    // toolCall / toolResult：属于「过程调用」，一律不显示（不产生 item）
  }
  return items;
}

function toReplayImage(p: any): ReplayImage | undefined {
  const data = typeof p.data === "string" ? p.data : "";
  if (!data) return undefined;
  return { hash: sha1Hex(data), mimeType: typeof p.mimeType === "string" ? p.mimeType : "image/png", data };
}

function sha1Hex(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}

function partsText(parts: any[]): string {
  const out: string[] = [];
  for (const p of parts ?? []) {
    if (p.type === "text" && p.text) out.push(p.text);
  }
  return out.join("\n").trim();
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（截断）`;
}

/** 单个回放项 → markdown（分页器按字节预算打包这些块） */
export function renderItemMarkdown(item: ReplayItem): string {
  if (item.kind === "image") {
    // 纯占位符（不带 ![]()）：替换时唯一地换成 ![图片](img_key)
    return imageToken(item.image?.hash ?? "");
  }
  const label = item.kind === "user" ? "👤 我" : "🤖 Pi";
  const cont = item.cont ? "（续）" : "";
  // 标签与时间之间用两个不换行空格：单个 ASCII 空格在飞书富文本里被压成一个，
  // 而「**🤖 Pi**」和灰色时间贴在一起看着像同一串（用户实测反馈「间距太小」）。
  // 用 U+00A0 而不是两个普通空格：markdown 渲染器会合并/裁掉行尾普通空格。
  const stamp = item.ts === undefined ? "" : `\u00a0\u00a0<font color='grey'>${formatStamp(item.ts)}</font>`;
  return `**${label}**${cont}${stamp}\n${item.text}`;
}

/**
 * 数 markdown 表格个数（飞书硬限：单卡 ≤5 个 table，富文本组件 ≤4 个；
 * 超了整卡被拒 230099/11310「card table number over limit」，用户看到的就是「点了没反应」）。
 */
export function countMarkdownTables(text: string): number {
  const lines = text.split("\n");
  let n = 0;
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].trim().startsWith("|")) continue;
    if (/^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/.test(lines[i + 1]) && lines[i + 1].includes("-")) n++;
  }
  return n;
}

/**
 * 把超出配额的表格降级成纯文本行（`a · b · c`）。
 * 只有「单独一条就超过配额」时才会用到：宁可少点排版，也不能让整张卡发不出去。
 */
export function flattenTables(text: string, keep = 0): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    const isHeader = lines[i].trim().startsWith("|") && i + 1 < lines.length && /^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/.test(lines[i + 1]) && lines[i + 1].includes("-");
    if (!isHeader) {
      out.push(lines[i]);
      continue;
    }
    // 整张表：表头 + 分隔行 + 数据行
    const rows: string[][] = [];
    const pushRow = (line: string) => rows.push(line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
    pushRow(lines[i]);
    let j = i + 2;
    while (j < lines.length && lines[j].trim().startsWith("|")) {
      pushRow(lines[j]);
      j++;
    }
    if (seen < keep) {
      // 保留原样
      for (let k = i; k < j; k++) out.push(lines[k]);
    } else {
      for (const cells of rows) out.push(cells.filter(Boolean).join(" · "));
    }
    seen++;
    i = j - 1;
  }
  return out.join("\n");
}
