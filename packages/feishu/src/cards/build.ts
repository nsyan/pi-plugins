/**
 * 卡片构建（纯函数，产出飞书 CardKit 2.0 JSON）：对照草图 ①–⑫。
 * 按钮统一 value={a:<action>, ...args}，回调路由在 runtime 解 a 字段。
 * 预算：卡片 ≤30KB/200 组件（constants）；分页按 REPLAY_PAGE_BUDGET_BYTES。
 */

export interface Button {
  text: string;
  action: string;
  args?: Record<string, string | number | boolean>;
  type?: "default" | "primary" | "danger";
  /** 已失效按钮（终态卡） */
  disabled?: boolean;
}

export type CardTone = "blue" | "wathet" | "turq" | "orange" | "red" | "green" | "grey";

interface CardInput {
  title: string;
  subtitle?: string;
  tone?: CardTone;
  markdown?: string;
  buttons?: Button[];
  note?: string;
}

const TONE: Record<CardTone, string> = {
  blue: "blue",
  wathet: "wathet",
  turq: "turquoise",
  orange: "orange",
  red: "red",
  green: "green",
  grey: "grey",
};
const BTN_TYPE: Record<NonNullable<Button["type"]>, string> = { default: "default", primary: "primary", danger: "danger" };

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 普通卡片（非流式） */
export function buildCard(input: CardInput): object {
  const elements: object[] = [];
  if (input.markdown) elements.push({ tag: "markdown", content: input.markdown });
  if (input.buttons?.length) {
    elements.push({
      tag: "action",
      actions: input.buttons.map((b) => ({
        tag: "button",
        text: { tag: "plain_text", content: b.text },
        type: BTN_TYPE[b.type ?? "default"],
        width: "default",
        value: { a: b.action, ...(b.args ?? {}) },
        ...(b.disabled ? { disabled: true } : {}),
      })),
    });
  }
  if (input.note) elements.push({ tag: "note", elements: [{ tag: "plain_text", content: input.note }] });
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: input.title },
      template: TONE[input.tone ?? "blue"],
      ...(input.subtitle ? { subtitle: { tag: "plain_text", content: input.subtitle } } : {}),
    },
    body: { elements },
  };
}

/** 流式卡片初始态：仅 header + markdown_1 + 「停止」按钮（流式期间不能靠回调响应更新卡片，但按钮可下发） */
export function buildStreamCard(input: { title: string; tone?: CardTone; initialText: string; stopAction?: string }): object {
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true, streaming_mode: true, summary: { content: "生成中…" } },
    header: {
      title: { tag: "plain_text", content: input.title },
      template: TONE[input.tone ?? "blue"],
      subtitle: { tag: "plain_text", content: "正在生成…" },
    },
    body: {
      elements: [
        { tag: "markdown", content: input.initialText, id: "markdown_1" },
        ...(input.stopAction
          ? [{ tag: "action", actions: [{ tag: "button", text: { tag: "plain_text", content: "■ 停止" }, type: "danger", width: "default", value: { a: input.stopAction } }] }]
          : []),
      ],
    },
  };
}

/** 流式卡终态：关流式 + 工具行 + 按钮「继续/查看完整过程/从这里重试」 */
export function buildFinalCard(input: { title: string; markdown: string; toolLines?: string[]; sessionId: string; truncated?: boolean }): object {
  const buttons: object[] = [
    { tag: "button", text: { tag: "plain_text", content: "继续" }, type: "primary", width: "default", value: { a: "text", text: "继续" } },
    { tag: "button", text: { tag: "plain_text", content: "查看完整过程" }, type: "default", width: "default", value: { a: "browse", view: "full", last: "1", sid: input.sessionId } },
    { tag: "button", text: { tag: "plain_text", content: "从这里重试" }, type: "default", width: "default", value: { a: "fork_last", sid: input.sessionId } },
  ];
  const elements: object[] = [];
  if (input.toolLines?.length) {
    elements.push({ tag: "markdown", content: input.toolLines.map((l) => `- ${l}`).join("\n") });
  }
  elements.push({ tag: "markdown", content: input.markdown, id: "markdown_1" });
  if (input.truncated) {
    elements.push({
      tag: "action",
      actions: [{ tag: "button", text: { tag: "plain_text", content: "内容较长，已截断 · 查看完整回复" }, type: "primary", width: "default", value: { a: "browse", view: "full", last: "1", sid: input.sessionId } }],
    });
  }
  elements.push({ tag: "action", actions: buttons });
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true, streaming_mode: false, summary: { content: "已完成" } },
    header: { title: { tag: "plain_text", content: input.title }, template: "blue", subtitle: { tag: "plain_text", content: "已完成" } },
    body: { elements },
  };
}

/** 对话框卡（P0-A）：confirm/select/input；select >20 项分页 */
import { DIALOG_SELECT_PAGE_SIZE } from "../core/constants.js";

export function buildDialogCard(input: { dialogId: string; kind: "confirm" | "select" | "input"; title: string; markdown?: string; options?: string[]; page?: number }): object {
  const id = input.dialogId;
  if (input.kind === "confirm") {
    return buildCard({
      title: `需要确认 · ${input.title}`,
      tone: "orange",
      markdown: input.markdown,
      buttons: [
        { text: "确认", action: "dialog_ok", args: { id }, type: "primary" },
        { text: "取消", action: "dialog_cancel", args: { id } },
      ],
      note: "仅 owner 可操作；10 分钟无操作按取消处理。",
    });
  }
  if (input.kind === "input") {
    return buildCard({
      title: `请输入 · ${input.title}`,
      tone: "orange",
      markdown: input.markdown ?? "直接回复一条文本即作为答案；点「取消」放弃。",
      buttons: [{ text: "取消", action: "dialog_cancel", args: { id } }],
      note: "仅 owner 可操作；直接回复文本即作答。",
    });
  }
  // select：分页
  const all = input.options ?? [];
  const page = input.page ?? 0;
  const start = page * DIALOG_SELECT_PAGE_SIZE;
  const slice = all.slice(start, start + DIALOG_SELECT_PAGE_SIZE);
  const buttons: Button[] = slice.map((opt, i) => ({
    text: truncateLabel(opt, 30),
    action: "dialog_select",
    args: { id, idx: start + i },
  }));
  const pages = Math.ceil(all.length / DIALOG_SELECT_PAGE_SIZE);
  if (pages > 1) {
    if (page > 0) buttons.unshift({ text: "‹ 上一页", action: "dialog_page", args: { id, page: page - 1 } });
    if (page < pages - 1) buttons.push({ text: "下一页 ›", action: "dialog_page", args: { id, page: page + 1 } });
  }
  buttons.push({ text: "取消", action: "dialog_cancel", args: { id } });
  return buildCard({
    title: `请选择 · ${input.title}`,
    tone: "orange",
    markdown: pages > 1 ? `第 ${page + 1} / ${pages} 页，共 ${all.length} 项` : `共 ${all.length} 项`,
    buttons,
    note: "仅 owner 可操作。",
  });
}

function truncateLabel(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 会话列表行（/resume） */
export function sessionRowMarkdown(title: string, meta: string): string {
  return `**${esc(title)}**  \n${esc(meta)}`;
}

export const HELP_MARKDOWN = [
  "**Pi 命令**",
  "- `/new [路径]` 新建会话（默认项目取自配置）",
  "- `/resume [all] [关键词]` 恢复会话：分页列表 + 搜索",
  "- `/switch 名称 或 #序号` 切换绑定会话",
  "- `/name 名称` 给会话命名",
  "- `/model` 切换模型 / 思考强度",
  "- `/browse [chat|full|thinking]` 只读回放",
  "- `/stop` 停止当前生成",
  "- `/forget` 解除绑定（不动会话文件）",
  "- `/steer 文本`（P1）插话",
  "- `/export`（P1）导出 HTML",
].join("\n");
