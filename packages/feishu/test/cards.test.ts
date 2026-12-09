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
  COMPLETED_OVERFLOW,
  HOME_OVERFLOW,
  countCardComponents,
  trimToComponentBudget,
} from "../src/cards/build";
import {
  CARD_MAX_COMPONENTS,
  PROJECT_ROW_COMPONENTS,
  SESSION_ROW_COMPONENTS,
  listPageSize,
} from "../src/core/constants";
import { parseInbound } from "../src/feishu/inbound";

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

test("首页卡：2 主按钮（1 行）+ overflow 4 项", () => {
  const card: any = buildHomeCard({ project: "pi-plugins", sessionName: "guard 风险评估", model: "trae-cn/deepseek-v4.1", bound: true });
  assertClean(card, "首页卡");

  const grids = nodes(card, "column_set").filter((c) => c.columns?.some((col: any) => nodes(col, "button").length > 0));
  assert.equal(grids.length, 1, "2 个主按钮排 1 行");
  for (const g of grids) {
    assert.equal(g.flex_mode, "none", "不用 stretch（窄屏会把 2×2 变成 4 行）");
    assert.equal(g.columns.length, 2);
    for (const c of g.columns) assert.equal(c.weight, 1);
  }
  const mainButtons = nodes(card, "button");
  // 「回放当前会话」「模型 / 思考」已从菜单移除（回放走会话列表行点击，模型走 /model）
  assert.deepEqual(mainButtons.map((b: any) => b.text.content), ["新建会话", "会话列表"]);
  assert.ok(mainButtons.every((b: any) => b.icon?.tag === "standard_icon"), "主按钮带官方图标");

  const ovf = nodes(card, "overflow")[0];
  assert.deepEqual(ovf.options.map((o: any) => o.value), HOME_OVERFLOW.map((o) => o.value));
  assert.equal(ovf.options.length, 4, "「导出 HTML」已移除");
  assert.deepEqual(ovf.options.map((o: any) => o.text.content), ["命名会话", "插话", "停止生成", "解除绑定"]);

  // 状态块 + 标签
  assert.equal(card.header.text_tag_list[0].text.content, "在线");
  assert.match(card.body.elements[0].content, /当前会话.*guard 风险评估.*模型.*deepseek-v4\.1/);
  assert.doesNotMatch(card.body.elements[0].content, /high/, "推理档位不再展示");
});

test("首页卡未绑定：标签为「未绑定」+ 提示 /new /sessions", () => {
  const card: any = buildHomeCard({ bound: false });
  assertClean(card, "首页卡(未绑定)");
  assert.equal(card.header.text_tag_list[0].text.content, "未绑定");
  assert.match(card.body.elements[0].content, /未绑定.*\/new.*\/sessions/);
  assert.equal(card.header.subtitle.content, "pi · 未绑定", "无项目时用 pi 兜底");
});

test("项目列表卡：行 = 整行进入项目 + 行内「进入」按钮，无 select_static", () => {
  const card: any = buildProjectListCard({
    rows: [
      { value: "p:__all__", name: "最近（全部项目）", meta: "1144 个会话 · 跨项目按最近活跃排序", bound: false },
      { value: "p:/Users/sny/pi-plugins", name: "pi-plugins", meta: "12 个会话 · 最近 今天 14:06 · 绑定中", bound: true },
      { value: "p:/Users/sny/other", name: "other", meta: "3 个会话 · 最近 12-05 09:12", bound: false },
    ],
    page: 0,
    pages: 3,
    totalProjects: 46,
    totalSessions: 1144,
    bindingName: "guard 风险评估",
  });
  assertClean(card, "项目列表卡");

  assert.equal(card.header.title.content, "会话列表 · 选择项目");
  assert.equal(card.header.subtitle.content, "46 个项目 · 1144 个会话");
  assert.equal(card.header.text_tag_list[0].text.content, "绑定中：guard 风险评估");
  // 项目不再用下拉（46 个选项超出 select_static 安全区）
  assert.equal(nodes(card, "select_static").length, 0);

  const rows = nodes(card, "interactive_container");
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.has_border, true);
    assert.equal(r.elements[0].tag, "column_set");
    assert.equal(r.elements[0].columns[0].width, "weighted");
    assert.equal(r.elements[0].columns[1].width, "auto");
    // 整行点击 = 进入该项目
    assert.equal(r.behaviors[0].value.a, "sessions_project");
  }
  // 「最近」行置顶且无「进入」按钮之外的特例；绑定项目行白底 + 无按钮
  assert.equal(rows[0].behaviors[0].value.cwd, "p:__all__");
  assert.equal(nodes(rows[1], "button").length, 0);
  assert.equal(rows[1].background_style, "white");
  assert.equal(nodes(rows[0], "button")[0].text.content, "进入");
  assert.equal(nodes(rows[0], "button")[0].behaviors[0].value.a, "sessions_project");

  // 翻页走 sessions_projects（不是会话级 sessions_page）
  const next = nodes(card, "button").find((b: any) => b.text.content === "下一页");
  assert.deepEqual(val(next), { a: "sessions_projects", page: 1, kw: "" });
});

test("项目列表卡：带关键词时 kw 必须随行带到会话列表（回归：以前点进去搜索就丢了）", () => {
  const card: any = buildProjectListCard({
    rows: [{ value: "p:/w/a", name: "a", meta: "3 个会话", bound: false }],
    page: 0,
    pages: 1,
    totalProjects: 1,
    totalSessions: 3,
    keyword: "部署",
  });
  assertClean(card, "项目列表卡(关键词)");
  // 提示词说明是「只列命中项目」
  const notes = card.body.elements.filter((e: any) => e.tag === "div" && e.text?.tag === "plain_text").map((e: any) => e.text.content);
  assert.ok(notes.some((t: string) => /只列出命中的项目/.test(t)), `提示未更新：${notes.join("|")}`);
  // 整行回调与「进入」按钮都带 kw
  const r = nodes(card, "interactive_container")[0];
  assert.equal(r.behaviors[0].value.a, "sessions_project");
  assert.equal(r.behaviors[0].value.kw, "部署");
  assert.equal(nodes(r, "button")[0].behaviors[0].value.kw, "部署");
  // 无关键词时不带空 kw（避免 url/值噪音）
  const plain: any = buildProjectListCard({ rows: [{ value: "p:/w/a", name: "a", meta: "1", bound: false }], page: 0, pages: 1, totalProjects: 1, totalSessions: 1 });
  assert.equal(nodes(plain, "interactive_container")[0].behaviors[0].value.kw, undefined);
});

test("会话列表卡：行 = 整行回放 + 行内「继续」，带「返回项目」", () => {
  const card: any = buildResumeCard({
    projectLabel: "pi-plugins",
    projectValue: "p:/Users/sny/pi-plugins",
    total: 12,
    rows: [row(), row({ id: "s2", path: "/p/s2.jsonl", title: "ssh 发布回归清单", meta: "12-05 · 3295 条 · 2 分支" }), row({ id: "s3", path: "/p/s3.jsonl", title: "db 方言重构", meta: "12-04 · 412 条", bound: true })],
    page: 0,
    pages: 2,
    bindingName: "db 方言重构",
  });
  assertClean(card, "会话列表卡");

  // 标题不再叫「恢复会话」：跟菜单按钮「会话列表」一致
  assert.equal(card.header.title.content, "会话列表");
  assert.equal(card.header.subtitle.content, "pi-plugins · 12 个");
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
  }
  // 绑定中的行用白底 + grey 边，其余 blue-50 + blue-100
  assert.equal(rows[2].background_style, "white");
  assert.equal(rows[2].border_color, "grey");
  assert.equal(rows[0].background_style, "blue-50");
  assert.equal(rows[0].border_color, "blue-100");
  // 绑定中的行不给「继续」按钮；其余行按钮文案是「继续」（不是「绑定」）
  assert.equal(nodes(rows[2], "button").length, 0);
  assert.equal(nodes(rows[0], "button")[0].text.content, "继续");
  assert.equal(nodes(rows[0], "button")[0].behaviors[0].value.a, "open");

  // 翻页按钮带回当前项目，避免翻页跳回别的项目
  const next = nodes(card, "button").find((b: any) => b.text.content === "下一页");
  assert.deepEqual(val(next), { a: "sessions_page", page: 1, kw: "", cwd: "p:/Users/sny/pi-plugins" });
  // 回上一级
  const back = nodes(card, "button").find((b: any) => b.text.content === "返回项目");
  assert.deepEqual(val(back), { a: "sessions_projects", page: 0, kw: "" });
  assert.equal(card.header.text_tag_list[0].text.content, "绑定中：db 方言重构");
});

test("会话列表卡：单项目单页时只留「返回项目」，无翻页按钮", () => {
  const card: any = buildResumeCard({ projectLabel: "pi-plugins", projectValue: "p:/x", total: 1, rows: [row()], page: 0, pages: 1 });
  assertClean(card, "会话列表卡(单页)");
  assert.equal(nodes(card, "select_static").length, 0);
  const labels = nodes(card, "button").map((b: any) => b.text.content);
  assert.deepEqual(labels, ["继续", "返回项目"]);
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
  for (const cmd of ["/new", "/sessions", "/switch", "/name", "/model", "/stop", "/steer", "/replay", "/unbind", "/home"]) {
    assert.match(text, new RegExp(cmd.replace("/", "\\/")), `命令清单缺 ${cmd}`);
  }
  // 旧名要告知仍可用，不能让人以为敲 /resume 就报未知命令
  assert.match(text, /一个命令只有一种写法/);
  // 帮助卡里的每条命令必须能被 parser 真的识别（防止文档写了但代码没实现）
  const heads = [...text.matchAll(/`(\/[a-z]+)/g)].map((m) => m[1]);
  for (const h of new Set(heads)) {
    assert.notEqual((parseInbound(h) as any).command.name, "unknown", `帮助卡列了未实现的命令 ${h}`);
  }
  // 斜杠命令里要有 /home 与 /help 两个入口
  assert.match(text, /`\/home`/);
  assert.match(text, /`\/help`/);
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
  const card: any = buildProcessingCard({ text: "我先读 policy.ts", stopAction: "stop", subtitle: "pi-plugins · 1.2s · 0 次工具" });
  assertClean(card, "处理中卡");
  assert.equal(card.header.text_tag_list[0].text.content, "处理中");
  assert.equal(card.config.streaming_mode, undefined);
  const stop = nodes(card, "button")[0];
  assert.equal(stop.type, "danger");
  assert.equal(stop.text.content, "停止生成");
  assert.equal(stop.width, "fill", "单按钮整行");
  assert.equal(stop.icon.token, "stop_outlined");
});

test("已完成卡：只留「回放」+ overflow 次要操作 + 截断引导", () => {
  const card: any = buildCompletedCard({ markdown: "guard 风险摘要", toolLines: ["read policy.ts", "bash grep"], sessionId: "s1", subtitle: "pi-plugins · 6.2s · 2 次工具", overflow: COMPLETED_OVERFLOW });
  assertClean(card, "已完成卡");
  assert.equal(card.header.text_tag_list[0].text.content, "已完成");
  // 「继续」只是把字面量「继续」当消息发出去（替用户说话）；「从这里重试」= 分叉，回放页里有入口
  assert.deepEqual(nodes(card, "button").map((b: any) => b.text.content), ["回放"]);
  assert.equal(nodes(card, "button")[0].width, "fill", "单按钮整行");
  const ovf = nodes(card, "overflow")[0];
  assert.deepEqual(ovf.options.map((o: any) => o.value), ["cmd:name", "cmd:unbind"], "「导出 HTML」已移除");
  // 工具行不带 emoji
  const toolMd = card.body.elements[0];
  assert.equal(toolMd.tag, "markdown");
  assert.ok(!/\p{Extended_Pictographic}/u.test(toolMd.content));

  const trunc: any = buildCompletedCard({ markdown: "x", sessionId: "s1", truncated: true });
  assertClean(trunc, "已完成卡(截断)");
  assert.ok(nodes(trunc, "button").some((b: any) => /已截断/.test(b.text.content)));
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
  assert.match(nodes(card, "div").at(-1).text.content, /插话/);
});

test("占用卡：只读出口 + 有暂存文本时给「接管并发送」", () => {
  const card: any = buildBusyCard({ reason: "owner = 终端 pi · pid 44712", preview: "继续跑一遍回归", resendAction: "takeover", canTakeover: true });
  assertClean(card, "占用卡");
  assert.equal(card.header.template, "red");
  assert.equal(card.header.text_tag_list[0].text.content, "占用中");
  assert.match(card.body.elements[0].content, /继续跑一遍回归/);
  const labels = nodes(card, "button").map((b: any) => b.text.content);
  assert.deepEqual(labels, ["只读查看", "接管并发送"]);
  assert.deepEqual(val(nodes(card, "button")[1]), { a: "takeover" });
  const notes = nodes(card, "div").map((n: any) => n.text.content);
  assert.ok(notes.some((t: string) => /30 分钟/.test(t)), "暂存有效期要写在卡上");
  assert.ok(notes.some((t: string) => /接管后那边.*失步/.test(t)), "要说明接管的风险");

  const noPreview: any = buildBusyCard({ reason: "会话未绑定" });
  assertClean(noPreview, "占用卡(无暂存)");
  assert.deepEqual(nodes(noPreview, "button").map((b: any) => b.text.content), ["只读查看"], "没有暂存文本就不给接管按钮");
});

test("首页卡：带项目列表时，项目行可直接点进", () => {
  const card: any = buildHomeCard(
    { project: "pi-plugins", sessionName: "新会话（未命名）", bound: true },
    { rows: [
      { value: "p:/w/a", name: "a项目", meta: "3 个会话 · 最近 今天 10:20", bound: true },
      { value: "p:/w/b", name: "b项目", meta: "1 个会话", bound: false },
    ], total: 43 },
  );
  assertClean(card, "首页卡+项目");
  const overflow = nodes(card, "overflow")[0];
  assert.equal(overflow.options.length, 4, "导出 HTML 已移除");
  assert.equal(nodes(card, "button").length >= 2, true);
  // 项目行：整行回调 sessions_project
  const rows = nodes(card, "interactive_container");
  assert.equal(rows.length, 2);
  assert.equal(val(rows[0]).a, "sessions_project");
  assert.match(JSON.stringify(card), /共 43 个/);
});

test("组件数上限：满页列表卡不得超过飞书 200 组件（回归：20 行 = 213 → 点「进入」被 11310 拒掉）", () => {
  // 实测单行会话 = 8 个组件（双行项目行 = 10）；页大小必须按预算算，不能写死
  assert.equal(SESSION_ROW_COMPONENTS, 8, "行组件数变了要同步 constants 里的估算");
  assert.equal(PROJECT_ROW_COMPONENTS, 10);
  assert.equal(listPageSize(SESSION_ROW_COMPONENTS), 20);
  assert.equal(listPageSize(PROJECT_ROW_COMPONENTS), 16);

  const row = (i: number) => ({
    id: `s${i}`,
    path: `/p/s${i}.jsonl`,
    title: `会话标题 ${i}`,
    meta: "📌 置顶 · 今天 14:06 · 1234 条 · 2 个分支 · 已压缩 3 · 绑定中 · zt_gacydmx",
    bound: false,
  });
  const n = listPageSize(SESSION_ROW_COMPONENTS);
  const full: any = buildResumeCard({ projectLabel: "zt_gacydmx", projectValue: "p:/w", total: 205, rows: Array.from({ length: n }, (_, i) => row(i)), page: 0, pages: 12, bindingName: "x" });
  assert.ok(countCardComponents(full) <= CARD_MAX_COMPONENTS, `满页会话卡 ${countCardComponents(full)} 组件 > ${CARD_MAX_COMPONENTS}`);
  assertClean(full, "满页会话卡");

  const proj: any = buildProjectListCard({
    rows: Array.from({ length: listPageSize(PROJECT_ROW_COMPONENTS) }, (_, i) => ({ value: `p:/w${i}`, name: `proj${i}`, meta: "205 个会话 · 最近 今天 08:58 · 绑定中", bound: false })),
    page: 0,
    pages: 3,
    totalProjects: 43,
    totalSessions: 1156,
  });
  assert.ok(countCardComponents(proj) <= CARD_MAX_COMPONENTS, `满页项目卡 ${countCardComponents(proj)} 组件 > ${CARD_MAX_COMPONENTS}`);
  assertClean(proj, "满页项目卡");
});

test("溢出保护：行数传多了也会被截到预算内（绝不发一张飞书必拒的卡）", () => {
  const row = (i: number) => ({ id: `s${i}`, path: `/p/s${i}.jsonl`, title: `会话 ${i}`, meta: "今天 · 7 条", bound: false });
  const over: any = trimToComponentBudget(buildResumeCard({ projectLabel: "x", projectValue: "p:/w", total: 500, rows: Array.from({ length: 25 }, (_, i) => row(i)), page: 0, pages: 20 }));
  assert.ok(countCardComponents(over) <= CARD_MAX_COMPONENTS, `截断后仍超限：${countCardComponents(over)}`);
  assertClean(over, "截断后的会话卡");
  // 只整行删，不删半行：剩下的都是完整 interactive_container
  const rows = over.body.elements.filter((e: any) => e.tag === "interactive_container");
  assert.ok(rows.length > 0 && rows.length < 25, `应保留部分行，实际 ${rows.length}`);
  for (const r of rows) assert.ok(Array.isArray(r.elements) && r.elements.length > 0, "被截断的行结构不完整");
});
