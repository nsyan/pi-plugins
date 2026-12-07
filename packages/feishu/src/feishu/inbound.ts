/**
 * 入站命令路由（纯函数，可测）：文本 → 命令对象。卡片回调在 runtime 直接分发。
 * 命令清单（草图 ②）：/new /resume /switch /name /model /browse /stop /forget /steer(P1) /export(P1) /help
 */
export type Command =
  | { name: "new"; path?: string }
  | { name: "resume"; keyword?: string; scope?: "current" | "all" }
  | { name: "switch"; target: string }
  | { name: "name"; value?: string }
  | { name: "model" }
  | { name: "browse"; view?: "chat" | "full" | "thinking" }
  | { name: "stop" }
  | { name: "forget" }
  | { name: "steer"; text: string }
  | { name: "export" }
  | { name: "help" }
  | { name: "unknown"; raw: string };

export type Parsed = { kind: "command"; command: Command } | { kind: "text"; text: string };

const CMDS = new Set(["new", "resume", "switch", "name", "model", "browse", "stop", "forget", "steer", "export", "help"]);

export function parseInbound(text: string): Parsed {
  const t = text.trim();
  if (!t.startsWith("/")) return { kind: "text", text: t };
  const sp = t.indexOf(" ");
  const head = (sp === -1 ? t : t.slice(0, sp)).slice(1).toLowerCase();
  const rest = sp === -1 ? "" : t.slice(sp + 1).trim();
  if (!CMDS.has(head)) return { kind: "command", command: { name: "unknown", raw: t } };
  switch (head) {
    case "new":
      return { kind: "command", command: { name: "new", ...(rest ? { path: rest } : {}) } };
    case "resume": {
      const m = /^(all|current)\b\s*/i.exec(rest);
      const scope = m ? (m[1].toLowerCase() as "current" | "all") : undefined;
      const keyword = m ? rest.slice(m[0].length).trim() : rest;
      return { kind: "command", command: { name: "resume", ...(keyword ? { keyword } : {}), ...(scope ? { scope } : {}) } };
    }
    case "switch":
      return { kind: "command", command: { name: "switch", target: rest } };
    case "name":
      return { kind: "command", command: { name: "name", ...(rest ? { value: rest } : {}) } };
    case "browse": {
      const v = rest.toLowerCase();
      const view = v === "full" || v === "thinking" || v === "chat" ? (v as "chat" | "full" | "thinking") : undefined;
      return { kind: "command", command: { name: "browse", ...(view ? { view } : {}) } };
    }
    case "steer":
      return { kind: "command", command: { name: "steer", text: rest } };
    default:
      return { kind: "command", command: { name: head as Exclude<Command["name"], "new" | "resume" | "switch" | "name" | "browse" | "steer" | "unknown"> } };
  }
}
