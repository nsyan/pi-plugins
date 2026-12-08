/**
 * 卡片构建（纯函数，产出飞书卡片 JSON，schema 1.0）：对照草图 ①–⑫。
 * 按钮统一 value={a:<action>, ...args}，回调路由在 runtime 解 a 字段。
 * ⚠ 实测（log_id 20261207192241…）：schema 2.0 不支持 tag:"action" 容器、markdown 不支持 id 属性；
 *   我们不用 cardkit 打字机（流式=节流 patch 整卡替换），1.0 完全覆盖且按钮用 value 回调最直接。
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
    // action 容器内按钮不宜过多：按 6 个一组分行
    for (let i = 0; i < input.buttons.length; i += 6) {
      elements.push({
        tag: "action",
        actions: input.buttons.slice(i, i + 6).map((b) => ({
          tag: "button",
          text: { tag: "plain_text", content: b.text },
          type: BTN_TYPE[b.type ?? "default"],
          value: { a: b.action, ...(b.args ?? {}) },
          ...(b.disabled ? { disabled: true } : {}),
        })),
      });
    }
  }
  if (input.note) elements.push({ tag: "note", elements: [{ tag: "plain_text", content: input.note }] });
  return {
    schema: "1.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: input.title },
      template: TONE[input.tone ?? "blue"],
    },
    elements,
  };
}

/** 流式卡：1.0 结构（节流 patch 整卡替换推进正文；打字机效果留给 cardkit 升级路径） */
export function buildStreamCard(input: { title: string; tone?: CardTone; initialText: string; stopAction?: string }): object {
  return {
    schema: "1.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: input.title },
      template: TONE[input.tone ?? "blue"],
    },
    elements: [
      { tag: "markdown", content: input.initialText },
      ...(input.stopAction
        ? [{ tag: "action", actions: [{ tag: "button", text: { tag: "plain_text", content: "■ 停止" }, type: "danger", value: { a: input.stopAction } }] }]
        : []),
    ],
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
  elements.push({ tag: "markdown", content: input.markdown });
  if (input.truncated) {
    elements.push({
      tag: "action",
      actions: [{ tag: "button", text: { tag: "plain_text", content: "内容较长，已截断 · 查看完整回复" }, type: "primary", value: { a: "browse", view: "full", last: "1", sid: input.sessionId } }],
    });
  }
  elements.push({ tag: "action", actions: buttons });
  return {
    schema: "1.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: "plain_text", content: input.title }, template: "blue" },
    elements,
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

/** 按钮 → 1.0 button 元素（width:fill 撑满所在 column，保证等宽） */
function toButton(b: Button): object {
  return {
    tag: "button",
    text: { tag: "plain_text", content: b.text },
    type: BTN_TYPE[b.type ?? "default"],
    width: "fill",
    value: { a: b.action, ...(b.args ?? {}) },
    ...(b.disabled ? { disabled: true } : {}),
  };
}

/**
 * 等宽按钮网格：column_set(flex_mode=stretch) + 每列 weight 1 + button width:fill。
 * 2 列是桌面/手机都能接受的密度；文字不带 emoji——emoji 在飞书里渲染成尺寸不一的小图，
 * 是「按钮大小不一样」的主要观感来源。
 */
function buttonGrid(buttons: Button[], perRow = 2): object[] {
  const out: object[] = [];
  for (let i = 0; i < buttons.length; i += perRow) {
    const cols = buttons.slice(i, i + perRow).map((b) => ({
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "center",
      elements: [toButton(b)],
    }));
    while (cols.length < perRow) cols.push({ tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [] });
    out.push({ tag: "column_set", flex_mode: "stretch", horizontal_spacing: "default", columns: cols });
  }
  return out;
}

/** /help（或「菜单」）卡：等宽两列按钮，语义分组（会话 / 生成 / 其它），纯文字无 emoji */
export function buildMenuCard(): object {
  const groups: Array<{ label: string; buttons: Button[] }> = [
    {
      label: "会话",
      buttons: [
        { text: "新建会话", action: "cmd", args: { name: "new" }, type: "primary" },
        { text: "会话列表", action: "cmd", args: { name: "resume" } },
        { text: "查看回放", action: "cmd", args: { name: "browse" } },
        { text: "命名会话", action: "cmd", args: { name: "name" } },
      ],
    },
    {
      label: "生成",
      buttons: [
        { text: "模型 / 思考", action: "cmd", args: { name: "model" } },
        { text: "插话", action: "cmd", args: { name: "steer" } },
        { text: "停止生成", action: "cmd", args: { name: "stop" }, type: "danger" },
        { text: "导出 HTML", action: "cmd", args: { name: "export" } },
      ],
    },
    {
      label: "其它",
      buttons: [{ text: "解除绑定", action: "cmd", args: { name: "forget" } }],
    },
  ];
  const elements: object[] = [];
  for (const g of groups) {
    elements.push({ tag: "markdown", content: `**${g.label}**` });
    elements.push(...buttonGrid(g.buttons));
  }
  elements.push({
    tag: "note",
    elements: [{ tag: "plain_text", content: "命名 / 插话：点击后直接回复内容。/new 路径、/switch #序号 可用文本。" }],
  });
  return {
    schema: "1.0",
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: "Pi 菜单" }, template: "blue" },
    elements,
  };
}

