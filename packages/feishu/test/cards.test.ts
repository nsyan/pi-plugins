import assert from "node:assert/strict";
import { test } from "node:test";
import { Buffer } from "node:buffer";
import {
  buildBusyCard,
  buildCard,
  buildCompletedCard,
  buildDialogCard,
  buildHomeCard,
  buildModelCard,
  buildProcessingCard,
  buildQueuedCard,
  buildResumeCard,
  buildHelpCard,
  buildProjectListCard,
  buildReplayBlocks,
  buildReplayCard,
  countCardComponents,
  trimToComponentBudget,
  type ReplayPiece,
} from "../src/cards/build";
import {
  CARD_MAX_COMPONENTS,
  LIST_PAGE_SIZE,
} from "../src/core/constants";
import { parseInbound } from "../src/feishu/inbound";
import { emptyAnswerText } from "../src/runtime";

/**
 * 2.0 结构 lint：把「传了 1.0 字段会整卡发不出去」的坑变成测试。
 * 依据：卡片 JSON 2.0 版本更新说明（不支持的属性会报错、废弃 note/action）、
 * 分栏字段说明（flex_mode/horizontal_spacing 枚举）、select_static 字段说明（option.value 必填且唯一）。
 */
const FLEX_MODES = new Set(["none", "flow", "bisect", "trisect"]);
const WIDTH_MODES = new Set(["default", "compact", "fill"]);
const TEXT_SIZES = new Set([
  "heading-0", "heading-1", "heading-2", "heading-3", "heading-4", "heading",
  "normal", "notation", "xxxx-large", "xxx-large", "xx-large", "x-large", "large", "medium", "small", "x-small",
]);

function walk(node: any, fn: (n: any) => void): void {
  if (Array.isArray(node)) return node.forEach((n) => walk(n, fn));
  if (!node || typeof node !== "object") return;
  fn(node);
  for (const v of Object.values(node)) walk(v, fn);
}

function nodes(card: any, tag: string): any[] {
  const out: any[] = [];
  walk(card, (n) => {
    if (n.tag === tag) out.push(n);
  });
  return out;
}

/**
 * 取按钮回调值，剥掉 `n`（nonce）。
 * nonce 是绕开 SDK「同一条消息 + 同一用户 + 同值 12h 去重」用的，与路由无关。
 */
function val(node: any): Record<string, unknown> {
  const { n, ...rest } = node.behaviors[0].value;
  return rest;
}

function countComponents(card: any): number {
  let n = 0;
  walk(card, (x) => {
    if (typeof x.tag === "string") n++;
  });
  return n;
}

/** 返回违规列表（空数组 = 通过） */
function lintCard(card: any): string[] {
  const errs: string[] = [];
  if (card?.schema !== "2.0") errs.push(`schema 必须是 2.0，实际 ${card?.schema}`);
  if (Array.isArray(card?.elements)) errs.push("顶层 elements 是 1.0 写法，2.0 要放 body.elements");
  if (!Array.isArray(card?.body?.elements)) errs.push("缺少 body.elements");
  const cfg = card?.config ?? {};
  if ("wide_screen_mode" in cfg) errs.push("config.wide_screen_mode 是 1.0 字段");
  if (cfg.update_multi === false) errs.push("2.0 只支持 update_multi=true");
  if (cfg.width_mode !== undefined && !WIDTH_MODES.has(cfg.width_mode)) errs.push(`config.width_mode 非法：${cfg.width_mode}`);
  if (cfg.streaming_mode !== undefined) errs.push("不开 streaming_mode（流式期间回调无法更新卡片）");
  if ((card?.header?.text_tag_list?.length ?? 0) > 3) errs.push("header.text_tag_list 最多 3 个");

  walk(card, (n) => {
    if (n.tag === "action") errs.push("tag:\"action\" 容器在 2.0 已废弃");
    if (n.tag === "note") errs.push("note 组件在 2.0 已废弃，用 div + plain_text + notation");
    if (n.tag === "button") {
      if (!Array.isArray(n.behaviors) || n.behaviors[0]?.type !== "callback") errs.push("button 缺 behaviors:[{type:\"callback\"}]");
      if ("value" in n) errs.push("button 的 value 是 1.0 写法，2.0 用 behaviors");
      if (n.text?.tag !== "plain_text") errs.push("button.text.tag 必须是 plain_text");
      if (typeof n.text?.content === "string" && /\p{Extended_Pictographic}/u.test(n.text.content)) errs.push(`按钮文字含 emoji：${n.text.content}`);
      if (n.icon && n.icon.tag !== "standard_icon" && n.icon.tag !== "custom_icon") errs.push("button.icon.tag 非法");
    }
    if (n.tag === "column_set") {
      if (!FLEX_MODES.has(n.flex_mode ?? "none")) errs.push(`column_set.flex_mode 非法/慎用：${n.flex_mode}`);
      if (n.horizontal_spacing === "default") errs.push("column_set.horizontal_spacing:\"default\" 不在 2.0 枚举里（省略即 8px）");
      if (!Array.isArray(n.columns) || n.columns.length === 0) errs.push("column_set 缺 columns");
      for (const c of n.columns ?? []) {
        if (c.tag !== "column") errs.push("column_set.columns 子节点必须是 column");
        if (c.width === "weighted" && typeof c.weight !== "number") errs.push("column.width=weighted 时必须给 weight");
      }
    }
    if (n.tag === "interactive_container") {
      if (!Array.isArray(n.behaviors) || n.behaviors.length === 0) errs.push("interactive_container.behaviors 必填");
      if (!Array.isArray(n.elements) || n.elements.length === 0) errs.push("interactive_container 缺 elements");
    }
    if (n.tag === "form") {
      // 表单容器（列表卡搜索框）：name 必填、必须内含一个提交按钮，否则回调数据发不出来
      if (!n.name) errs.push("form 缺 name");
      if (!Array.isArray(n.elements) || n.elements.length === 0) errs.push("form 缺 elements");
      if (nodes(n, "button").filter((b: any) => b.form_action_type === "submit").length === 0) errs.push("form 内缺 form_action_type=submit 的按钮");
    }
    if (n.tag === "input") {
      if (!n.name) errs.push("input 缺 name（表单提交靠它标识字段）");
      // input.name = q:<kind>:<scope>:<nonce>：kind/scope 供 runtime 兜底路由，nonce 绕开 12h 回调去重
      if (!/^q:(projects|sessions):[^:]*:\d+$/.test(n.name ?? "")) errs.push(`input.name 不符合 q:<kind>:<scope>:<nonce>：${n.name}`);
      if (n.placeholder && n.placeholder.tag !== "plain_text") errs.push("input.placeholder 必须是 plain_text");
      if (n.default_value !== undefined && typeof n.default_value !== "string") errs.push("input.default_value 必须是 string");
      if (n.max_length !== undefined && (n.max_length < 1 || n.max_length > 1000)) errs.push(`input.max_length 超范围：${n.max_length}`);
    }
    if (n.tag === "select_static") {
      if (!Array.isArray(n.behaviors) || n.behaviors.length === 0) errs.push("select_static.behaviors 必填");
      const opts = n.options ?? [];
      if (opts.length === 0) errs.push("select_static 缺 options");
      const values = opts.map((o: any) => o.value);
      if (values.some((v: any) => typeof v !== "string" || v === "")) errs.push("select_static 每个 option 必须带非空 string value");
      if (new Set(values).size !== values.length) errs.push("select_static 的 option.value 必须唯一");
      if (n.initial_option !== undefined && !values.includes(n.initial_option)) errs.push("initial_option 必须等于某个选项的 value（不是 label）");
      if (n.placeholder !== undefined && n.placeholder.tag !== "plain_text") errs.push("select_static.placeholder 必须是 plain_text 对象");
    }
    if (n.tag === "overflow") {
      if (!Array.isArray(n.behaviors) || n.behaviors.length === 0) errs.push("overflow.behaviors 必填");
      for (const o of n.options ?? []) {
        if (typeof o.value !== "string" || o.value === "") errs.push("overflow option 必须带非空 string value");
        if (o.icon) errs.push("overflow option 不支持 icon");
      }
    }
    const size = n.text?.text_size ?? n.text_size;
    if (typeof size === "string" && !TEXT_SIZES.has(size)) errs.push(`text_size 非法：${size}`);
  });

  if (countComponents(card) > 200) errs.push(`组件数 ${countComponents(card)} > 200`);
  if (Buffer.byteLength(JSON.stringify(card), "utf8") >= 30 * 1024) errs.push("卡片超过 30KB");
  return errs;
}

function assertClean(card: any, label: string): void {
  assert.deepEqual(lintCard(card), [], `${label} 违反 2.0 结构约束`);
}

const row = (over: Partial<{ id: string; path: string; title: string; meta: string; bound: boolean }> = {}) => ({
  id: "s1",
  path: "/p/s1.jsonl",
  title: "guard 风险评估",
  meta: "今天 · 7 条 · 绑定中",
  bound: false,
  ...over,
});

test("2.0 lint 自身有效：1.0 卡片会被判违规", () => {
  const legacy = {
    schema: "1.0",
    config: { wide_screen_mode: true },
    elements: [{ tag: "note", elements: [] }, { tag: "action", actions: [{ tag: "button", value: { a: "x" }, text: { tag: "plain_text", content: "🔧 停止" } }] }],
  };
  const errs = lintCard(legacy).join("\n");
  for (const expect of ["schema 必须是 2.0", "顶层 elements", "wide_screen_mode", "action", "note", "value 是 1.0", "emoji"]) {
    assert.match(errs, new RegExp(expect), `lint 应报出：${expect}`);
  }
});

test("普通卡：2.0 外壳 + 按钮 behaviors + markdown 转义 + 双列网格", () => {
  const card: any = buildCard({
    title: "需要确认",
    tone: "orange",
    markdown: "UPDATE x &lt;y&gt; &amp; z",
    buttons: [
      { text: "确认", action: "dialog_ok", args: { id: "d1" }, type: "primary", icon: "check_outlined" },
      { text: "取消", action: "dialog_cancel", args: { id: "d1" } },
    ],
    note: "仅 owner",
  });
  assertClean(card, "普通卡");
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.width_mode, "default");
  assert.equal(card.header.template, "orange");
  const btn = nodes(card, "button")[0];
  assert.equal(btn.behaviors[0].type, "callback");
  assert.deepEqual(val(btn), { a: "dialog_ok", id: "d1" });
  assert.equal(btn.icon.token, "check_outlined");
  assert.equal(btn.width, "fill");
  // note → div + notation + grey
  const note = nodes(card, "div").at(-1);
  assert.equal(note.text.text_size, "notation");
  assert.equal(note.text.text_color, "grey");
});

test("首页卡：4 个动作平铺成 2 行（不用 overflow 折叠）", () => {
  const card: any = buildHomeCard({ project: "pi-plugins", sessionName: "guard 风险评估", model: "trae-cn/deepseek-v4.1", bound: true });
  assertClean(card, "首页卡");

  const grids = nodes(card, "column_set").filter((c) => c.columns?.some((col: any) => nodes(col, "button").length > 0));
  assert.equal(grids.length, 2, "四个动作排两行，每行 2 个");
  for (const g of grids) {
    assert.equal(g.flex_mode, "none", "不用 stretch（窄屏会把 2×2 变成 4 行）");
    assert.equal(g.columns.length, 2);
    for (const c of g.columns) assert.equal(c.weight, 1);
  }
  const mainButtons = nodes(card, "button");
  assert.deepEqual(mainButtons.map((b: any) => b.text.content), ["新建会话", "项目列表", "生成标题", "解除绑定"]);
  // 插话（steer）整个插件已删除；停止生成是「某一条生成」的动作，在处理中卡上，不挂在首页
  assert.ok(!mainButtons.some((b: any) => /插话|停止生成/.test(b.text.content)));
  assert.equal(nodes(card, "overflow").length, 0, "不再用折叠菜单（手机上要多点一次）");
  assert.ok(nodes(grids[0], "button").every((b: any) => b.icon === undefined), "首页按钮一律不带图标：带图标的按钮比纯文字高一截，两行按钮就不一样高");

  // 状态块 + 标签
  assert.equal(card.header.text_tag_list[0].text.content, "在线");
  assert.match(card.body.elements[0].content, /当前会话.*guard 风险评估.*模型.*deepseek-v4\.1/);
  assert.doesNotMatch(card.body.elements[0].content, /high/, "推理档位不再展示");
});

test("首页卡未绑定：只说一次未绑定（标签不给，副标题不重复）", () => {
  const card: any = buildHomeCard({ bound: false });
  assertClean(card, "首页卡(未绑定)");
  assert.equal(card.header.text_tag_list, undefined, "未绑定不再用 header 标签重复一次");
  assert.equal(card.body.elements[0].content, "**当前会话**：未绑定", "状态只说一遍，不给 /new /sessions 提示（下面的按钮就是入口）");
  assert.equal(card.header.subtitle.content, "pi", "无项目时用 pi 兜底");
  // 首页不再挂说明文字（命名/插话怎么用看 /help）
  const notes = card.body.elements.filter((e: any) => e.tag === "div" && e.text?.tag === "plain_text").map((e: any) => e.text.content);
  assert.ok(!notes.some((t: string) => /完整命令清单|点击后直接回复/.test(t)), `首页不该有说明文字：${notes.join("|")}`);
});

test("项目列表卡：行 = 整行进入项目 + 行内「进入」按钮，无 select_static", () => {
  const card: any = buildProjectListCard({
    rows: [
      { value: "p:/Users/sny/pi-plugins", name: "pi-plugins", meta: "最近 今天 14:06", bound: true },
      { value: "p:/Users/sny/other", name: "other", meta: "最近 12-05 09:12", bound: false },
    ],
    page: 0,
    pages: 3,
    totalProjects: 46,
    bindingName: "guard 风险评估",
  });
  assertClean(card, "项目列表卡");

  assert.equal(card.header.title.content, "项目列表");
  assert.equal(card.header.subtitle.content, "46 个项目");
  assert.equal(card.header.text_tag_list[0].text.content, "绑定中：guard 风险评估");
  // 项目不再用下拉（46 个选项超出 select_static 安全区）
  assert.equal(nodes(card, "select_static").length, 0);

  const rows = nodes(card, "interactive_container");
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.has_border, true);
    assert.equal(r.elements[0].tag, "column_set");
    assert.equal(r.elements[0].columns[0].width, "weighted");
    assert.equal(r.elements[0].columns[1].width, "auto");
    // 整行点击 = 进入该项目
    assert.equal(r.behaviors[0].value.a, "project_enter");
    // 紧凑行：12px 字 + 4px 上下内边距（用户要求行矮一点、字小一点）
    assert.equal(nodes(r, "markdown")[0].text_size, "notation");
    assert.equal(r.padding, "4px 12px 4px 12px");
    assert.equal(r.margin, "0px 0px 4px 0px");
  }
  // 绑定项目行浅绿底（green-50）+ 同尺寸的 disabled「绑定中」按钮
  // （只放一行小灰字会让这一行比别人矮一截，行里偏偏「当前这条」最不起眼）
  const boundBtn = nodes(rows[0], "button")[0];
  assert.equal(boundBtn.text.content, "绑定中");
  assert.equal(boundBtn.disabled, true);
  assert.equal(boundBtn.size, "small", "与「进入」同尺寸，行高才对得上");
  assert.equal(rows[0].background_style, "green-50", "绑定中的项目：浅绿底");
  assert.equal(rows[0].border_color, "green-200");
  const enterBtn = nodes(rows[1], "button")[0];
  assert.equal(enterBtn.size, "small", "行内按钮 small（移动端 28px），行才矮得下来");
  assert.equal(enterBtn.type, "default", "「进入」不用亮蓝 primary，灰描边足够");
  assert.equal(enterBtn.icon, undefined, "行内按钮不带图标（图标会把按钮撑高、加宽）");
  assert.equal(enterBtn.text.content, "进入");
  assert.equal(enterBtn.behaviors[0].value.a, "project_enter");

  // 搜索框：form + input + 提交按钮（只搜项目名/路径）
  const forms = nodes(card, "form");
  assert.equal(forms.length, 1, "项目卡顶部一行搜索框");
  const input = nodes(forms[0], "input")[0];
  assert.match(input.name, /^q:projects:all:\d+$/, "项目搜索的作用域固定 all");
  assert.equal(input.placeholder.content, "搜索项目名 / 路径");
  assert.equal(input.default_value, "", "没搜过时输入框为空");
  const submit = nodes(forms[0], "button")[0];
  assert.equal(submit.text.content, "搜索");
  assert.equal(submit.form_action_type, "submit", "表单内按钮必须靠 form_action_type 提交");
  assert.equal(val(submit).a, "project_search");

  // 翻页走 project_page（不是会话级 sessions_page）
  const next = nodes(card, "button").find((b: any) => b.text.content === "下一页");
  assert.deepEqual(val(next), { a: "project_page", page: 1, kw: "" });
});

test("项目列表卡：带关键词时行/返回都带 kw，输入框回填，附「清除搜索」", () => {
  const card: any = buildProjectListCard({
    rows: [{ value: "p:/w/a", name: "a", meta: "最近 今天 10:20", bound: false }],
    page: 0,
    pages: 1,
    totalProjects: 1,
    keyword: "部署",
  });
  assertClean(card, "项目列表卡(关键词)");
  // 提示词只写关键词本身
  const notes = card.body.elements.filter((e: any) => e.tag === "div" && e.text?.tag === "plain_text").map((e: any) => e.text.content);
  assert.deepEqual(notes, ["关键词「部署」"], `提示只留关键词：${notes.join("|")}`);
  assert.equal(card.header.subtitle.content, "1 个项目（已过滤）");
  // 输入框回填：整卡 patch 会重建 input，不回填的话用户刚输的字就没了
  assert.equal(nodes(card, "input")[0].default_value, "部署");
  // 整行回调与「进入」按钮都带 kw（点进去再「返回项目」时过滤条件不丢）
  const r = nodes(card, "interactive_container")[0];
  assert.equal(r.behaviors[0].value.a, "project_enter");
  assert.equal(r.behaviors[0].value.kw, "部署");
  assert.equal(nodes(r, "button")[0].behaviors[0].value.kw, "部署");
  // 有搜索才有「清除搜索」：一键回全量，不用让用户手动删字
  const clear = nodes(card, "button").find((b: any) => b.text.content === "清除搜索");
  assert.deepEqual(val(clear), { a: "project_page", page: 0, kw: "" });
  // 无关键词时不带空 kw（避免 url/值噪音），也没有「清除搜索」
  const plain: any = buildProjectListCard({ rows: [{ value: "p:/w/a", name: "a", meta: "1", bound: false }], page: 0, pages: 1, totalProjects: 1 });
  assert.equal(nodes(plain, "interactive_container")[0].behaviors[0].value.kw, undefined);
  assert.equal(nodes(plain, "button").some((b: any) => b.text.content === "清除搜索"), false);
  // 导航一级页必须能回首页：项目卡现在会被就地 patch 到点它的那张卡上
  const home = nodes(plain, "button").find((b: any) => b.text.content === "首页");
  assert.deepEqual(val(home), { a: "cmd", name: "home" }, "项目列表卡要有「首页」回入口");
});

test("项目列表卡：命中 0 条时卡内给说明（不发空卡，也不丢搜索框）", () => {
  const card: any = buildProjectListCard({ rows: [], page: 0, pages: 1, totalProjects: 0, keyword: "zzz" });
  assertClean(card, "项目列表卡(空命中)");
  const notes = card.body.elements.filter((e: any) => e.tag === "div" && e.text?.tag === "plain_text").map((e: any) => e.text.content);
  assert.ok(notes.some((t: string) => /没有项目名或路径含「zzz」/.test(t)), `空命中说明缺失：${notes.join("|")}`);
  assert.equal(nodes(card, "input").length, 1, "空命中也要留输入框，方便改词重搜");
});

test("会话列表卡：行 = 整行回放 + 行内「继续」，带「返回项目」", () => {
  const card: any = buildResumeCard({
    projectLabel: "pi-plugins",
    cwd: "/Users/sny/pi-plugins",
    rows: [row(), row({ id: "s2", path: "/p/s2.jsonl", title: "ssh 发布回归清单", meta: "12-05 · 3295 条 · 2 分支" }), row({ id: "s3", path: "/p/s3.jsonl", title: "db 方言重构", meta: "12-04 · 412 条", bound: true })],
    page: 0,
    pages: 2,
    bindingName: "db 方言重构",
  });
  assertClean(card, "会话列表卡");

  // 标题不再叫「恢复会话」：跟菜单按钮「会话列表」一致
  assert.equal(card.header.title.content, "会话列表");
  assert.equal(card.header.subtitle.content, "pi-plugins", "副标题只有项目名，不再报会话数");
  assert.equal(nodes(card, "select_static").length, 0, "会话卡里也没有项目下拉");

  const rows = nodes(card, "interactive_container");
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.has_border, true);
    assert.equal(r.corner_radius, "8px");
    // 整行 = 只读回放
    assert.deepEqual(r.behaviors[0].value.a, "replay");
    const cs = r.elements[0];
    assert.equal(cs.tag, "column_set");
    assert.equal(cs.flex_mode, "none");
    assert.equal(cs.columns[0].width, "weighted");
    assert.equal(cs.columns[1].width, "auto");
    assert.equal(cs.columns[1].vertical_align, "center");
    // 紧凑行：12px 字 + 4px 上下内边距，与项目行同构
    assert.equal(nodes(r, "markdown")[0].text_size, "notation");
    assert.equal(r.padding, "4px 12px 4px 12px");
    assert.equal(r.margin, "0px 0px 4px 0px");
  }
  // 绑定中的行浅绿底 + 绿边，其余淡灰底 + 淡灰边（整页蓝块会抢「继续」按钮的重点）
  assert.equal(rows[2].background_style, "green-50");
  assert.equal(rows[2].border_color, "green-200");
  assert.equal(rows[0].background_style, "grey-50");
  assert.equal(rows[0].border_color, "grey-200");
  // 绑定中的行给同尺寸的 disabled「绑定中」；其余行是「继续」（不是「绑定」）；
  // 两个按钮都是 small + 灰描边（不用亮蓝 primary、不带图标），与项目行同构
  assert.equal(nodes(rows[2], "button")[0].text.content, "绑定中");
  assert.equal(nodes(rows[2], "button")[0].disabled, true);
  assert.equal(nodes(rows[2], "button")[0].size, "small");
  assert.equal(nodes(rows[0], "button")[0].text.content, "继续");
  assert.equal(nodes(rows[0], "button")[0].size, "small");
  assert.equal(nodes(rows[0], "button")[0].type, "default");
  assert.equal(nodes(rows[0], "button")[0].icon, undefined);
  assert.equal(nodes(rows[0], "button")[0].behaviors[0].value.a, "open");

  // 搜索框：作用域跟着 cwd 走（单项目就在这个项目里搜）
  const form = nodes(card, "form")[0];
  const input = nodes(form, "input")[0];
  assert.match(input.name, /^q:sessions:[A-Za-z0-9_-]+:\d+$/, "会话搜索的 scope = base64url(cwd)");
  assert.equal(input.placeholder.content, "搜索本项目会话名 / 首条消息");
  assert.deepEqual(val(nodes(form, "button")[0]), { a: "sessions_search", cwd: "/Users/sny/pi-plugins" });

  // 翻页按钮带回当前项目，避免翻页跳回别的项目
  const next = nodes(card, "button").find((b: any) => b.text.content === "下一页");
  assert.deepEqual(val(next), { a: "sessions_page", page: 1, kw: "", cwd: "/Users/sny/pi-plugins" });
  // 回上一级（项目列表）
  const back = nodes(card, "button").find((b: any) => b.text.content === "返回项目");
  assert.deepEqual(val(back), { a: "project_page", page: 0, kw: "" });
  assert.equal(card.header.text_tag_list[0].text.content, "绑定中：db 方言重构");
});

test("会话列表卡：单项目单页时只留「返回项目」，无翻页按钮", () => {
  const card: any = buildResumeCard({ projectLabel: "pi-plugins", cwd: "/x", rows: [row()], page: 0, pages: 1 });
  assertClean(card, "会话列表卡(单页)");
  assert.equal(nodes(card, "select_static").length, 0);
  const labels = nodes(card, "button").map((b: any) => b.text.content);
  assert.deepEqual(labels, ["搜索", "继续", "返回项目"]);
});

test("会话列表卡：跨项目视图不写副标题（「全部项目的最新会话」是同义反复）", () => {
  const card: any = buildResumeCard({ projectLabel: "", rows: [row()], page: 0, pages: 1 });
  assertClean(card, "会话列表卡(跨项目)");
  assert.equal(card.header.title.content, "会话列表");
  assert.equal(card.header.subtitle, undefined, "跨项目视图不该有副标题");
  // 关键词只留在正文那行，不重复进副标题
  const kw: any = buildResumeCard({ projectLabel: "", rows: [row()], page: 0, pages: 1, keyword: "部署" });
  assert.equal(kw.header.subtitle, undefined, "关键词不该进副标题");
  const texts = nodes(kw, "div").filter((d: any) => d.text?.tag === "plain_text").map((d: any) => d.text.content);
  assert.ok(texts.includes("关键词「部署」"), `关键词提示应在正文：${texts.join("|")}`);
  // 从项目进来时副标题仍只有项目名
  const single: any = buildResumeCard({ projectLabel: "pi-plugins", cwd: "/x", rows: [row()], page: 0, pages: 1, keyword: "部署" });
  assert.equal(single.header.subtitle.content, "pi-plugins");
});

test("/help 卡：纯文字命令清单，与 /home 首页卡分开", () => {
  const card: any = buildHelpCard();
  assertClean(card, "帮助卡");
  assert.equal(card.header.title.content, "Pi 命令清单");
  assert.equal(nodes(card, "button").length, 0, "帮助卡不给按钮，避免与菜单卡重复");
  assert.equal(nodes(card, "overflow").length, 0);
  const text = card.body.elements
    .map((e: any) => (e.tag === "markdown" ? e.content : e.tag === "div" && e.text?.tag === "plain_text" ? e.text.content : ""))
    .filter(Boolean)
    .join("\n");
  for (const cmd of ["/new", "/sessions", "/switch", "/rename", "/model", "/stop", "/replay", "/unbind", "/home"]) {
    assert.match(text, new RegExp(cmd.replace("/", "\\/")), `命令清单缺 ${cmd}`);
  }
  // 命令清单只留命令与作用，不写「先选项目再选会话」「推理档位用 /thinking」这类解释
  // 列表命令也不带括号说明（卡上就有搜索框，清单里再说一遍只是占版面）
  for (const noise of ["推理档位", "先选项目", "直接出命中列表", "本轮中途插入", "不动会话文件", "没有别名", "直接发文字就是对话", "跨项目，按会话时间倒序", "按最新会话排序", "卡上可搜"]) {
    assert.ok(!text.includes(noise), `命令清单不该出现「${noise}」`);
  }
  // 帮助卡里的每条命令必须能被 parser 真的识别（防止文档写了但代码没实现）
  const heads = [...text.matchAll(/`(\/[a-z]+)/g)].map((m) => m[1]);
  for (const h of new Set(heads)) {
    assert.notEqual((parseInbound(h) as any).command.name, "unknown", `帮助卡列了未实现的命令 ${h}`);
  }
  // 斜杠命令里要有 /home 与 /help 两个入口
  assert.match(text, /`\/home`/);
  assert.match(text, /`\/help`/);
  // 命令平铺成一段，不分「会话 / 生成 / 其它」三组（分组标题只占版面）
  assert.equal(card.body.elements.length, 1, "命令清单应该只有一段 markdown");
  for (const section of ["**会话**", "**生成**", "**其它**"]) {
    assert.ok(!text.includes(section), `命令清单不该再有分组标题：${section}`);
  }
});

test("模型卡：只有一个模型下拉，推理档位已移除", () => {
  const card: any = buildModelCard({
    models: ["trae-cn/deepseek-v4.1-flash-max", "trae-cn/glm-5"],
    currentModel: "trae-cn/glm-5",
    bound: true,
  });
  assertClean(card, "模型卡");
  const sels = nodes(card, "select_static");
  assert.equal(sels.length, 1, "推理档位下拉已从飞书侧移除");
  assert.deepEqual(sels[0].options.map((o: any) => o.value), ["m:trae-cn/deepseek-v4.1-flash-max", "m:trae-cn/glm-5"]);
  assert.equal(sels[0].initial_option, "m:trae-cn/glm-5", "initial_option 传 option 的 value，不是 label");
  assert.equal(sels[0].behaviors[0].value.a, "model_pick");
  assert.equal(nodes(card, "button").length, 0, "不再有按钮墙/应用按钮");
  assert.equal(card.header.title.content, "模型");
  assert.equal(card.header.subtitle.content, "当前：trae-cn/glm-5");
  assert.doesNotMatch(JSON.stringify(card), /thinking_pick|思考强度/);
});

test("确认卡：红色 header + red-50 色块 + 卡内二次确认两段", () => {
  const ask: any = buildDialogCard({ dialogId: "d", kind: "confirm", title: "SQL 执行确认", markdown: "UPDATE job_log SET status=2" });
  assertClean(ask, "确认卡(ask)");
  assert.equal(ask.header.template, "red");
  assert.equal(ask.header.text_tag_list[0].text.content, "写操作");
  const block = nodes(ask, "column_set")[0];
  assert.equal(block.columns[0].background_style, "red-50");
  const ok = nodes(ask, "button").find((b: any) => b.text.content === "执行");
  assert.equal(ok.type, "danger");
  // 不用 button.confirm：官方写明它只在表单内提交按钮上生效，普通回调按钮不弹
  assert.equal(ok.confirm, undefined);
  assert.deepEqual(val(ok), { a: "dialog_ok", id: "d" });

  const second: any = buildDialogCard({ dialogId: "d", kind: "confirm", title: "SQL 执行确认", markdown: "UPDATE job_log SET status=2", stage: "confirm" });
  assertClean(second, "确认卡(confirm)");
  assert.equal(second.header.text_tag_list[0].text.content, "二次确认");
  const labels = nodes(second, "button").map((b: any) => b.text.content);
  assert.deepEqual(labels, ["确认执行", "返回"]);
  assert.deepEqual(nodes(second, "button").map((b: any) => b.behaviors[0].value.a), ["dialog_ok2", "dialog_back"]);
});

test("input 卡：取消按钮 + 直接回复说明", () => {
  const card: any = buildDialogCard({ dialogId: "d", kind: "input", title: "路径" });
  assertClean(card, "input 卡");
  assert.match(card.body.elements[0].content, /直接回复/);
  assert.equal(nodes(card, "button")[0].behaviors[0].value.a, "dialog_cancel");
});

test("select 卡：≤20 一页无翻页；>20 分页且下标全局；≤200 组件", () => {
  const small: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: ["a", "b"] });
  assertClean(small, "select 小");
  assert.equal(nodes(small, "button").length, 3, "2 选项 + 取消");

  const opts = Array.from({ length: 45 }, (_, i) => `项${i}`);
  const p0: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: opts, page: 0 });
  assertClean(p0, "select p0");
  const a0 = nodes(p0, "button").map((b: any) => b.behaviors[0].value);
  assert.equal(a0[0].a, "dialog_select");
  assert.equal(a0[0].idx, 0);
  assert.equal(a0.at(-1).a, "dialog_cancel");
  assert.equal(p0.header.subtitle.content, "第 1 / 3 页 · 共 45 项");

  const p2: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: opts, page: 2 });
  const a2 = nodes(p2, "button").map((b: any) => b.behaviors[0].value);
  assert.equal(a2[0].a, "dialog_page", "非首页有上一页");
  assert.equal(a2[1].idx, 40, "第三页(page=2)首项全局下标 40（每页 20 项）");
});

test("按钮文案超长截断", () => {
  const card: any = buildDialogCard({ dialogId: "d", kind: "select", title: "选", options: ["x".repeat(60)] });
  assert.ok(nodes(card, "button")[0].text.content.length <= 30);
});

test("处理中卡：tag + 全宽红色停止按钮，不开 streaming_mode", () => {
  const card: any = buildProcessingCard({ text: "我先读 policy.ts", stopAction: "stop", subtitle: "pi-plugins · 1.2s" });
  assertClean(card, "处理中卡");
  assert.equal(card.header.text_tag_list[0].text.content, "处理中");
  assert.equal(card.config.streaming_mode, undefined);
  const stop = nodes(card, "button")[0];
  assert.equal(stop.type, "danger");
  assert.equal(stop.text.content, "停止生成");
  assert.equal(stop.width, "fill", "单按钮整行");
  assert.equal(stop.icon.token, "stop_outlined");
});

test("已完成卡：生成标题 / 历史 / 解除 一行三个按钮（不再用 overflow 折叠）", () => {
  const card: any = buildCompletedCard({ markdown: "guard 风险摘要", sessionId: "s1", subtitle: "pi-plugins · 6.2s" });
  assertClean(card, "已完成卡");
  assert.equal(card.header.text_tag_list[0].text.content, "已完成");
  // 三个动作一行放下：生成标题 / 历史 / 解除（不用再点「…」再点菜单项）
  assert.deepEqual(nodes(card, "button").map((b: any) => b.text.content), ["生成标题", "历史", "解除"]);
  assert.equal(nodes(card, "overflow").length, 0, "折叠菜单已删除");
  // 同一行 = 一个 column_set 里三列
  const grid = nodes(card, "column_set").find((cs: any) => nodes(cs, "button").length === 3)!;
  assert.equal(grid.columns.length, 3);
  assert.deepEqual(nodes(grid, "button").map((b: any) => b.behaviors[0].value), [
    { a: "cmd", name: "rename", n: nodes(grid, "button")[0].behaviors[0].value.n },
    { a: "replay", last: 1, sid: "s1", n: nodes(grid, "button")[1].behaviors[0].value.n },
    { a: "cmd", name: "unbind", n: nodes(grid, "button")[2].behaviors[0].value.n },
  ]);
  // 统计行（「N 次工具调用」）已移除（用户定案）：正文第一个元素就是回答本身
  const first = card.body.elements[0];
  assert.equal(first.tag, "markdown");
  assert.equal(first.content, "guard 风险摘要");
  const bodyText = JSON.stringify(card.body);
  assert.doesNotMatch(bodyText, /次工具调用|条消息/, "统计行不再出现在完成卡正文");

  const trunc: any = buildCompletedCard({ markdown: "x", sessionId: "s1", truncated: true });
  assertClean(trunc, "已完成卡(截断)");
  assert.ok(nodes(trunc, "button").some((b: any) => /已截断/.test(b.text.content)));

  // 无正文变体：回答已作为原生消息发出，卡上只剩按钮 + 一行去向说明
  const slim: any = buildCompletedCard({ title: "测试会话环境与工具检查", sessionId: "s1", subtitle: "pi-plugins · 6.2s" });
  assertClean(slim, "已完成卡(无正文)");
  assert.equal(slim.header.title.content, "测试会话环境与工具检查", "卡标题就是会话标题，不再写死 Pi");
  assert.equal(slim.header.text_tag_list, undefined, "无正文时不给已完成 tag（绿色 tone 已够）");
  assert.deepEqual(nodes(slim, "button").map((b: any) => b.text.content), ["生成标题", "历史", "解除"]);
  const notes = nodes(slim, "div").map((n: any) => n.text.content);
  assert.deepEqual(notes, [], "无正文不再挂「回答已发在下一条消息里」这类小字");
});

test("回放气泡：user 右侧蓝底、Pi 左侧通栏，带灰色说话人标签，连续同类合并，超预算整体退回平铺", () => {
  const mk = (kind: "user" | "assistant" | "image", text: string): ReplayPiece => ({ kind, markdown: kind === "user" ? `**👤 我**\n${text}` : `**🤖 Pi**\n${text}` });
  // 说话人图标以灰色小字保留在气泡/正文里（用户要求：不然分不清谁说的）
  const { blocks, overflow } = buildReplayBlocks([mk("user", "你好"), mk("assistant", "你好！有什么需要？"), mk("assistant", "第二段")]);
  assert.equal(overflow, false);
  assert.equal(blocks.length, 2, "连续 assistant 合并成一块");
  const bubble: any = blocks[0];
  assert.equal(bubble.tag, "column_set");
  assert.equal(bubble.columns[0].width, "weighted", "左列空位把内容顶到右侧");
  assert.equal(bubble.columns[1].width, "auto");
  assert.equal(bubble.columns[1].background_style, "blue-50", "user 气泡蓝底");
  assert.match(bubble.columns[1].elements[0].content, /👤 我/, "user 气泡带说话人图标");
  assert.match(bubble.columns[1].elements[0].content, /你好/, "正文保留");
  const pi: any = blocks[1];
  assert.equal(pi.tag, "markdown");
  assert.match(pi.content, /🤖 Pi/, "Pi 侧带说话人图标");
  assert.equal((pi.content.match(/🤖 Pi/g) ?? []).length, 2, "合并的每条消息各自带标签（保留消息边界）");
  assert.match(pi.content, /你好！有什么需要？/, "第一条正文保留");
  assert.match(pi.content, /第二段/, "第二条正文保留");

  // 超长页：组件预算守不住 → overflow，调用方退回平铺
  const many = Array.from({ length: 80 }, (_, i) => mk(i % 2 === 0 ? "user" : "assistant", `消息${i}有点长没有意义但需要体积`.repeat(3)));
  const over = buildReplayBlocks(many);
  assert.equal(over.overflow, true);
  assert.deepEqual(over.blocks, []);
});

test("回放卡布局：导航（上一页/下一页）在正文前，动作（返回列表/接管）在正文后", () => {
  const card: any = buildReplayCard({
    title: "帮我做部署回归清单",
    nav: [
      { text: "上一页", action: "replay", args: { cur: "c1_0" } },
      { text: "下一页", action: "replay", args: { cur: "c1_10" } },
    ],
    blocks: [{ tag: "markdown", content: "正文" }],
    buttons: [{ text: "返回列表", action: "sessions_page", args: {} }],
    note: "第 2 / 3 页",
  });
  const grids = card.body.elements.filter((e: any) => e.tag === "column_set");
  assert.equal(grids.length, 1, "顶部导航一行（单按钮的底部动作不需要列包裹）");
  const navLabels = grids[0].columns.map((c: any) => c.elements[0]?.text?.content);
  assert.deepEqual(navLabels, ["上一页", "下一页"], "导航在正文前");
  const tags = card.body.elements.map((e: any) => e.tag);
  assert.deepEqual(tags, ["column_set", "markdown", "button", "div"], "顺序：导航 → 正文 → 动作 → 页码");
  assert.equal(card.body.elements[2].text.content, "返回列表", "动作在正文后");
  assertClean(card, "回放卡(布局)");
});

test("排队卡：黄色 tag + 清空排队（不谎称能撤回单条）", () => {
  const card: any = buildQueuedCard({ text: "再看一下 guard.ts", position: 2, clearAction: "clear_queue" });
  assertClean(card, "排队卡");
  assert.equal(card.header.template, "orange");
  assert.equal(card.header.text_tag_list[0].text.content, "排队中 · 第 2 条");
  assert.match(card.body.elements[0].content, /再看一下 guard\.ts/);
  const btn = nodes(card, "button")[0];
  assert.equal(btn.text.content, "清空排队");
  assert.deepEqual(val(btn), { a: "clear_queue" });
  // 不再解释 clearQueue 是全量清空：按钮叫「清空排队」已经说清了
  const notes = nodes(card, "div").map((n: any) => n.text.content);
  assert.ok(!notes.some((t: string) => /clearQueue|全量清空/.test(t)), `不该出现 SDK 内部细节：${notes.join("|")}`);
});

test("占用卡：只读出口 + 有暂存文本时给「接管并发送」", () => {
  const card: any = buildBusyCard({ reason: "owner = 终端 pi · pid 44712", preview: "继续跑一遍回归", resendAction: "takeover" });
  assertClean(card, "占用卡");
  assert.equal(card.header.template, "red");
  assert.equal(card.header.text_tag_list, undefined, "标题已经说了「会话在别处使用中」，不再用 tag 重复一遍");
  assert.match(card.body.elements[0].content, /继续跑一遍回归/);
  const labels = nodes(card, "button").map((b: any) => b.text.content);
  assert.deepEqual(labels, ["只读查看", "接管并发送"]);
  assert.deepEqual(val(nodes(card, "button")[1]), { a: "takeover" });
  // 不再写「等占用释放 / 接管后上下文会失步」这类说明性小字（用户定案：卡上按钮已经说清能做什么）
  const notes = nodes(card, "div").map((n: any) => n.text.content);
  assert.deepEqual(notes, [], "占用卡不再挂任何小字");
  assert.match(nodes(card, "markdown")[0].content, /这条消息还没有发出/, "只留「这条还没发出」这个事实");

  const noPreview: any = buildBusyCard({ reason: "会话未绑定" });
  assertClean(noPreview, "占用卡(无暂存)");
  assert.deepEqual(nodes(noPreview, "button").map((b: any) => b.text.content), ["只读查看"], "没有暂存文本就不给接管按钮");
});

test("首页卡：带项目列表时，项目行可直接点进", () => {
  const card: any = buildHomeCard(
    { project: "pi-plugins", sessionName: "新会话（未命名）", bound: true },
    { rows: [
      { value: "p:/w/a", name: "a项目", meta: "最近 今天 10:20", bound: true },
      { value: "p:/w/b", name: "b项目", meta: "最近 12-09 10:51", bound: false },
    ], total: 43 },
  );
  assertClean(card, "首页卡+项目");
  assert.equal(nodes(card, "overflow").length, 0, "首页不再有折叠菜单");
  assert.equal(nodes(card, "button").length >= 4, true, "两行动作按钮都画出来");
  // 项目行：整行回调 project_enter（项目只从 /project 这一层进）
  const rows = nodes(card, "interactive_container");
  assert.equal(rows.length, 2);
  assert.equal(val(rows[0]).a, "project_enter");
  assert.match(JSON.stringify(card), /共 43 个/);
});

test("组件数上限：满页列表卡不得超过飞书 200 组件（回归：20 行 = 213 → 点「进入」被 11310 拒掉）", () => {
  // 两个列表都是单行行结构 + 固定 LIST_PAGE_SIZE 行/页
  assert.equal(LIST_PAGE_SIZE, 5, "两个列表都固定 5 行/页");

  const row = (i: number) => ({
    id: `s${i}`,
    path: `/p/s${i}.jsonl`,
    title: `会话标题 ${i}`,
    meta: "今天 14:06 · 1234 条 · 2 个分支 · 已压缩 3 · zt_gacydmx",
    bound: false,
  });
  const n = LIST_PAGE_SIZE;
  const full: any = buildResumeCard({ projectLabel: "zt_gacydmx", cwd: "/w", rows: Array.from({ length: n }, (_, i) => row(i)), page: 0, pages: 12, bindingName: "x" });
  assert.ok(countCardComponents(full) <= CARD_MAX_COMPONENTS, `满页会话卡 ${countCardComponents(full)} 组件 > ${CARD_MAX_COMPONENTS}`);
  assertClean(full, "满页会话卡");

  const proj: any = buildProjectListCard({
    rows: Array.from({ length: n }, (_, i) => ({ value: `p:/w${i}`, name: `proj${i}`, meta: "最近 今天 08:58", bound: false })),
    page: 0,
    pages: 3,
    totalProjects: 43,
  });
  assert.ok(countCardComponents(proj) <= CARD_MAX_COMPONENTS, `满页项目卡 ${countCardComponents(proj)} 组件 > ${CARD_MAX_COMPONENTS}`);
  assertClean(proj, "满页项目卡");
});

test("溢出保护：行数传多了也会被截到预算内（绝不发一张飞书必拒的卡）", () => {
  // 行按钮不再带图标后每行 7 个组件，25 行不再超限；40 行（280+ 组件）才能再次触达预算
  const row = (i: number) => ({ id: `s${i}`, path: `/p/s${i}.jsonl`, title: `会话 ${i}`, meta: "今天 · 7 条", bound: false });
  const over: any = trimToComponentBudget(buildResumeCard({ projectLabel: "x", cwd: "/w", rows: Array.from({ length: 40 }, (_, i) => row(i)), page: 0, pages: 20 }));
  assert.ok(countCardComponents(over) <= CARD_MAX_COMPONENTS, `截断后仍超限：${countCardComponents(over)}`);
  assertClean(over, "截断后的会话卡");
  // 只整行删，不删半行：剩下的都是完整 interactive_container
  const rows = over.body.elements.filter((e: any) => e.tag === "interactive_container");
  assert.ok(rows.length > 0 && rows.length < 40, `应保留部分行，实际 ${rows.length}`);
  for (const r of rows) assert.ok(Array.isArray(r.elements) && r.elements.length > 0, "被截断的行结构不完整");
});

test("空回答兜底：模型错误优先于「（无文本输出）」（回归：429 额度超限时用户一脸茫然）", () => {
  assert.equal(emptyAnswerText(false, undefined), "（无文本输出）");
  assert.equal(emptyAnswerText(true, "429 rate_limit_error"), "（已停止）", "用户主动停的不算错误");
  assert.match(emptyAnswerText(false, "429: Trae CN: Your requests have exceeded the quota"), /模型没有返回内容.*429/);
});
