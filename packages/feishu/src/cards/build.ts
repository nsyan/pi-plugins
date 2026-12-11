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
import { Buffer } from "node:buffer";
import {
  CARD_MAX_COMPONENTS,
  DIALOG_SELECT_MAX,
  DIALOG_SELECT_PAGE_SIZE,
} from "../core/constants.js";
import { encodeScope } from "../core/session-index.js";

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
  /** 已失效按钮（终态卡、或「绑定中」这种不可点状态） */
  disabled?: boolean;
  /** 尺寸：tiny / small / medium(默认) / large。行内动作按钮用 small（移动端 28px，large 是 48px）：行高由按钮决定，列表要矮 */
  size?: "tiny" | "small" | "medium" | "large";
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
  replay: "history_outlined",
  model: "setting_outlined",
  stop: "stop_outlined",
  name: "edit_outlined",
  export: "export_outlined",
  unbind: "link_outlined",
  view: "eye_outlined",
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
    ...(b.size ? { size: b.size } : {}),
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

/**
 * 首页的次要动作：**两行平铺，不用 overflow「…」**。
 * 折叠菜单在手机上要「点… → 再点条目」两步才做完一件一步能做的事，列出来的项也不可见
 * ——用户在首页根本不知道还有这些动作存在。
 *
 * 已删除的两项：
 *  - 「插话」：整个插件不再提供 steer（见 CHANGELOG），会话进行中直接发消息即可
 *  - 「停止生成」：它是**某一条生成**的动作，处理中卡片上已经有红色「停止生成」按钮；
 *    放在首页属于把上下文无关的动作挂到无关的卡上
 */
export const HOME_SECONDARY: Button[] = [
  { text: "生成标题", action: "cmd", args: { name: "rename" } },
  { text: "解除绑定", action: "cmd", args: { name: "unbind" } },
];

/**
 * /help 卡：纯文字命令清单（不是按钮面板）。
 * `/home` → buildHomeCard（状态 + 快捷入口 + 最近项目）；`/help` → 这张清单。
 * 术语与 README「在飞书里怎么用」表逐条对齐。
 */
export function buildHelpCard(): object {
  // 一整段平铺，不分「会话 / 生成 / 其它」——命令一共 12 条，分组标题只占版面、
  // 还要用户先看组名再找命令；平铺后从上往下扫一遍就到底。
  const lines = [
    "`/new [路径]` 新建会话并绑定到这个单聊",
    "`/sessions` 会话列表（跨项目，按会话时间倒序；卡上可搜会话名 / 首条消息）",
    "`/project` 项目列表（按最新会话排序；卡上可搜项目名 / 路径）",
    "`/switch 名称` 按名字切到某个会话",
    "`/rename 名称` 手动改名",
    "`/model` 切模型",
    "`/stop` 停止当前生成",
    "`/replay` 查看当前会话的历史",
    "`/unbind` 解除绑定",
    "`/home` 首页：当前会话状态 + 快捷入口 + 最近项目",
    "`/help` 这张命令清单",
  ];
  const elements: object[] = [markdown(lines.join("\n"))];
  return cardShell({ title: "Pi 命令清单", elements });
}

export function buildHomeCard(state?: HomeState, projects?: { rows: ProjectRow[]; total: number }): object {
  const bound = state?.bound ?? false;
  const project = state?.project ?? "pi";
  const current = bound
    ? `**当前会话**：${esc(state?.sessionName ?? "（未命名）")}${state?.model ? ` · **模型**：\`${esc(state.model)}\`` : ""}`
    : "**当前会话**：未绑定";
  // 四个动作一律纯文字、不带图标：带图标的按钮比纯文字按钮高一截（图标行高 > 文字行高），
  // 第一行有图标、第二行没有，两行按钮就不一样高（用户一眼就看出来了）。
  const buttons: Button[] = [
    { text: "新建会话", action: "cmd", args: { name: "new" }, type: "primary" },
    // 项目列表走 /project：/sessions 现在是纯会话列表，项目只从这里进
    { text: "项目列表", action: "cmd", args: { name: "project" } },
  ];
  return cardShell({
    title: "Pi 首页",
    subtitle: project,
    tags: bound ? [{ text: state?.streaming ? "处理中" : "在线", color: state?.streaming ? "yellow" : "green" }] : undefined,
    elements: [
      markdown(current),
      ...buttonGrid(buttons, 2),
      ...buttonGrid(HOME_SECONDARY, 2),
      ...(projects?.rows.length
        ? [
            markdown(`**最近项目**（共 ${projects.total} 个）`),
            ...projects.rows.map((r) => projectRow(r)),
          ]
        : []),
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

/**
 * 搜索行（两张列表卡共用）：form 容器 + input + 提交按钮。
 *
 * 三个非显眼但必需的细节（全是踩过的坑）：
 *  1. 输入框 name 形如 `q:<kind>:<scope>:<nonce>`：kind/scope 让 runtime 在
 *     **拿不到 behaviors.value 时**也能从 form_value 的 key 认出“哪张卡、哪个范围”；
 *     nonce 保证同一张卡重复提交时 SDK 的 12h 去重键不同（否则第二次搜静默无效）。
 *  2. default_value = 上次的搜索词：整卡 patch 会重建输入框，不回填的话用户刚输的字就没了。
 *  3. 提交按钮同时挂 behaviors.callback 与 form_action_type=submit（官方 form 文档的写法）：
 *     正常情况走 behaviors 的 a 路由；客户端忽略 behaviors 时由 form_value 兜底。
 */
function searchForm(input: { key: string; placeholder: string; value?: string; action: string; args?: Record<string, string> }): object {
  const seq = cbNonce();
  const field = {
    tag: "input",
    name: `${input.key}:${seq}`,
    placeholder: { tag: "plain_text", content: input.placeholder },
    default_value: input.value ?? "",
    width: "fill",
    max_length: 40,
  };
  const submit = {
    tag: "button",
    name: `submit_${seq}`,
    text: { tag: "plain_text", content: "搜索" },
    type: "primary",
    width: "default",
    form_action_type: "submit",
    behaviors: [{ type: "callback", value: { a: input.action, ...(input.args ?? {}), n: seq } }],
  };
  return {
    tag: "form",
    name: `form_${seq}`,
    horizontal_spacing: "8px",
    vertical_spacing: "8px",
    elements: [
      {
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "8px",
        vertical_align: "center",
        columns: [column([field], { width: "weighted", weight: 1 }), column([submit], { width: "auto" })],
      },
    ],
  };
}

/** 列表行的「清除搜索」：把关键词清空回到第 1 页全量（按钮形式，比让用户手动删字可靠） */
function clearButton(action: string, args: Record<string, string> = {}): Button {
  return { text: "清除搜索", action, args: { page: 0, ...args } };
}

export interface ProjectRow {
  /** p:<cwd>，直接作为回调值 */
  value: string;
  name: string;
  /** 「今天 14:06」这类一行摘要（不带「最近」前缀：所在列表本身就是最近项目，每行再写一遍是重复） */
  meta: string;
  /** 当前绑定的会话就在这个项目里 */
  bound: boolean;
}

export interface ProjectListCardInput {
  rows: ProjectRow[];
  page: number;
  pages: number;
  /** 项目总数（纯项目数：列表里不再有「全部项目的最新会话」这类虚拟行） */
  totalProjects: number;
  /** 项目搜索词（只搜项目名/路径）；行与「返回项目」都靠它还原 */
  keyword?: string;
  bindingName?: string;
}

/**
 * 列表行配色（项目行 / 会话行共用）：
 *  - 绑定中：浅绿底 + 绿边（green-50 = #E4FAE1）——「这就是当前这条」，一眼能认出来
 *  - 普通行：淡灰底 + 淡灰边（grey-50 = #f5f6f7）—— 行是次要信息，蓝底太抢眼，
 *    整页 6 行蓝块看着像 6 个主按钮，反而让「继续」按钮失去重点
 */
const ROW_STYLE = {
  bound: { bg: "green-50", border: "green-200" },
  normal: { bg: "grey-50", border: "grey-200" },
} as const;

/** 项目行：**单行紧凑布局**（项目名 + 摘要挤在同一行，右侧一个动作按钮），与会话行同构。
 *  以前是「标题一行 + 摘要一行」，一行两段文字在手机上很占高，一屏只能看四五个项目。
 *  kw（项目搜索词）必须随行带下去：否则点进项目再「返回项目」时，过滤条件就丢了。
 *  注意：项目搜索词**不传给会话列表**——两层各搜各的字段，会话列表有自己的搜索框。 */
function projectRow(row: ProjectRow, kw?: string): object {
  const carried: Record<string, string> = kw ? { kw } : {};
  const style = row.bound ? ROW_STYLE.bound : ROW_STYLE.normal;
  return {
    tag: "interactive_container",
    has_border: true,
    border_color: style.border,
    background_style: style.bg,
    corner_radius: "8px",
    padding: "4px 12px 4px 12px",
    margin: "0px 0px 4px 0px",
    behaviors: [{ type: "callback", value: { a: "project_enter", cwd: row.value, ...carried, n: cbNonce() } }],
    elements: [
      {
        tag: "column_set",
        flex_mode: "none",
        vertical_align: "center",
        columns: [
          // notation(12px)：列表行是次要信息，normal(14px) 在手机上又高又宽，一屏放不下几行
          column([markdown(`**${esc(row.name)}**${row.meta ? `  <font color='grey'>${esc(row.meta)}</font>` : ""}`, { size: "notation" })], { width: "weighted", weight: 1 }),
          column(
            // 「绑定中」也画成同样尺寸的按钮（disabled）：只放一行小灰字会让这一行比别人矮一截，
            // 六行里偏偏「当前这条」看起来最不起眼（实际被指出来过）。
            // 「进入」不用 primary（亮蓝）也不用图标：列表里每个行都带按钮，蓝一片太抢眼，灰色描边足够。
            row.bound
              ? [toButton({ text: "绑定中", action: "noop", disabled: true, size: "small" }, "default")]
              : [toButton({ text: "进入", action: "project_enter", args: { cwd: row.value, ...carried }, size: "small" }, "default")],
            { width: "auto" },
          ),
        ],
      },
    ],
  };
}

export function buildProjectListCard(input: ProjectListCardInput): object {
  const elements: object[] = [searchForm({ key: "q:projects:all", placeholder: "搜索项目名 / 路径", value: input.keyword, action: "project_search" })];
  if (input.keyword) elements.push(noteText(`关键词「${input.keyword}」`));
  if (input.keyword && input.rows.length === 0) {
    // 空结果也给一张能继续操作的卡（不发第二条消息）：说清搜了哪一层 + 指向会话语义
    elements.push(noteText(`没有项目名或路径含「${input.keyword}」。项目搜索只看项目名/路径；找会话内容用 /sessions 关键词。`));
  }
  elements.push(...input.rows.map((r) => projectRow(r, input.keyword)));

  const pageButtons: Button[] = [];
  const kw = input.keyword ?? "";
  if (input.page > 0) pageButtons.push({ text: "上一页", action: "project_page", args: { page: input.page - 1, kw } });
  if (input.page < input.pages - 1) pageButtons.push({ text: "下一页", action: "project_page", args: { page: input.page + 1, kw } });
  if (input.keyword) pageButtons.push(clearButton("project_page", { kw: "" }));
  elements.push(...buttonGrid(pageButtons, 2));

  return cardShell({
    title: "项目列表",
    subtitle: input.keyword ? `${input.totalProjects} 个项目（已过滤）` : `${input.totalProjects} 个项目`,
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
}

export interface ResumeCardInput {
  /** header 副标题里的项目名 */
  projectLabel: string;
  /** 该项目 cwd；缺省 = 跨项目视图（/sessions 默认），行内 meta 会带项目名 */
  cwd?: string;
  rows: ResumeRow[];
  page: number;
  pages: number;
  /** 会话搜索词（只搜会话名 / 首条消息），翻页原样带回 */
  keyword?: string;
  /** 进项目前的项目搜索词：只用于「返回项目」还原那张过滤后的项目列表 */
  pkw?: string;
  bindingName?: string;
}

/**
 * 会话行：**单行紧凑布局**（标题 + 时间挤在同一行，右侧一个动作按钮）。
 * 以前是「标题一行 + 元信息一行」，每行 10 个组件、17 行/页；改成单行后
 * 标题与 meta 合并进一个 markdown 块，组件数降到 8。
 * 条数/分支/压缩数不再进列表（进回放看），列表只回答「哪个会话、什么时候」。
 */
function resumeRow(row: ResumeRow): object {
  const style = row.bound ? ROW_STYLE.bound : ROW_STYLE.normal;
  return {
    tag: "interactive_container",
    has_border: true,
    border_color: style.border,
    background_style: style.bg,
    corner_radius: "8px",
    padding: "4px 12px 4px 12px",
    margin: "0px 0px 4px 0px",
    // 整行 = 只读回放；行内「继续」按钮优先响应，不会被容器抢走
    behaviors: [{ type: "callback", value: { a: "replay", sid: row.id, path: row.path, n: cbNonce() } }],
    elements: [
      {
        tag: "column_set",
        flex_mode: "none",
        vertical_align: "center",
        columns: [
          // 标题 + 时间同一个 markdown：省一个组件，且窄屏会自动折行而不是被截断；notation(12px) 与项目行同构
          column([markdown(`**${esc(row.title)}**${row.meta ? `  <font color='grey'>${esc(row.meta)}</font>` : ""}`, { size: "notation" })], { width: "weighted", weight: 1 }),
          column(
            row.bound
              ? [toButton({ text: "绑定中", action: "noop", disabled: true, size: "small" }, "default")]
              : [toButton({ text: "继续", action: "open", args: { path: row.path }, size: "small" }, "default")],
            { width: "auto" },
          ),
        ],
      },
    ],
  };
}

export function buildResumeCard(input: ResumeCardInput): object {
  // 不做时间分段：每页只有 LIST_PAGE_SIZE 行，分段头反而占掉行位、把列表切碎。
  // 时间已经在每行 meta 里（今天 10:34 / 12-09 10:52），顺序就是 mtime 倒序。
  const cwd = input.cwd ?? "";
  const pkw = input.pkw ?? "";
  const carried: Record<string, string> = { cwd, ...(pkw ? { pkw } : {}) };
  const elements: object[] = [
    searchForm({
      key: `q:sessions:${encodeScope(cwd || undefined)}`,
      placeholder: cwd ? "搜索本项目会话名 / 首条消息" : "搜索会话名 / 首条消息",
      value: input.keyword,
      action: "sessions_search",
      args: carried,
    }),
  ];
  if (input.keyword) elements.push(noteText(`关键词「${input.keyword}」`));
  if (input.keyword && input.rows.length === 0) {
    elements.push(noteText(`没有会话名或首条消息含「${input.keyword}」。会话搜索不查项目路径（项目用 /project）。`));
  }
  elements.push(...input.rows.map((r) => resumeRow(r)));

  const pageButtons: Button[] = [];
  const kw = input.keyword ?? "";
  if (input.page > 0) pageButtons.push({ text: "上一页", action: "sessions_page", args: { page: input.page - 1, kw, ...carried } });
  if (input.page < input.pages - 1) pageButtons.push({ text: "下一页", action: "sessions_page", args: { page: input.page + 1, kw, ...carried } });
  if (input.keyword) pageButtons.push(clearButton("sessions_page", { kw: "", ...carried }));
  // 「返回项目」只在从项目进来时才有：/sessions 是跨项目视图，没有“上一级项目”可回
  if (cwd) pageButtons.push({ text: "返回项目", action: "project_page", args: { page: 0, kw: pkw } });
  elements.push(...buttonGrid(pageButtons, 2));

  return cardShell({
    title: "会话列表",
    subtitle: input.keyword ? `${input.projectLabel} · 关键词 ${input.keyword}` : input.projectLabel,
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
  const elements: object[] = [selectOf(modelItems, currentModelValue, "model_pick")];
  if (!input.bound) elements.push(noteText("当前没有绑定会话。"));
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
      markdown(esc(input.text)),
      toButton({ text: "清空排队", action: input.clearAction, type: "default" }),
    ],
  });
}

/** 已完成：正文可选 —— 实时回答已作为原生消息发出时，卡上只剩按钮与一行说明 */
export function buildCompletedCard(input: {
  title?: string;
  subtitle?: string;
  markdown?: string;
  sessionId: string;
  truncated?: boolean;
}): object {
  const elements: object[] = [];
  if (input.markdown) elements.push(markdown(input.markdown));
  if (input.truncated) {
    elements.push(toButton({ text: "内容较长，已截断 · 查看完整回复", action: "replay", args: { last: 1, sid: input.sessionId }, type: "primary" }));
  }
  // 三个动作**一行放下**：生成标题 / 历史 / 解除。
  // 以前「命名、解除」塞进 overflow「...」，手机上要先点省略号再点菜单项——两步才做完
  // 一件本来一步能做的事。三个短词并排在手机宽屏放得下，就别再折叠。
  // 「命名」现在是自动生成（pi-web 同款）：点了直接读会话内容起标题，不再弹输入框；
  // 手动改名走 /rename 名称。
  elements.push(
    ...buttonGrid(
      [
        { text: "生成标题", action: "cmd", args: { name: "rename" } },
        // 「继续」类按钮不要：把字面量「继续」当用户消息发出去等于替用户说话。
        { text: "历史", action: "replay", args: { last: 1, sid: input.sessionId } },
        { text: "解除", action: "cmd", args: { name: "unbind" } },
      ],
      3,
    ),
  );
  // 无正文 = 回答已作为原生消息发出，说一句去哪找
  if (!input.markdown) elements.push(noteText("回答已发在下一条消息里。"));
  return cardShell({
    title: input.title ?? "Pi",
    subtitle: input.subtitle,
    tone: "green",
    tags: input.markdown ? [{ text: "已完成", color: "green" }] : undefined,
    elements,
  });
}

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
        ...(second ? [markdown("**确认立即执行？**")] : []),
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
        noteText(second ? "仅 owner 可操作。" : "仅 owner 可操作 · 10 分钟无操作按取消处理。"),
      ],
    });
  }
  if (input.kind === "input") {
    return cardShell({
      title: `请输入 · ${input.title}`,
      tone: "orange",
      elements: [
        markdown(input.markdown ?? "直接回复一条文本即作为答案。"),
        ...buttonGrid([{ text: "取消", action: "dialog_cancel", args: { id }, icon: ICON.cancel }], 2),
        noteText("仅 owner 可操作。"),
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

// ---------------- ⑥ 回放气泡（微信式布局） ----------------

export interface ReplayPiece {
  kind: "user" | "assistant" | "image";
  /** renderItemMarkdown 产出的单条 markdown（可能带 __pi_img_*__ 图片占位符） */
  markdown: string;
}

/** renderItemMarkdown 的说话人前缀（不含换行）：气泡里改成灰色小字标签（用户要求把图标加回来，不然分不清谁说的）。
 *  ⚠ 只匹配到 `**👤 我**` 为止：后面可能还跟着「（续）」和灰色时间戳，不能连换行一起匹配。 */
const SPEAKER_LABEL: Record<string, string> = {
  user: "**👤 我**",
  assistant: "**🤖 Pi**",
};

function withSpeakerLabel(kind: string, piece: string): string {
  const bold = SPEAKER_LABEL[kind];
  if (!bold || !piece.startsWith(bold)) return piece;
  const label = kind === "user" ? "👤 我" : "🤖 Pi";
  return `<font color='grey'>${label}</font>${piece.slice(bold.length)}`;
}

export interface ReplayBubbleBudget {
  components: number;
  bytes: number;
}

/**
 * 回放页 → 微信式气泡块：**user = 右侧蓝底气泡，Pi / 图片 = 左侧通栏 markdown**。
 * 飞书卡片没有逐块左右浮动，只能用 column_set 模拟：左侧塞一个空列把内容顶到右边。
 * 连续同类条目合并成一块（一条长回答常被拆成多个 item，合完组件数少一个量级）。
 *
 * 预算守不住（超长页）时返回 overflow=true，调用方退回整页平铺 markdown（保留 👤/🤖 标签）：
 * 宁可回到旧版式，也不能让整张卡被飞书拒掉（30KB / 200 组件是硬限）。
 */
export function buildReplayBlocks(
  pieces: ReplayPiece[],
  budget: ReplayBubbleBudget = { components: 170, bytes: 24 * 1024 },
): { blocks: object[]; overflow: boolean } {
  const blocks: object[] = [];
  let bytes = 0;
  const pushGroup = (kind: string, texts: string[]): void => {
    const md = texts.join("\n\n");
    bytes += Buffer.byteLength(md, "utf8") + 300; // 300 ≈ 气泡包裹结构的 JSON 开销
    if (kind === "user") {
      blocks.push({
        tag: "column_set",
        flex_mode: "none",
        columns: [
          column([], { width: "weighted", weight: 1 }),
          column([markdown(md)], { width: "auto", bg: "blue-50", padding: "8px 12px 8px 12px" }),
        ],
      });
    } else {
      blocks.push(markdown(md));
    }
  };
  let i = 0;
  while (i < pieces.length) {
    const kind = pieces[i].kind;
    const texts: string[] = [];
    let j = i;
    while (j < pieces.length && pieces[j].kind === kind) {
      texts.push(withSpeakerLabel(kind, pieces[j].markdown));
      j++;
    }
    pushGroup(kind, texts);
    if (countCardComponents(blocks) > budget.components || bytes > budget.bytes) {
      return { blocks: [], overflow: true };
    }
    i = j;
  }
  return { blocks, overflow: false };
}

// ---------------- 回放卡（顶部导航版） ----------------

/**
 * 回放卡布局：**导航在正文前，动作在正文后**。
 * 翻长会话的阅读动线是「读完一屏 → 往上翻老内容」，上一页/下一页放顶部不用滚到底；
 * 返回列表/接管这类「读完才做」的动作留在底部。页码+提示（只读占用说明等）在最后。
 */
export function buildReplayCard(input: { title: string; nav: Button[]; blocks?: object[]; markdown?: string; buttons: Button[]; note?: string }): object {
  const elements: object[] = [];
  if (input.nav.length) elements.push(...buttonGrid(input.nav, 2));
  if (input.markdown) elements.push(markdown(input.markdown));
  if (input.blocks?.length) elements.push(...input.blocks);
  elements.push(...buttonGrid(input.buttons, 2));
  if (input.note) elements.push(noteText(input.note));
  return cardShell({ title: input.title, elements });
}

// ---------------- 占用卡 ----------------

/** 会话被占用：只读出口 + （有暂存文本时）「重发这条」 */
export function buildBusyCard(input: { reason: string; owner?: string; preview?: string; resendAction?: string; hint?: string; canTakeover?: boolean }): object {
  const elements: object[] = [];
  if (input.preview) elements.push(markdown(`「${esc(input.preview)}」 <font color='grey'>— 这条消息还没有发出</font>`));
  else elements.push(markdown(esc(input.reason)));
  const buttons: Button[] = [{ text: "只读查看", action: "replay", args: { last: 1 }, icon: ICON.view }];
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
