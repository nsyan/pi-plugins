/**
 * 入站命令路由（纯函数，可测）：文本 → 命令对象。卡片回调在 runtime 直接分发。
 * 命令清单：/new /sessions /switch /name /model /replay /stop /unbind /steer /help /home
 *
 * 命名原则：**一个命令 = 一个英文单词 = 一个明确动作**，单词含义必须等于执行后的效果
 * （历史事故：`/resume` 第一步出的是项目列表，词不达意）。
 *
 * ⚠ 不设任何别名（中文、旧英文都不设）：一个命令只有一种写法。
 * 历史教训：中文别名依赖分词（`/菜单` 少打一个字就落到 unknown）；旧英文名别名让
 * 「命令名 = 动作」这条原则失效（`/resume` 到底出的是会话列表还是恢复？）。
 * 改名时**不留兜底**，旧写法直接报未知命令，用户看 /help 就知道新写法。
 */
export type Command =
  | { name: "new"; path?: string }
  | { name: "sessions"; keyword?: string; scope?: "all" }
  | { name: "switch"; target: string }
  | { name: "name"; value?: string }
  | { name: "model" }
  | { name: "replay"; view?: "chat" | "full" }
  | { name: "stop" }
  | { name: "unbind" }
  | { name: "steer"; text: string }
  | { name: "help" }
  | { name: "home" }
  | { name: "unknown"; raw: string };

export type Parsed = { kind: "command"; command: Command } | { kind: "text"; text: string };

const CMDS = new Set(["new", "sessions", "switch", "name", "model", "replay", "stop", "unbind", "steer", "help", "home"]);

export function parseInbound(text: string): Parsed {
  const t = text.trim();
  if (!t.startsWith("/")) return { kind: "text", text: t };
  const sp = t.indexOf(" ");
  const rawHead = (sp === -1 ? t : t.slice(0, sp)).slice(1);
  // 只做大小写归一（`/SESSIONS` 能用），不做任何别名映射
  const head = rawHead.toLowerCase();
  const rest = sp === -1 ? "" : t.slice(sp + 1).trim();
  if (!CMDS.has(head)) return { kind: "command", command: { name: "unknown", raw: t } };
  switch (head) {
    case "new":
      return { kind: "command", command: { name: "new", ...(rest ? { path: rest } : {}) } };
    case "sessions": {
      // 只有 all 是「跨项目视图」；曾经的 current 是个解析了却没人用的空参数（已删除），
      // 现在 `/sessions current` 会当成关键词搜索，行为可预期。
      const m = /^all\b\s*/i.exec(rest);
      const scope = m ? ("all" as const) : undefined;
      const keyword = m ? rest.slice(m[0].length).trim() : rest;
      return { kind: "command", command: { name: "sessions", ...(keyword ? { keyword } : {}), ...(scope ? { scope } : {}) } };
    }
    case "switch":
      return { kind: "command", command: { name: "switch", target: rest } };
    case "name":
      return { kind: "command", command: { name: "name", ...(rest ? { value: rest } : {}) } };
    case "replay": {
      const v = rest.toLowerCase();
      const view = v === "full" || v === "chat" ? (v as "chat" | "full") : undefined;
      return { kind: "command", command: { name: "replay", ...(view ? { view } : {}) } };
    }
    case "steer":
      return { kind: "command", command: { name: "steer", text: rest } };
    default:
      return { kind: "command", command: { name: head as Exclude<Command["name"], "new" | "sessions" | "switch" | "name" | "replay" | "steer" | "unknown"> } };
  }
}
