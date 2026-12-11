/**
 * 入站命令路由（纯函数，可测）：文本 → 命令对象。卡片回调在 runtime 直接分发。
 * 命令清单：/new /sessions /project /switch /rename /model /replay /stop /unbind /help /home
 *
 * 命名原则：**一个命令 = 一个英文单词 = 一个明确动作**，单词含义必须等于执行后的效果
 * （历史事故：`/resume` 第一步出的是项目列表，词不达意）。
 *
 * /sessions 与 /project 是**两层、两条命令**：`sessions` 只出会话（跨项目按时间倒序），
 * `project` 只出项目（按组内最新会话排序）。以前 `/sessions` 第一步弹项目列表，
 * 「sessions 出项目」正是同一种词不达意；两层的搜索也各搜自己的字段。
 *
 * ⚠ 不设任何别名（中文、旧英文都不设）：一个命令只有一种写法。
 * 历史教训：中文别名依赖分词（`/菜单` 少打一个字就落到 unknown）；旧英文名别名让
 * 「命令名 = 动作」这条原则失效（`/resume` 到底出的是会话列表还是恢复？）。
 * 改名时**不留兜底**，旧写法直接报未知命令，用户看 /help 就知道新写法。
 */
export type Command =
  | { name: "new"; path?: string }
  | { name: "sessions"; keyword?: string }
  | { name: "project"; keyword?: string }
  | { name: "switch"; target: string }
  | { name: "rename"; value?: string }
  | { name: "model" }
  | { name: "replay" }
  | { name: "stop" }
  | { name: "unbind" }
  | { name: "help" }
  | { name: "home" }
  | { name: "unknown"; raw: string };

export type Parsed = { kind: "command"; command: Command } | { kind: "text"; text: string };

const CMDS = new Set(["new", "sessions", "project", "switch", "rename", "model", "replay", "stop", "unbind", "help", "home"]);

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
    case "sessions":
      // 没有 scope 了：`/sessions` 本身就是「全部项目的最新会话」（默认按会话时间倒序）。
      // 曾经的 `all` 参数与默认态完全等价，等于第二个写法，已删；`/sessions all`
      // 现在按关键词搜「all」，行为可预期。
      return { kind: "command", command: { name: "sessions", ...(rest ? { keyword: rest } : {}) } };
    case "project":
      return { kind: "command", command: { name: "project", ...(rest ? { keyword: rest } : {}) } };
    case "switch":
      return { kind: "command", command: { name: "switch", target: rest } };
    case "rename":
      // 不带名称 → 自动生成标题（runtime 分支）；带名称 → 手动改名
      return { kind: "command", command: { name: "rename", ...(rest ? { value: rest } : {}) } };
    case "replay":
      // 不再有 view 参数：对话/完整两种渲染早就不存在了，多一种写法只是多一个坑
      return { kind: "command", command: { name: "replay" } };
    default:
      return { kind: "command", command: { name: head as Exclude<Command["name"], "new" | "sessions" | "project" | "switch" | "rename" | "replay" | "unknown"> } };
  }
}
