/**
 * 会话索引（纯数据）：扫描 ~/.pi/agent/sessions/ 目录树 → 轻量索引。
 * 只在启动时全量一次 + fs.watch 增量（§7.2.4）；回调路径禁止跑 listAll（4.3s > 3s 限制）。
 * 索引字段：id/cwd/name/mtime/fingerprint/messageCount/首条摘要/branchCount/compactionCount
 * 搜索只查索引字段（名称、首条摘要、项目路径），不做消息全文搜索（§7.2.4 定案）。
 * 本模块不 import pi 运行时——只读 JSONL 文本，为将来抽 MCP server 保留零依赖边界。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { SessionFingerprint } from "./constants.js";

export interface IndexEntry {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  created?: string;
  modified?: string;
  messageCount: number;
  firstMessage: string;
  fingerprint: SessionFingerprint;
  /** 树里出现过的分支点数（≥2 子节点）——索引阶段顺带统计 */
  branchCount: number;
  /** compaction 条目数 */
  compactionCount: number;
}

/**
 * 解码 sessions 目录名：--Users-sny-01_work-...-- → /Users/sny/01_work/...（pi 的路径编码）。
 * ⚠ 有损：pi 把 `/` 编成 `-`，原路径里的 `-`（如 pi-plugins）与 `_` 无法区分。
 * 仅作 header.cwd 缺失时的兵底（parseSessionFile 优先用 header.cwd）。
 */
export function decodeSessionDir(dirName: string): string {
  if (!dirName.startsWith("--") || !dirName.endsWith("--")) return dirName;
  return `/${dirName.slice(2, -2).replace(/-/g, "/")}`;
}

/** 解析单个会话文件为索引项；解析失败返回 undefined（半截文件/非会话文件跳过） */
export function parseSessionFile(path: string): IndexEntry | undefined {
  let raw: string;
  let st: { size: number; mtimeMs: number };
  try {
    st = statSync(path);
    if (st.size === 0) return undefined;
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }

  let header: any;
  const children = new Map<string, number>();
  let messageCount = 0;
  let firstMessage = "";
  let name: string | undefined;
  let compactionCount = 0;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // 断电半行
    }
    if (e.type === "session") {
      header = e;
      continue;
    }
    if (typeof e.parentId === "string") children.set(e.parentId, (children.get(e.parentId) ?? 0) + 1);
    if (e.type === "message") {
      messageCount++;
      if (!firstMessage && e.message?.role === "user") {
        firstMessage = extractText(e.message.content);
      }
    } else if (e.type === "compaction") {
      compactionCount++;
    } else if (e.type === "session_info" && e.name) {
      name = e.name;
    }
  }

  if (!header) return undefined;
  let branchCount = 0;
  for (const n of children.values()) if (n >= 2) branchCount++;

  return {
    id: header.id ?? basename(path),
    path,
    cwd: header.cwd ?? decodeSessionDir(basename(join(path, ".."))),
    name,
    created: header.timestamp,
    modified: new Date(st.mtimeMs).toISOString(),
    messageCount,
    firstMessage,
    fingerprint: { size: st.size, mtimeMs: st.mtimeMs },
    branchCount,
    compactionCount,
  };
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 200);
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const p of content) {
    if (p?.type === "text" && typeof p.text === "string") out.push(p.text);
  }
  return out.join(" ").slice(0, 200);
}

/**
 * 增量扫描缓存：path → (size, mtimeMs, 解析结果)。
 *
 * 为什么需要：`parseSessionFile` 要整文件读入解析。本机 1149 个会话 / 1.7 GB 实测 6.3 秒——
 * 这段耗时是**同步**的，会把事件循环整个摁住（卡片回调 3s、消息 ack 全断）。
 * 大多数情况下只有 1~2 个文件变了，其余只需 stat 比对，所以缓存把一次全量重扫
 * 从「读 1.7 GB」降到「stat 1149 次」（毫秒级）。
 */
export interface ScanCacheEntry {
  size: number;
  mtimeMs: number;
  entry: IndexEntry;
}
export type ScanCache = Map<string, ScanCacheEntry>;

/**
 * 扫描 sessions 根目录。传 cache 时只重新解析新增/变动的文件（其余命中缓存）。
 * 同步 API 保持不变：调用方（runtime）负责决定什么时候扫。
 */
export function scanSessions(sessionsRoot: string, cache?: ScanCache): IndexEntry[] {
  const out: IndexEntry[] = [];
  const seen = new Set<string>();
  let dirs: string[];
  try {
    dirs = readdirSync(sessionsRoot);
  } catch {
    return out;
  }
  for (const d of dirs) {
    const dirPath = join(sessionsRoot, d);
    let files: string[];
    try {
      if (!statSync(dirPath).isDirectory()) continue;
      files = readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(dirPath, f);
      seen.add(path);
      let st: { size: number; mtimeMs: number };
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      const hit = cache?.get(path);
      if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
        out.push(hit.entry);
        continue;
      }
      const entry = parseSessionFile(path);
      if (entry) {
        out.push(entry);
        cache?.set(path, { size: entry.fingerprint.size, mtimeMs: entry.fingerprint.mtimeMs, entry });
      } else {
        cache?.delete(path);
      }
    }
  }
  // 清掉已删除的文件，缓存不无限增长
  if (cache) for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
  return out;
}

export interface SearchHit {
  entry: IndexEntry;
  /** 命中字段 */
  field: "name" | "firstMessage" | "cwd";
}

/** 搜索查询的解析结果：多个词 AND，可选字段限定。 */
export interface SearchQuery {
  /** 全部词（小写），必须都命中同一个字段才算命中（AND） */
  terms: string[];
  /** 只看这些字段；缺省 = name + firstMessage + cwd */
  fields?: Array<"name" | "firstMessage" | "cwd">;
  /** 只看置顶 */
  pinnedOnly?: boolean;
}

/**
 * 解析搜索表达式：
 *   `部署 回归`        → 两个词 AND
 *   `@name 风险`       → 只在会话名里搜
 *   `@path pi-plugins` → 只在项目路径里搜
 *   `@first 白名单`    → 只在首条消息里搜
 *   `is:pinned 部署`   → 只看置顶会话
 * 解析不了的 `@xxx` 当普通词处理（不静默丢词）。
 */
export function parseSearchQuery(raw: string): SearchQuery {
  const q: SearchQuery = { terms: [] };
  for (const tok of raw.trim().split(/\s+/).filter(Boolean)) {
    const low = tok.toLowerCase();
    if (low === "is:pinned" || low === "pinned:true") {
      q.pinnedOnly = true;
      continue;
    }
    const m = /^@(name|first|path):?(.*)$/i.exec(tok);
    if (m) {
      const field = m[1].toLowerCase() === "name" ? "name" : m[1].toLowerCase() === "path" ? "cwd" : "firstMessage";
      q.fields = q.fields ?? [];
      if (!q.fields.includes(field)) q.fields.push(field);
      if (m[2]) q.terms.push(m[2].toLowerCase());
      continue;
    }
    q.terms.push(low);
  }
  return q;
}

/** 单条是否命中：所有词都要在**同一个**字段里出现（避免「部署」在名字、「回归」在首条也凑成命中）。 */
function matchEntry(entry: IndexEntry, q: SearchQuery): SearchHit | undefined {
  const fields = q.fields ?? (["name", "firstMessage", "cwd"] as const);
  for (const f of fields) {
    const v = (f === "name" ? entry.name ?? "" : f === "cwd" ? entry.cwd : entry.firstMessage).toLowerCase();
    if (!v) continue;
    if (q.terms.every((t) => v.includes(t))) return { entry, field: f };
  }
  return undefined;
}

/** 索引内搜索：多词 AND + 可选字段限定（大小写不敏感） */
export function searchIndex(entries: IndexEntry[], keyword: string | SearchQuery): SearchHit[] {
  const q = typeof keyword === "string" ? parseSearchQuery(keyword) : keyword;
  // 只有 `is:pinned` 没有关键词时列出全部（调用方再按 pinned 过滤）；
  // 连 pinnedOnly 都没有（空串/纯空白）→ 空结果，与旧行为一致（调用方本来就该在无关键词时不调它）。
  if (q.terms.length === 0) return q.pinnedOnly ? entries.map((entry) => ({ entry, field: "name" as const })) : [];
  const hits: SearchHit[] = [];
  for (const entry of entries) {
    const hit = matchEntry(entry, q);
    if (hit) hits.push(hit);
  }
  return hits;
}

/** 按 cwd 分组（项目列表卡片） */
export function groupByProject(entries: IndexEntry[]): Map<string, IndexEntry[]> {
  const m = new Map<string, IndexEntry[]>();
  for (const e of entries) {
    const list = m.get(e.cwd) ?? [];
    list.push(e);
    m.set(e.cwd, list);
  }
  for (const list of m.values()) list.sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? ""));
  return m;
}

/**
 * 会话的「给人看」名字。
 * pi 的会话文件名是 `<ISO 时间戳>_<uuid>.jsonl`，直接显示给用户就是一串 id（实际被吐槽过）。
 * 优先级：命名 > 首条消息摘要 > 有意义的文件名 > 「新会话（未命名）」。
 */
export function displayName(entry: IndexEntry | undefined, sessionPath?: string): string {
  if (entry?.name?.trim()) return entry.name.trim();
  const first = entry?.firstMessage?.trim();
  if (first) return first.length > 30 ? `${first.slice(0, 30)}…` : first;
  if (!sessionPath) return "（未绑定）";
  const base = sessionPath.split("/").pop()?.replace(/\.jsonl$/i, "") ?? "";
  if (/^\d{4}-\d\d-\d\dT[\d-]+Z_/.test(base) || /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(base)) return "新会话（未命名）";
  return base || "新会话（未命名）";
}

/** 当前项目下的会话，按修改时间倒序（/sessions 默认视图） */
export function listByCwd(entries: IndexEntry[], cwd: string): IndexEntry[] {
  return entries.filter((e) => e.cwd === cwd).sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? ""));
}

/** 时间分桶：今天 / 昨天 / 本周 / 本月 / 更早。用于把长列表切成可扫的段。 */
export type TimeBucket = "today" | "yesterday" | "week" | "month" | "earlier";

export const TIME_BUCKET_LABEL: Record<TimeBucket, string> = {
  today: "今天",
  yesterday: "昨天",
  week: "本周",
  month: "本月",
  earlier: "更早",
};

/**
 * 按 modified 落到时间桶。
 * 用本地日历日而不是「24 小时前」：用户说「今天」指的是日历上的今天。
 */
export function bucketOf(iso: string | undefined, now = Date.now()): TimeBucket {
  if (!iso) return "earlier";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "earlier";
  const n = new Date(now);
  const startOfToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const t = d.getTime();
  const dayMs = 86_400_000;
  if (t >= startOfToday) return "today";
  if (t >= startOfToday - dayMs) return "yesterday";
  if (t >= startOfToday - 6 * dayMs) return "week";
  if (t >= startOfToday - 29 * dayMs) return "month";
  return "earlier";
}

/** 把已排序（modified 倒序）的条目切成时间桶，保持桶内原顺序，空桶丢弃。 */
export function groupByTime(entries: IndexEntry[], now = Date.now()): Array<{ bucket: TimeBucket; label: string; entries: IndexEntry[] }> {
  const order: TimeBucket[] = ["today", "yesterday", "week", "month", "earlier"];
  const m = new Map<TimeBucket, IndexEntry[]>();
  for (const e of entries) {
    const b = bucketOf(e.modified, now);
    const list = m.get(b) ?? [];
    list.push(e);
    m.set(b, list);
  }
  return order.filter((b) => m.has(b)).map((b) => ({ bucket: b, label: TIME_BUCKET_LABEL[b], entries: m.get(b)! }));
}

/**
 * 置顶会话浮顶（对齐 pi-web 侧栏「置顶」区）：pinnedAt 倒序在最前，其余保持原相对顺序（入参已按 modified 倒序）。
 * pinned 为空时原数组原样返回（零开销路径）。id 不在 pinned 里的条目不受影响。
 */
export function orderByPinned(entries: IndexEntry[], pinned: Map<string, number>): IndexEntry[] {
  if (pinned.size === 0) return entries;
  const tops = entries.filter((e) => pinned.has(e.id)).sort((a, b) => pinned.get(b.id)! - pinned.get(a.id)!);
  return tops.length ? [...tops, ...entries.filter((e) => !pinned.has(e.id))] : entries;
}
