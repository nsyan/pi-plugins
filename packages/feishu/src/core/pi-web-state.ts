/**
 * pi-web 会话状态只读桥：读 <agentDir>/pi-web-session-state.json（状态的 owner 是 pi-web）。
 * 飞书侧只读不写：pinnedAt 用于会话列表浮顶；文件缺失/半截 JSON/字段异常一律降级为「无置顶」，
 * 绝不让状态读取影响列表渲染。本模块不 import pi 运行时——为将来抽 MCP server 保留零依赖边界。
 */
import { readFileSync, statSync } from "node:fs";

export const PI_WEB_STATE_FILE = "pi-web-session-state.json";

export interface PiWebSessionState {
  /** sessionId → pinnedAt（epoch ms），仅含已置顶的 */
  pinned: Map<string, number>;
  /** 状态文件 mtime；0 = 文件不存在或解析失败（调用方可据此做缓存/降级判断） */
  mtimeMs: number;
}

/** 读置顶状态；任何异常都降级为空置顶（纯读、无副作用、不抛错） */
export function loadPinned(path: string): PiWebSessionState {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return { pinned: new Map(), mtimeMs: 0 };
  }
  let parsed: { sessions?: Record<string, { pinnedAt?: unknown }> };
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { pinned: new Map(), mtimeMs: 0 }; // 半截 JSON 视同不存在，不缓存坏读
  }
  const pinned = new Map<string, number>();
  for (const [id, v] of Object.entries(parsed.sessions ?? {})) {
    const t = (v as { pinnedAt?: unknown } | undefined)?.pinnedAt;
    if (typeof t === "number" && Number.isFinite(t) && t > 0) pinned.set(id, t);
  }
  return { pinned, mtimeMs };
}
