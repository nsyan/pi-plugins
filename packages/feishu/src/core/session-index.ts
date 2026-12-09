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

/** 索引内搜索：只查名称/首条/项目路径（大小写不敏感） */
export function searchIndex(entries: IndexEntry[], keyword: string): SearchHit[] {
  const k = keyword.trim().toLowerCase();
  if (!k) return [];
  const hits: SearchHit[] = [];
  for (const entry of entries) {
    if (entry.name?.toLowerCase().includes(k)) hits.push({ entry, field: "name" });
    else if (entry.firstMessage.toLowerCase().includes(k)) hits.push({ entry, field: "firstMessage" });
    else if (entry.cwd.toLowerCase().includes(k)) hits.push({ entry, field: "cwd" });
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

/**
 * 置顶会话浮顶（对齐 pi-web 侧栏「置顶」区）：pinnedAt 倒序在最前，其余保持原相对顺序（入参已按 modified 倒序）。
 * pinned 为空时原数组原样返回（零开销路径）。id 不在 pinned 里的条目不受影响。
 */
export function orderByPinned(entries: IndexEntry[], pinned: Map<string, number>): IndexEntry[] {
  if (pinned.size === 0) return entries;
  const tops = entries.filter((e) => pinned.has(e.id)).sort((a, b) => pinned.get(b.id)! - pinned.get(a.id)!);
  return tops.length ? [...tops, ...entries.filter((e) => !pinned.has(e.id))] : entries;
}
