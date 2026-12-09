/**
 * 入站命令路由（纯函数，可测）：文本 → 命令对象。卡片回调在 runtime 直接分发。
 * 命令清单：/new /sessions /switch /name /model /replay /stop /unbind /steer /export /help
 *
 * 命名原则：**动词/名词必须与用户看到的东西一致**（历史事故：`/resume` 第一步出的是项目列表）。
 *   sessions = 会话列表（选项目 → 选会话）  replay = 只读回放  unbind = 解除绑定
 * 旧名 `/resume` `/browse` `/forget` 保留为别名，老用户和已发出去的卡片不会失效。
 */
export type Command =
  | { name: "new"; path?: string }
  | { name: "sessions"; keyword?: string; scope?: "all" }
  | { name: "switch"; target: string }
  | { name: "name"; value?: string }
  | { name: "model" }
  | { name: "replay"; view?: "chat" | "full" | "thinking" }
  | { name: "stop" }
  | { name: "unbind" }
  | { name: "steer"; text: string }
  | { name: "export" }
  | { name: "help" }
  | { name: "unknown"; raw: string };

export type Parsed = { kind: "command"; command: Command } | { kind: "text"; text: string };

const CMDS = new Set(["new", "sessions", "switch", "name", "model", "replay", "stop", "unbind", "steer", "export", "help"]);

/**
 * 别名 → 规范命令名。三类：中文别名（与卡片中文按钮一一对应）、旧英文名（改名后不失效）。
 * 中文别名只做「用户会怎么叫这件事」，不再背 `/resume` 那种词不达意的历史包袱。
 */
const ALIASES: Record<string, string> = {
  // 旧英文名（0.1.x 的历史命令）
  resume: "sessions",
  browse: "replay",
  forget: "unbind",
  // 会话列表
  项目: "sessions",
  项目列表: "sessions",
  会话: "sessions",
  会话列表: "sessions",
  列表: "sessions",
  恢复: "sessions",
  // 新建
  新建: "new",
  新会话: "new",
  // 回放
  回放: "replay",
  查看: "replay",
  // 其它
  模型: "model",
  思考: "model",
  停止: "stop",
  帮助: "help",
  命令: "help",
  命名: "name",
  改名: "name",
  切换: "switch",
  插话: "steer",
  导出: "export",
  解除绑定: "unbind",
  解绑: "unbind",
  忘掉: "unbind",
};

export function parseInbound(text: string): Parsed {
  const t = text.trim();
  if (!t.startsWith("/")) return { kind: "text", text: t };
  const sp = t.indexOf(" ");
  const rawHead = (sp === -1 ? t : t.slice(0, sp)).slice(1);
  // 先按原文查中文别名，再按小写查（`/RESUME`、`/Resume` 都要能落到别名上）
  const head = ALIASES[rawHead] ?? ALIASES[rawHead.toLowerCase()] ?? rawHead.toLowerCase();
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
      const view = v === "full" || v === "thinking" || v === "chat" ? (v as "chat" | "full" | "thinking") : undefined;
      return { kind: "command", command: { name: "replay", ...(view ? { view } : {}) } };
    }
    case "steer":
      return { kind: "command", command: { name: "steer", text: rest } };
    default:
      return { kind: "command", command: { name: head as Exclude<Command["name"], "new" | "sessions" | "switch" | "name" | "replay" | "steer" | "unknown"> } };
  }
}
