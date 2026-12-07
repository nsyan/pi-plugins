/**
 * 回放渲染（core 可测核心）：已投影条目 → 回放项（banner/message/tool）。
 *
 * 输入形状来自 pi 会话 v3 JSONL（实测样本见 docs/research/）：
 * - message: {type:"message", id, parentId, timestamp, message:{role:"user"|"assistant"|"toolResult", content:[parts]}}
 *   parts: {type:"text",text} | {type:"thinking",thinking} | {type:"toolCall",id,name,arguments} | {type:"image"}
 * - 装饰条目: model_change / thinking_level_change / label / branch_summary / compaction / session_info
 *
 * context_edit 语义由 pi 层用 SDK buildSessionProjection 处理，需隐藏的条目 id 经 hiddenIds 传入——
 * core 不重实现 projection（防与 SDK 漂移，设计 §7.3）。
 * 分支点横幅从树推导（≥2 子节点的条目），不依赖 branch_summary——飞书侧 {label} 分叉不产生摘要条目（§4.6）。
 */

export type ReplayView = "chat" | "full" | "thinking";

export interface ReplayItem {
  kind: "banner" | "user" | "assistant" | "tool";
  id: string;
  /** banner 文本 / 消息正文 / 工具行 */
  text: string;
  /** assistant：thinking 视图展开 */
  reasoning?: string;
  /** tool：full 视图展开（截断 toolResultMaxChars） */
  resultText?: string;
}

const DECORATION = new Set(["model_change", "thinking_level_change", "label", "branch_summary", "compaction", "session_info"]);

export function buildReplayDoc(input: {
  /** 当前分支 root→leaf 的原始条目（含装饰条目） */
  branchEntries: any[];
  /** 全量条目（树），用于分支点推导；缺省用 branchEntries */
  allEntries?: any[];
  /** pi 层 projection 后需要隐藏的条目 id（context_edit replacement:null 等） */
  hiddenIds?: ReadonlySet<string>;
}): ReplayItem[] {
  const hidden = input.hiddenIds ?? new Set<string>();
  const children = new Map<string, number>();
  for (const e of input.allEntries ?? input.branchEntries) {
    if (typeof e.parentId === "string") children.set(e.parentId, (children.get(e.parentId) ?? 0) + 1);
  }

  const items: ReplayItem[] = [];
  const forkAfter = (e: any): void => {
    const n = children.get(e.id) ?? 0;
    if (n >= 2) items.push({ kind: "banner", id: e.id, text: `⤷ 分支点 · 此处分出 ${n} 个分支，未走分支保留在树里` });
  };

  for (const e of input.branchEntries) {
    if (DECORATION.has(e.type)) {
      const text = decorationText(e);
      if (text) items.push({ kind: "banner", id: e.id, text });
      continue;
    }
    if (e.type !== "message") continue; // custom 等类型回放不渲染
    const msg = e.message ?? {};
    const parts: any[] = Array.isArray(msg.content) ? msg.content : [];
    if (hidden.has(e.id)) {
      forkAfter(e);
      continue;
    }
    if (msg.role === "user") {
      const text = partsText(parts);
      if (text) items.push({ kind: "user", id: e.id, text });
    } else if (msg.role === "assistant") {
      const text = partsText(parts.filter((p: any) => p.type === "text"));
      const reasoning =
        parts
          .filter((p: any) => p.type === "thinking")
          .map((p: any) => p.thinking ?? "")
          .join("\n")
          .trim() || undefined;
      if (text || reasoning) items.push({ kind: "assistant", id: e.id, text, reasoning });
      for (const p of parts) {
        if (p.type === "toolCall") items.push({ kind: "tool", id: `${e.id}:${p.id ?? ""}`, text: toolLine(p.name, p.arguments) });
      }
    } else if (msg.role === "toolResult") {
      const text = partsText(parts);
      items.push({ kind: "tool", id: e.id, text: "↳ 工具结果", resultText: text });
    }
    forkAfter(e);
  }
  return items;
}

function decorationText(e: any): string | undefined {
  switch (e.type) {
    case "model_change": {
      const m = [e.provider, e.modelId].filter(Boolean).join("/");
      return `⚙ 模型 → ${m}${e.thinkingLevel ? ` / ${e.thinkingLevel}` : ""}`;
    }
    case "thinking_level_change":
      return `⚙ 思考强度 → ${e.thinkingLevel ?? ""}`;
    case "label":
      return e.label ? `🏷 ${e.label}` : undefined;
    case "branch_summary":
      return `⤷ 分支摘要 · ${e.summary ?? ""}`;
    case "compaction":
      return "🗜 上下文已压缩";
    default:
      return undefined;
  }
}

function partsText(parts: any[]): string {
  const out: string[] = [];
  for (const p of parts ?? []) {
    if (p.type === "text" && p.text) out.push(p.text);
    else if (p.type === "image") out.push("[图片]");
  }
  return out.join("\n").trim();
}

function toolLine(name: unknown, args: unknown): string {
  let a: string;
  try {
    a = JSON.stringify(args ?? {});
  } catch {
    a = String(args);
  }
  return `🔧 ${name ?? "tool"} \`${truncate(a, 80).replace(/\n/g, " ")}\``;
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（截断）`;
}

/** 单个回放项 → markdown（分页器按字节预算打包这些块） */
export function renderItemMarkdown(item: ReplayItem, view: ReplayView, toolResultMaxChars = 600): string {
  if (item.kind === "banner") return `> ${item.text}`;
  if (item.kind === "user") return `**👤 我**\n${item.text}`;
  if (item.kind === "assistant") {
    let s = `**🤖 Pi**\n${item.text}`;
    if (view === "thinking" && item.reasoning) s += `\n>\n> 💭 ${item.reasoning.replace(/\n/g, "\n> ")}`;
    return s;
  }
  // tool
  let s = item.text;
  if (view === "full" && item.resultText) {
    s += `\n\`\`\`\n${truncate(item.resultText, toolResultMaxChars)}\n\`\`\``;
  }
  return s;
}
