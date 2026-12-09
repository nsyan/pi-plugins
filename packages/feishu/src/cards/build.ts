/**
 * 卡片构建（纯函数，产出飞书卡片 JSON，schema 2.0）：对照设计稿 v3.1 的 ①–⑥。
 * 设计基线：docs/research/2026-12-08-pi-feishu-card-redesign.html
 *
 * 2.0 硬约束（踩过就别改回去）：
 * - elements 必须在 body 下；tag:"action" 容器与 note 组件已废弃，传了会整卡报错（1.0 是静默忽略）。
 * - 按钮回调走 behaviors:[{type:"callback",value}]，不再用 value；回调里 button 取 action.value。
 * - select_static / overflow 的回调值走 action.option（string），路由必须按 action.tag 分支，
 *   否则这两类组件点了静默无响应。
 * - column_set / column 没有边框属性；要描边只能用 interactive_container（behaviors 必填，
 *   但官方明示「容器内有交互组件时优先响应组件」，所以行内按钮不会被容器抢走）。
 * - flex_mode 用 none + weighted：stretch 的语义是「窄屏每列强制 100% 上下堆叠」，
 *   会把 2×2 按钮网格在手机上变成 4 行。
 * - 按钮文字不带 emoji（emoji 在飞书里渲染成尺寸不一的小图，是「按钮大小不一」的主因）；
 *   需要图标用 icon:{tag:"standard_icon",token}，token 必须出自官方图标库（见 ICON，逐个核过）。
 * - 单卡预算 ≤30KB / ≤200 组件（core/constants.ts）。
 */
import {
  CARD_MAX_COMPONENTS,
  DIALOG_SELECT_MAX,
  DIALOG_SELECT_PAGE_SIZE,
  LIST_CARD_CHROME_COMPONENTS,
  PROJECT_ROW_COMPONENTS,
  SESSION_ROW_COMPONENTS,
  listPageSize,
} from "../core/constants.js";

export type CardTone = "blue" | "wathet" | "turq" | "orange" | "red" | "green" | "grey";
export type WidthMode = "default" | "compact" | "fill";

/** 官方「颜色枚举值」里的 text_tag 可选色（标题后缀标签） */
export type TagColor = "neutral" | "blue" | "turquoise" | "lime" | "orange" | "violet" | "indigo" | "wathet" | "green" | "yellow" | "red" | "purple" | "carmine";

export interface TextTag {
  text: string;
  color?: TagColor;
}

export interface Button {
  text: string;
  /** 回调分发用：button 走 action.value.a */
  action: string;
  args?: Record<string, string | number | boolean>;
  type?: "default" | "primary" | "danger";
  /** standard_icon token（官方图标库，见 ICON）；不填就是纯文字按钮 */
  icon?: string;
  /** 已失效按钮（终态卡） */
  disabled?: boolean;
}

/** overflow 选项：只有 text + value，没有 icon 字段 */
export interface OverflowItem {
  text: string;
  /** 回调值，走 action.option（string） */
  value: string;
}

export interface CardInput {
  title: string;
  subtitle?: string;
  tone?: CardTone;
  tags?: TextTag[];
  /** header 前缀图标 token；π 不在官方图标库里，默认不填 */
  icon?: string;
  markdown?: string;
  note?: string;
  buttons?: Button[];
  overflow?: OverflowItem[];
  /** 预构建的 body 元素（放在 markdown 之后、按钮之前） */
  blocks?: object[];
  buttonsPerRow?: number;
  widthMode?: WidthMode;
}

/** 官方图标库 token（https://open.feishu.cn/document/feishu-cards/enumerations-for-icons，逐个核对存在） */
export const ICON = {
  new: "add_outlined",
  list: "list_outlined",
  replay: "history_outlined",
  model: "setting_outlined",
  stop: "stop_outlined",
  name: "edit_outlined",
  steer: "chat_outlined",
  export: "export_outlined",
  unbind: "link_outlined",
  view: "eye_outlined",
  bind: "play_outlined",
  more: "more_outlined",
  retry: "refresh_outlined",
  ok: "check_outlined",
  cancel: "close_outlined",
  warn: "warning_outlined",
} as const;

const TEMPLATE: Record<CardTone, string> = {
  blue: "blue",
  wathet: "wathet",
  turq: "turquoise",
  orange: "orange",
  red: "red",
  green: "green",
  grey: "grey",
};
const BTN_TYPE: Record<NonNullable<Button["type"]>, string> = { default: "default", primary: "primary", danger: "danger" };
/** 语义色块：确认卡用对应色系的 50 号浅底 */
const ACCENT_BG: Record<CardTone, string> = {
  blue: "blue-50",
  wathet: "wathet-50",
  turq: "turquoise-50",
  orange: "orange-50",
  red: "red-50",
  green: "green-50",
  grey: "grey-50",
};

/**
 * 回调 nonce：SDK 对卡片回调按 `(messageId, openId, tag|name|option|value)` 去重 12 小时
 * （node-sdk lib/index.js cardActionId + DEFAULT_DEDUP.ttl）。同一张卡上的同名按钮
 * ——「上一页」「返回项目」、重复点同一个项目行、重选同一个模型——第二次点会被**静默丢弃**。
 * 每次构建换一个 n 就能绕开，路由仍只看 a/args。
 */
let cbSeq = 0;
function cbNonce(): string {
  cbSeq += 1;
  return String(cbSeq);
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---------------- 基础元素 ----------------

/** 普通文本（2.0 的 div + plain_text）；notation + grey 是官方给出的 note 替代方案 */
function plainText(content: string, opts: { size?: string; color?: string } = {}): object {
  return {
    tag: "div",
    text: {
      tag: "plain_text",
      content,
      ...(opts.size ? { text_size: opts.size } : {}),
      ...(opts.color ? { text_color: opts.color } : {}),
    },
  };
}

/** 辅助说明（原 note 组件的位置） */
function noteText(content: string): object {
  return plainText(content, { size: "notation", color: "grey" });
}

function markdown(content: string, opts: { size?: string } = {}): object {
  return { tag: "markdown", content, ...(opts.size ? { text_size: opts.size } : {}) };
}

function textTag(t: TextTag): object {
  return { tag: "text_tag", text: { tag: "plain_text", content: t.text }, color: t.color ?? "neutral" };
}

/** 按钮 → 2.0 button（behaviors 回传；图标走 standard_icon） */
function toButton(b: Button, width: "fill" | "default" = "fill"): object {
  return {
    tag: "button",
    text: { tag: "plain_text", content: b.text },
    type: BTN_TYPE[b.type ?? "default"],
    width,
    ...(b.icon ? { icon: { tag: "standard_icon", token: b.icon } } : {}),
    ...(b.disabled ? { disabled: true } : {}),
    behaviors: [{ type: "callback", value: { a: b.action, ...(b.args ?? {}), n: cbNonce() } }],
  };
}

function column(elements: object[], opts: { width?: "weighted" | "auto"; weight?: number; bg?: string; padding?: string } = {}): object {
  return {
    tag: "column",
    width: opts.width ?? "weighted",
    ...(opts.width === "auto" ? {} : { weight: opts.weight ?? 1 }),
    vertical_align: "center",
    ...(opts.bg ? { background_style: opts.bg } : {}),
    ...(opts.padding ? { padding: opts.padding } : {}),
    elements,
  };
}

/**
 * 等宽按钮网格：column_set(none) + 列 weighted + 按钮 width:fill。
 * 用 none 不用 stretch：stretch 在窄屏把每列拉成 100%，2×2 会变成 4 行。
 * 单按钮直接整行（停止生成这类唯一主操作用整行更清楚）。
 */
export function buttonGrid(buttons: Button[], perRow = 2): object[] {
  if (buttons.length === 0) return [];
  if (buttons.length === 1) return [toButton(buttons[0])];
  const out: object[] = [];
  for (let i = 0; i < buttons.length; i += perRow) {
    const slice = buttons.slice(i, i + perRow);
    const cols = slice.map((b) => column([toButton(b)], { width: "weighted", weight: 1 }));
    // 补空列，避免最后一行单个按钮被拉成整行
    while (cols.length < perRow) cols.push(column([], { width: "weighted", weight: 1 }));
    out.push({ tag: "column_set", flex_mode: "none", columns: cols });
  }
  return out;
}

/** 折叠按钮组（次要操作 >3 个时用）；回调值在 action.option */
function overflowButton(items: OverflowItem[], label = "更多"): object {
  return {
    tag: "overflow",
    width: "fill",
    options: items.map((it) => ({ text: { tag: "plain_text", content: it.text }, value: it.value })),
    behaviors: [{ type: "callback", value: { a: "overflow_menu", n: cbNonce() } }],
  };
}

/** 语义色块（确认卡的 SQL / 危险命令区） */
function accentBlock(tone: CardTone, content: string): object {
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [column([markdown(content)], { width: "weighted", weight: 1, bg: ACCENT_BG[tone], padding: "10px 12px 10px 12px" })],
  };
}

/** 卡片外壳：2.0 的 schema/config/header/body 四段 */
function cardShell(input: {
  title: string;
  subtitle?: string;
  tone?: CardTone;
  tags?: TextTag[];
  icon?: string;
  widthMode?: WidthMode;
  elements: object[];
}): object {
  return {
    schema: "2.0",
    config: { width_mode: input.widthMode ?? "default", update_multi: true },
    header: {
      title: { tag: "plain_text", content: input.title },
      ...(input.subtitle ? { subtitle: { tag: "plain_text", content: input.subtitle } } : {}),
      ...(input.tags?.length ? { text_tag_list: input.tags.slice(0, 3).map(textTag) } : {}),
      ...(input.icon ? { icon: { tag: "standard_icon", token: input.icon } } : {}),
      template: TEMPLATE[input.tone ?? "blue"],
    },
    body: { elements: input.elements },
  };
}

/** 通用卡片（未授权 / 已切换 / 回放 / 分叉 等） */
export function buildCard(input: CardInput): object {
  const elements: object[] = [];
  if (input.markdown) elements.push(markdown(input.markdown));
  if (input.blocks?.length) elements.push(...input.blocks);
  if (input.buttons?.length) elements.push(...buttonGrid(input.buttons, input.buttonsPerRow ?? 2));
  if (input.overflow?.length) elements.push(overflowButton(input.overflow));
  if (input.note) elements.push(noteText(input.note));
  return cardShell({
    title: input.title,
    subtitle: input.subtitle,
    tone: input.tone,
    tags: input.tags,
    icon: input.icon,
    widthMode: input.widthMode,
    elements,
  });
}

// ---------------- ① 首页卡（/home） ----------------

export interface HomeState {
  /** 项目名（cwd 的 basename） */
  project?: string;
  sessionName?: string;
  model?: string;
  bound: boolean;
  streaming?: boolean;
}

/** 首页的次要动作（overflow）。命名 / 插话 / 停止 / 解绑 —— 都是「对当前会话做的事」。 */
export const HOME_OVERFLOW: OverflowItem[] = [
  { text: "命名会话", value: "cmd:name" },
  { text: "插话", value: "cmd:steer" },
  { text: "停止生成", value: "cmd:stop" },
  { text: "解除绑定", value: "cmd:unbind" },
];

/**
 * /help 卡：纯文字命令清单（不是按钮面板）。
 * `/home` → buildHomeCard（状态 + 快捷入口 + 最近项目）；`/help` → 这张清单。
 * 术语与 README「在飞书里怎么用」表逐条对齐。
 */
export function buildHelpCard(): object {
  const sections: Array<{ label: string; lines: string[] }> = [
    {
      label: "会话",
      lines: [
        "`/new [路径]` 新建会话并绑定到这个单聊",
        "`/sessions` 会话列表（先选项目，再选会话）",
        "`/sessions 关键词` 跨项目搜会话名 / 首条消息 / 项目路径（直接出命中列表）",
        "`/sessions all` 跨项目的最近会话",
        "`/switch 名称` 或 `/switch #序号` 切换到某个会话",
        "`/name 名称` 给当前会话命名",
      ],
    },
    {
      label: "生成",
      lines: [
        "`/model` 切模型（推理档位请在终端用 /thinking）",
        "`/stop` 停止当前生成",
        "`/steer 文本` 插话（本轮中途插入，不排队）",
        "`/replay [chat|full]` 只读回放当前会话",
      ],
    },
    {
      label: "其它",
      lines: [
        "`/unbind` 解除绑定（不动会话文件）",
        "`/home` 首页：当前会话状态 + 快捷入口 + 最近项目",
        "`/help` 这张命令清单",
      ],
    },
  ];
  const elements: object[] = [];
  for (const s of sections) {
    elements.push(markdown(`**${s.label}**\n${s.lines.join("\n")}`));
  }
  elements.push(noteText("直接发文字就是对话；斜杠开头的才当命令。一个命令只有一种写法，没有别名。"));
  return cardShell({ title: "Pi 命令清单", subtitle: "斜杠命令与快捷词", elements });
}

export function buildHomeCard(state?: HomeState, projects?: { rows: ProjectRow[]; total: number }): object {
  const bound = state?.bound ?? false;
  const project = state?.project ?? "pi";
  const status = state?.streaming ? "处理中" : bound ? "已绑定" : "未绑定";
  const current = bound
    ? `**当前会话**：${esc(state?.sessionName ?? "（未命名）")}${state?.model ? ` · **模型**：\`${esc(state.model)}\`` : ""}`
    : "**当前会话**：未绑定 · `/new` 新建，`/sessions` 选会话";
  const buttons: Button[] = [
    { text: "新建会话", action: "cmd", args: { name: "new" }, type: "primary", icon: ICON.new },
    { text: "会话列表", action: "cmd", args: { name: "sessions" }, icon: ICON.list },
  ];
  return cardShell({
    title: "Pi 首页",
    subtitle: `${project} · ${status}`,
    tags: bound ? [{ text: state?.streaming ? "处理中" : "在线", color: state?.streaming ? "yellow" : "green" }] : [{ text: "未绑定", color: "neutral" }],
    elements: [
      markdown(current),
      ...buttonGrid(buttons, 2),
      overflowButton(HOME_OVERFLOW),
      ...(projects?.rows.length
        ? [
            markdown(`**最近项目**（共 ${projects.total} 个）· 点一行进入该项目的会话列表`),
            ...projects.rows.map((r) => projectRow(r)),
          ]
        : []),
      noteText("命名 / 插话点击后直接回复内容即可。完整命令清单发 /help。"),
    ],
  });
}

// ---------------- ② 会话列表卡（两级：项目 → 会话） ----------------

/**
 * 两级导航（对齐 pi-web 的「按项目分组」心智）：
 *   ① 项目列表卡 buildProjectListCard：项目名 + 会话数 + 最近活跃 + 绑定中标记，20 项/页
 *   ② 会话列表卡 buildResumeCard：该项目的会话，20 条/页
 * 不再用 select_static 装项目：实测本机 46 个项目 +「全部」= 47 个选项，
 * 而 select_static 在第三方实现里约 50 个选项即失败（官方无硬上限但不可赌）。
 * 顶部保留「最近」虚拟项目（跨项目按 mtime 取前 N）：覆盖「接上刚才那条」的高频场景。
 */

export interface ProjectRow {
  /** p:<cwd>，直接作为回调值 */
  value: string;
  name: string;
  /** 「12 个会话 · 今天 14:06」这类一行摘要 */
  meta: string;
  /** 当前绑定的会话就在这个项目里 */
  bound: boolean;
}

export interface ProjectListCardInput {
  rows: ProjectRow[];
  page: number;
  pages: number;
  /** 项目总数（含「最近」，不含时传 rows 对应的全量项目数） */
  totalProjects: number;
  /** 全部会话数（「最近」那一行的计数） */
  totalSessions: number;
  keyword?: string;
  bindingName?: string;
}

/** 项目行：整行点击 = 进入该项目的会话列表；行内「进入」按钮同指一个动作。
 *  kw 必须随行带下去：否则 `/sessions 关键词` 点进项目后搜索就丢了（曾经就是这样丢的）。 */
function projectRow(row: ProjectRow, kw?: string): object {
  const carried: Record<string, string> = kw ? { kw } : {};
  return {
    tag: "interactive_container",
    has_border: true,
    border_color: row.bound ? "grey" : "blue-100",
    background_style: row.bound ? "white" : "blue-50",
    corner_radius: "8px",
    padding: "8px 12px 8px 12px",
    margin: "0px 0px 8px 0px",
    behaviors: [{ type: "callback", value: { a: "sessions_project", cwd: row.value, ...carried, n: cbNonce() } }],
    elements: [
      {
        tag: "column_set",
        flex_mode: "none",
        columns: [
          column([markdown(`**${esc(row.name)}**`), noteText(row.meta)], { width: "weighted", weight: 1 }),
          column(
            row.bound
              ? [noteText("绑定中")]
              : [toButton({ text: "进入", action: "sessions_project", args: { cwd: row.value, ...carried }, type: "primary", icon: ICON.list }, "default")],
            { width: "auto" },
          ),
        ],
      },
    ],
  };
}

export function buildProjectListCard(input: ProjectListCardInput): object {
  const elements: object[] = [];
  if (input.keyword) elements.push(noteText(`关键词「${input.keyword}」：只列出命中的项目，点进去看命中会话`));
  elements.push(...input.rows.map((r) => projectRow(r, input.keyword)));

  const pageButtons: Button[] = [];
  const kw = input.keyword ?? "";
  if (input.page > 0) pageButtons.push({ text: "上一页", action: "sessions_projects", args: { page: input.page - 1, kw } });
  if (input.page < input.pages - 1) pageButtons.push({ text: "下一页", action: "sessions_projects", args: { page: input.page + 1, kw } });
  elements.push(...buttonGrid(pageButtons, 2));
  elements.push(noteText("整行点击 = 进入项目 · 关键词搜索用 /sessions 关键词（跨项目直接出命中）"));

  return cardShell({
    title: "会话列表 · 选择项目",
    subtitle: `${input.totalProjects} 个项目 · ${input.totalSessions} 个会话`,
    tags: input.bindingName ? [{ text: `绑定中：${input.bindingName}`, color: "blue" }] : undefined,
    elements,
  });
}

export interface ResumeRow {
  id: string;
  path: string;
  title: string;
  meta: string;
  bound: boolean;
  /** 时间分桶标签（今天/昨天/本周/…）；同一标签只在首次出现时插一条分段头 */
  group?: string;
}

export interface ResumeCardInput {
  /** header 副标题里的项目名 */
  projectLabel: string;
  /** 该项目的 cwd（p:__all__ 表示「最近」跨项目视图）；翻页与返回按钮原样带回 */
  projectValue: string;
  total: number;
  rows: ResumeRow[];
  page: number;
  pages: number;
  keyword?: string;
  bindingName?: string;
}

/**
 * 会话行：**单行紧凑布局**（标题 + 时间挤在同一行，右侧一个动作按钮）。
 * 以前是「标题一行 + 元信息一行」，每行 10 个组件、17 行/页；改成单行后
 * 标题与 meta 合并进一个 markdown 块，组件数降到 8，24 行/页，手机上好扫。
 * 条数/分支/压缩数不再进列表（进回放看），列表只回答「哪个会话、什么时候」。
 */
function resumeRow(row: ResumeRow): object {
  return {
    tag: "interactive_container",
    has_border: true,
    border_color: row.bound ? "grey" : "blue-100",
    background_style: row.bound ? "white" : "blue-50",
    corner_radius: "8px",
    padding: "6px 12px 6px 12px",
    margin: "0px 0px 6px 0px",
    // 整行 = 只读回放；行内「继续」按钮优先响应，不会被容器抢走
    behaviors: [{ type: "callback", value: { a: "replay", sid: row.id, path: row.path, n: cbNonce() } }],
    elements: [
      {
        tag: "column_set",
        flex_mode: "none",
        vertical_align: "center",
        columns: [
          // 标题 + 时间同一个 markdown：省一个组件，且窄屏会自动折行而不是被截断
          column([markdown(`**${esc(row.title)}**${row.meta ? `  <font color='grey'>${esc(row.meta)}</font>` : ""}`)], { width: "weighted", weight: 1 }),
          column(
            row.bound
              ? [noteText("绑定中")]
              : [toButton({ text: "继续", action: "open", args: { path: row.path }, type: "primary", icon: ICON.bind }, "default")],
            { width: "auto" },
          ),
        ],
      },
    ],
  };
}

export function buildResumeCard(input: ResumeCardInput): object {
  // 时间分段：长列表（205 个会话）靠「今天/昨天/本周」分段才扫得动，
  // 比一长串按 mtime 排的平铺列表好定位。分段头只在标签变化时插一次。
  const elements: object[] = [];
  let lastGroup: string | undefined;
  for (const r of input.rows) {
    if (r.group && r.group !== lastGroup) {
      elements.push(noteText(`── ${r.group} ──`));
      lastGroup = r.group;
    }
    elements.push(resumeRow(r));
  }

  const pageButtons: Button[] = [];
  const kw = input.keyword ?? "";
  const cwd = input.projectValue;
  if (input.page > 0) pageButtons.push({ text: "上一页", action: "sessions_page", args: { page: input.page - 1, kw, cwd } });
  if (input.page < input.pages - 1) pageButtons.push({ text: "下一页", action: "sessions_page", args: { page: input.page + 1, kw, cwd } });
  pageButtons.push({ text: "返回项目", action: "sessions_projects", args: { page: 0, kw: "" } });
  elements.push(...buttonGrid(pageButtons, 2));
  elements.push(noteText("整行点击 = 只读回放 · 「继续」= 接着这个会话聊 · 「返回项目」回上一级"));

  return cardShell({
    title: "会话列表",
    subtitle: `${input.projectLabel} · ${input.total} 个`,
    tags: input.bindingName ? [{ text: `绑定中：${input.bindingName}`, color: "blue" }] : undefined,
    elements,
  });
}

// ---------------- ③ 模型卡 ----------------

export interface ModelCardInput {
  /** provider/id 列表 */
  models: string[];
  currentModel?: string;
  bound: boolean;
}

/**
 * 下拉单选。`initialValue` 必须是某个 option 的 **value**（官方字段说明：初始选中的
 * 选项值，须在 options 内）——传 label 不会报错，只是永远显示「请选择」。
 */
function selectOf(items: Array<{ label: string; value: string }>, initialValue: string | undefined, action: string): object {
  const has = initialValue !== undefined && items.some((i) => i.value === initialValue);
  return {
    tag: "select_static",
    width: "fill",
    ...(has ? { initial_option: initialValue } : { placeholder: { tag: "plain_text", content: "请选择" } }),
    options: items.map((i) => ({ text: { tag: "plain_text", content: i.label }, value: i.value })),
    behaviors: [{ type: "callback", value: { a: action, n: cbNonce() } }],
  };
}

/**
 * 模型卡：只切模型。
 * 推理档位（thinking level）已从飞书侧移除——它不是飞书场景里会调的东西，
 * 一个下拉换一个下拉不值；要改档位请在终端 /thinking。
 */
export function buildModelCard(input: ModelCardInput): object {
  const modelItems = input.models.map((m) => ({ label: m, value: `m:${m}` }));
  const currentModelValue = input.currentModel ? `m:${input.currentModel}` : undefined;
  const elements: object[] = [noteText("模型"), selectOf(modelItems, currentModelValue, "model_pick")];
  if (!input.bound) elements.push(noteText("当前没有绑定会话：先 /new 新建，或 /sessions 从会话列表选一个。"));
  elements.push(noteText("选择即生效：写入会话原生条目，回放显示横幅。推理档位请在终端用 /thinking 调。"));
  return cardShell({
    title: "模型",
    subtitle: `当前：${input.currentModel ?? "-"}`,
    tags: [{ text: "下一轮生效", color: "blue" }],
    elements,
  });
}

// ---------------- ④ 消息三态 ----------------

/** 处理中：patch 整卡替换推进正文；停止 = 全宽红色按钮 */
export function buildProcessingCard(input: { title?: string; subtitle?: string; text: string; stopAction?: string }): object {
  const elements: object[] = [markdown(input.text || "…")];
  if (input.stopAction) elements.push(toButton({ text: "停止生成", action: input.stopAction, type: "danger", icon: ICON.stop }));
  return cardShell({
    title: input.title ?? "Pi",
    subtitle: input.subtitle,
    tags: [{ text: "处理中", color: "blue" }],
    elements,
  });
}

/** 排队中：followUp 可视化；首版只做「清空排队」（SDK 没有撤回单条的 API） */
export function buildQueuedCard(input: { title?: string; subtitle?: string; text: string; position: number; clearAction: string }): object {
  return cardShell({
    title: input.title ?? "Pi",
    subtitle: input.subtitle,
    tone: "orange",
    tags: [{ text: `排队中 · 第 ${input.position} 条`, color: "yellow" }],
    elements: [
      markdown(`${esc(input.text)} <font color='grey'>— 上一轮结束后自动发送</font>`),
      toButton({ text: "清空排队", action: input.clearAction, type: "default" }),
      noteText("清空会连同「插话」一起清（pi SDK 的 clearQueue 是全量清空）。"),
    ],
  });
}

/** 已完成：正文 + 3 个操作 + overflow 收纳次要操作 */
export function buildCompletedCard(input: {
  title?: string;
  subtitle?: string;
  markdown: string;
  toolLines?: string[];
  sessionId: string;
  truncated?: boolean;
  overflow?: OverflowItem[];
}): object {
  const elements: object[] = [];
  if (input.toolLines?.length) elements.push(markdown(input.toolLines.map((l) => `- ${esc(l)}`).join("\n"), { size: "notation" }));
  elements.push(markdown(input.markdown));
  if (input.truncated) {
    elements.push(toButton({ text: "内容较长，已截断 · 查看完整回复", action: "replay", args: { view: "full", last: 1, sid: input.sessionId }, type: "primary" }));
  }
  elements.push(
    ...buttonGrid(
      [
        // 只留「回放」。「继续」只是把字面量「继续」当一条用户消息发出去（等于替用户说话，
        // 语义上就不对）；「从这里重试」= 分叉，它在回放页里已有入口，不必在每张回答卡上重复。
        { text: "回放", action: "replay", args: { view: "full", last: 1, sid: input.sessionId } },
      ],
      1,
    ),
  );
  if (input.overflow?.length) elements.push(overflowButton(input.overflow));
  return cardShell({
    title: input.title ?? "Pi",
    subtitle: input.subtitle,
    tone: "green",
    tags: [{ text: "已完成", color: "green" }],
    elements,
  });
}

/** 已完成卡的 overflow（次要操作） */
export const COMPLETED_OVERFLOW: OverflowItem[] = [
  { text: "命名会话", value: "cmd:name" },
  { text: "解除绑定", value: "cmd:unbind" },
];

// ---------------- ⑤ 确认卡 / 对话框 ----------------

/** 对话框卡（P0-A）：confirm/select/input；select >20 项分页。
 *  confirm 的二次确认是「卡内第二段」而不是 button.confirm：官方字段说明写明
 *  confirm 仅在「包含提交属性的按钮」（表单内 submit）上生效，普通回调按钮配了不弹。
 *  所以「执行」先 patch 成 stage:"confirm" 的卡，再点一次才真的 resolve。
 */
export function buildDialogCard(input: {
  dialogId: string;
  kind: "confirm" | "select" | "input";
  title: string;
  markdown?: string;
  options?: string[];
  page?: number;
  /** confirm 专用：ask=首次询问，confirm=二次确认 */
  stage?: "ask" | "confirm";
}): object {
  const id = input.dialogId;
  if (input.kind === "confirm") {
    const second = input.stage === "confirm";
    return cardShell({
      title: `${second ? "再确认一次" : "需要确认"} · ${input.title}`,
      tone: "red",
      tags: [{ text: second ? "二次确认" : "写操作", color: "red" }],
      elements: [
        ...(input.markdown ? [accentBlock("red", input.markdown)] : []),
        ...(second ? [markdown("**确认立即执行？** 该操作会修改数据，确认后不可撤销。")] : []),
        ...buttonGrid(
          second
            ? [
                { text: "确认执行", action: "dialog_ok2", args: { id }, type: "danger", icon: ICON.ok },
                { text: "返回", action: "dialog_back", args: { id }, icon: ICON.cancel },
              ]
            : [
                { text: "执行", action: "dialog_ok", args: { id }, type: "danger", icon: ICON.ok },
                { text: "取消", action: "dialog_cancel", args: { id }, icon: ICON.cancel },
              ],
          2,
        ),
        noteText(second ? "仅 owner 可操作 · 点「确认执行」立即生效。" : "仅 owner 可操作 · 10 分钟无操作按取消处理 · 点「执行」后需再确认一次。"),
      ],
    });
  }
  if (input.kind === "input") {
    return cardShell({
      title: `请输入 · ${input.title}`,
      tone: "orange",
      elements: [
        markdown(input.markdown ?? "直接回复一条文本即作为答案；点「取消」放弃。"),
        ...buttonGrid([{ text: "取消", action: "dialog_cancel", args: { id }, icon: ICON.cancel }], 2),
        noteText("仅 owner 可操作 · 直接回复文本即作答。"),
      ],
    });
  }
  // select：分页；超过 DIALOG_SELECT_MAX 直接截断（200 个选项的卡片会撞飞书 30KB/200 组件上限）
  const rawOptions = input.options ?? [];
  const all = rawOptions.slice(0, DIALOG_SELECT_MAX);
  const overflow = rawOptions.length - all.length;
  const page = input.page ?? 0;
  const start = page * DIALOG_SELECT_PAGE_SIZE;
  const slice = all.slice(start, start + DIALOG_SELECT_PAGE_SIZE);
  const buttons: Button[] = slice.map((opt, i) => ({ text: truncateLabel(opt, 30), action: "dialog_select", args: { id, idx: start + i } }));
  const pages = Math.ceil(all.length / DIALOG_SELECT_PAGE_SIZE);
  if (pages > 1) {
    if (page > 0) buttons.unshift({ text: "上一页", action: "dialog_page", args: { id, page: page - 1 } });
    if (page < pages - 1) buttons.push({ text: "下一页", action: "dialog_page", args: { id, page: page + 1 } });
  }
  buttons.push({ text: "取消", action: "dialog_cancel", args: { id }, icon: ICON.cancel });
  return cardShell({
    title: `请选择 · ${input.title}`,
    subtitle: pages > 1 ? `第 ${page + 1} / ${pages} 页 · 共 ${all.length} 项` : `共 ${all.length} 项`,
    tone: "orange",
    elements: [...buttonGrid(buttons, 2), noteText(overflow > 0 ? `仅 owner 可操作 · 选项过多，已只显示前 ${all.length} 项（共 ${rawOptions.length} 项）` : "仅 owner 可操作。")],
  });
}

function truncateLabel(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ---------------- 占用卡 ----------------

/** 会话被占用：只读出口 + （有暂存文本时）「重发这条」 */
export function buildBusyCard(input: { reason: string; owner?: string; preview?: string; resendAction?: string; hint?: string; canTakeover?: boolean }): object {
  const elements: object[] = [];
  if (input.preview) elements.push(markdown(`「${esc(input.preview)}」 <font color='grey'>— 这条消息还没有发出</font>`));
  else elements.push(markdown(esc(input.reason)));
  const buttons: Button[] = [{ text: "只读查看", action: "replay", icon: ICON.view }];
  // 「接管」= 明确要求把会话从别的运行时抢过来（电脑上跑着、人走了、手机接着聊）
  if (input.resendAction) buttons.push({ text: "接管并发送", action: input.resendAction, type: "primary", icon: ICON.retry });
  elements.push(...buttonGrid(buttons, 2));
  // hint 由调用方按真实占用者（pi-web / 终端 / 另一个 daemon）给，不能一律写「终端 /exit」
  elements.push(noteText(input.hint || "等占用释放后再发；暂存文本 30 分钟内有效。"));
  if (input.canTakeover) elements.push(noteText("接管后那边（pi-web / 终端）的上下文会失步，但会话文件是同一份，不影响继续聊。"));
  return cardShell({
    title: "会话在别处使用中",
    subtitle: input.owner,
    tone: "red",
    tags: [{ text: "占用中", color: "red" }],
    elements,
  });
}

/** 数一张卡片里所有带 tag 的节点（与飞书 200 组件上限同口径，测试与自检共用）。 */
export function countCardComponents(card: unknown): number {
  let n = 0;
  const walk = (x: any) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== "object") return;
    if (typeof x.tag === "string") n++;
    Object.values(x).forEach(walk);
  };
  walk(card);
  return n;
}

/**
 * 发出前的最后一道闸：飞书对「组件数 > 200」是**硬拒**（230099 / 11310 element exceeds the limit），
 * 而且是在 patch/send 之后才失败 —— 用户侧表现就是「点了没反应」，日志里才有 400。
 * 所以列表卡这类行数可变的卡片，构建完必须自检；超了宁可截断也不能让整张卡发不出去。
 */
export function trimToComponentBudget<T extends { tag?: string; elements?: object[] }>(card: T, budget = CARD_MAX_COMPONENTS): T {
  // 行级元素是 interactive_container：从尾部整行删，直到回到预算内（绝不删半行）
  while (countCardComponents(card) > budget) {
    const els = card.elements ?? (card as any).body?.elements;
    if (!Array.isArray(els) || els.length === 0) break;
    let idx = -1;
    for (let i = els.length - 1; i >= 0; i--) {
      if ((els[i] as any).tag === "interactive_container") { idx = i; break; }
    }
    if (idx < 0) break;
    els.splice(idx, 1);
  }
  return card;
}
