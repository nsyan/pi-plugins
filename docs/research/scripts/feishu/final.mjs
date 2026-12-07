import { SessionManager } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";

const TOOL_RESULT_MAX = 600;   // 工具结果截断，否则单会话能到 1.9MB

function partToMd(p, opts) {
  switch (p.type) {
    case "text": return p.text ?? "";
    case "thinking":
      return opts.thinking ? `> 💭 ${String(p.thinking ?? "").slice(0, 300)}` : "";
    case "toolCall": {
      const a = JSON.stringify(p.arguments ?? {});
      return `\`🔧 ${p.name}\` ${a.length > 200 ? a.slice(0, 200) + "…" : a}`;
    }
    case "image": return "🖼 [图片]";
    default: return `[${p.type}]`;
  }
}

function entryToMd(e, opts) {
  switch (e.type) {
    case "model_change": return `⚙️ 模型 → \`${e.provider}/${e.modelId}\``;
    case "compaction":   return `---\n🗜 **上下文压缩**（${e.tokensBefore} tokens）\n${(e.summary ?? "").slice(0, 1200)}`;
    case "branch_summary": return `---\n🌿 **分支摘要**\n${(e.summary ?? "").slice(0, 1200)}`;
    case "message": break;
    default: return "";
  }
  const m = e.message;
  if (!m || m.role === "system") return "";          // system content 常为空，跳过
  let body = (Array.isArray(m.content) ? m.content.map(p => partToMd(p, opts)) : [String(m.content ?? "")])
    .filter(Boolean).join("\n").trim();
  if (!body) return "";
  if (m.role === "toolResult" && body.length > TOOL_RESULT_MAX)
    body = body.slice(0, TOOL_RESULT_MAX) + `\n…（省略 ${body.length - TOOL_RESULT_MAX} 字）`;
  const who = { user: "👤 用户", assistant: "🤖 Pi", toolResult: "📤 工具结果" }[m.role] ?? m.role;
  return `**${who}**\n${body}`;
}

export function renderSession(file, opts = {}) {
  const { thinking = false, only = null } = opts;     // only: "chat" 只要 user+assistant
  const sm = SessionManager.open(file);               // 只读
  const entries = sm.getBranch();                     // leaf→root，自动处理分叉
  const blocks = [];
  for (const e of entries) {
    if (only === "chat" && e.type === "message" && !["user", "assistant"].includes(e.message?.role)) continue;
    const md = entryToMd(e, { thinking });
    if (md) blocks.push(md);
  }
  return { blocks, sessionId: sm.getSessionId(), cwd: sm.getHeader()?.cwd, entryCount: entries.length };
}

export function paginate(blocks, limit = 8000) {
  const pages = []; let cur = "";
  for (const b of blocks) {
    if (cur && cur.length + b.length + 2 > limit) { pages.push(cur); cur = b; }
    else cur = cur ? cur + "\n\n" + b : b;
    while (cur.length > limit) { pages.push(cur.slice(0, limit)); cur = cur.slice(limit); }
  }
  if (cur) pages.push(cur);
  return pages;
}

// 自测（仅直接运行时）
const f = process.argv[2];
if (f) for (const only of [null, "chat"]) {
  const r = renderSession(f, { only });
  const pages = paginate(r.blocks);
  console.log(`only=${only ?? "全部"}: blocks=${r.blocks.length} pages=${pages.length} 最大页=${Math.max(...pages.map(p=>p.length))}字节`);
}
