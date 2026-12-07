// 会话回放原型：session JSONL → 飞书卡片分页
import { SessionManager } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";

const LIMIT = 8000;      // 飞书卡片单元素安全上限（保守值）

function partToMd(p) {
  switch (p.type) {
    case "text":     return p.text ?? "";
    case "thinking": return `> 💭 ${String(p.thinking ?? "").slice(0, 300)}`;
    case "toolCall": {
      const a = JSON.stringify(p.arguments ?? {});
      return `\`🔧 ${p.name}\` ${a.length > 240 ? a.slice(0, 240) + "…" : a}`;
    }
    case "image":    return "🖼 [图片]";
    default:         return `[${p.type}]`;
  }
}

function msgToMd(m) {
  const c = Array.isArray(m.content) ? m.content.map(partToMd).filter(Boolean).join("\n") : String(m.content ?? "");
  if (!c.trim()) return null;                        // system / 空消息跳过
  const who = { user: "👤 用户", assistant: "🤖 Pi", toolResult: "📤 工具结果", system: "⚙️ 系统" }[m.role] ?? m.role;
  return `**${who}**\n${c}`;
}

/** 渲染一条会话的当前分支为 md 段落数组 */
export function renderSession(file, { includeThinking = false } = {}) {
  const sm = SessionManager.open(file);              // 只读，不落盘（已实测 mtime 不变）
  const entries = sm.getBranch();                     // 当前 leaf 到 root 的路径，天然处理分叉
  const blocks = [];
  let model = null;
  for (const e of entries) {
    if (e.type === "model_change") { model = `${e.provider}/${e.modelId}`; continue; }
    if (e.type === "compaction") { blocks.push(`---\n**🗜 上下文压缩** (before ${e.tokensBefore} tokens)\n${e.summary ?? ""}`); continue; }
    if (e.type === "branch_summary") { blocks.push(`---\n**🌿 分支摘要**\n${e.summary ?? ""}`); continue; }
    if (e.type !== "message") continue;
    const md = msgToMd(e.message);
    if (!md) continue;
    if (!includeThinking) blocks.push(md.replace(/^> 💭.*$/gm, "").trim());
    else blocks.push(md);
  }
  return { blocks, model, entryCount: entries.length, sessionId: sm.getSessionId(), cwd: sm.getHeader()?.cwd };
}

/** 按字节预算切页 */
export function paginate(blocks, limit = LIMIT) {
  const pages = [];
  let cur = "";
  for (const b of blocks) {
    if (cur.length + b.length + 2 > limit && cur) { pages.push(cur); cur = b; }
    else cur = cur ? cur + "\n\n" + b : b;
    while (cur.length > limit) {                      // 单块就超限：硬切
      pages.push(cur.slice(0, limit)); cur = cur.slice(limit);
    }
  }
  if (cur) pages.push(cur);
  return pages;
}

/** 飞书卡片（v2 schema）*/
export function toFeishuCard(title, body, { page, totalPages, file } = {}) {
  const elements = [{ tag: "markdown", content: body }];
  if (totalPages > 1) {
    elements.push({ tag: "action", actions: [
      { tag: "button", text: { tag: "plain_text", content: "上一页" }, type: "default",
        disabled: page <= 0, value: { action: "replay_page", file, page: Math.max(0, page - 1) } },
      { tag: "button", text: { tag: "plain_text", content: `${page + 1} / ${totalPages}` }, type: "default", disabled: true },
      { tag: "button", text: { tag: "plain_text", content: "下一页" }, type: "default",
        disabled: page >= totalPages - 1, value: { action: "replay_page", file, page: Math.min(totalPages - 1, page + 1) } },
    ]});
  }
  return {
    schema: "2.0",
    header: { template: "indigo", title: { tag: "plain_text", content: title } },
    body: { elements },
  };
}

// ---- 自测 ----
if (process.argv[1].endsWith("replay.mjs")) {
  const file = process.argv[2];
  const r = renderSession(file, { includeThinking: process.argv[3] === "--thinking" });
  const pages = paginate(r.blocks);
  console.log(`session=${r.sessionId} model=${r.model} entries=${r.entryCount} blocks=${r.blocks.length} pages=${pages.length}`);
  console.log(`cwd=${r.cwd}`);
  console.log(`最大页字节=${Math.max(...pages.map(p=>p.length))}`);
  console.log("\n---- 第 1 页前 900 字 ----\n" + pages[0].slice(0, 900));
  const card = toFeishuCard("会话回放", pages[0], { page: 0, totalPages: pages.length, file });
  console.log("\n---- 卡片 JSON 大小:", JSON.stringify(card).length, "bytes");
}
