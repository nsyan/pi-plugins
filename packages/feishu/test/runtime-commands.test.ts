import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "../src/core/config";
import { FeishuRuntime } from "../src/runtime";
import { countCardComponents } from "../src/cards/build";
import { CARD_MAX_COMPONENTS, INDEX_DEBOUNCE_MS, LIST_PAGE_SIZE } from "../src/core/constants";

/**
 * 命令 → 卡片 的端到端链路（真 FeishuRuntime + 假 channel，不跑模型）。
 * 覆盖两件事：
 *   ① B 方案改名后 /sessions /replay /unbind 真的走对了分支（不是只改了 parser）；
 *   ② `/sessions 关键词` 这个真 bug —— 以前关键词被丢在项目列表页，什么也搜不出来。
 */
const HEADER = (id: string, cwd: string) => ({
  type: "session",
  id,
  cwd,
  timestamp: new Date().toISOString(),
});

const userMsg = (id: string, parentId: string | null, text: string) => ({
  type: "message",
  id,
  parentId,
  message: { role: "user", content: [{ type: "text", text }] },
});

/** 卡片里所有指定 tag 的节点（测试断言用：form/input/button…） */
function collect(card: any, tag: string): any[] {
  const out: any[] = [];
  const walk = (n: any): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    if (n.tag === tag) out.push(n);
    for (const v of Object.values(n)) walk(v);
  };
  walk(card);
  return out;
}

function setup(opts: { bind?: boolean | "empty" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rt-cmd-"));
  const agentDir = join(root, "agent");
  const sessionsDir = join(agentDir, "sessions");
  const projA = join(root, "proj-a");
  const projB = join(root, "proj-b");
  for (const d of [join(agentDir, "extensions"), projA, projB, sessionsDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), "{}\n");
  process.env.PI_AGENT_DIR = agentDir;

  // 两个项目各一个会话：A 的首条消息含「部署」，B 的含「回放」
  const write = (proj: string, id: string, first: string) => {
    const dir = join(sessionsDir, `--${proj.replace(/^\//, "").replace(/\//g, "-")}--`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(
      path,
      [HEADER(id, proj), userMsg(`${id}-m1`, id, first)].map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    return path;
  };
  const pathA = write(projA, "sess-a", "帮我做部署回归清单");
  const pathB = write(projB, "sess-b", "看看回放渲染");
  // 只有 header 没有消息的会话：自动命名用它测「无可用内容」分支（不会触到模型/网络）
  const pathEmpty = join(
    join(sessionsDir, `--${projA.replace(/^\//, "").replace(/\//g, "-")}--`),
    "sess-empty.jsonl",
  );
  writeFileSync(pathEmpty, JSON.stringify(HEADER("sess-empty", projA)) + "\n");

  const configDir = join(root, "feishu");
  mkdirSync(configDir, { recursive: true });
  saveConfig({ ...DEFAULT_CONFIG, ownerOpenId: "ou_owner", ownerChatId: "oc_chat", defaultCwd: projA }, join(configDir, "config.json"));
  writeFileSync(join(configDir, "ownership.json"), `${JSON.stringify({ version: 1, sessions: {} })}\n`);
  // 预置绑定：改名 / 自动命名都要求先有绑定（bind() 在 FeishuRuntime 构造器里读盘）。
  // 传 true 绑 pathA；传字符串绑指定会话文件（如 pathEmpty，测自动命名的空会话分支）。
  if (opts.bind) {
    const bound = typeof opts.bind === "string" ? opts.bind : pathA;
    writeFileSync(
      join(configDir, "bindings.json"),
      JSON.stringify({ version: 1, chats: { oc_chat: { sessionPath: bound, cwd: projA, updatedAt: new Date().toISOString() } } }),
    );
  }

  const sent: { chatId: string; input: Record<string, unknown>; messageId: string }[] = [];
  const updates: { id: string; card: any; at: number }[] = [];
  const handlers: Record<string, (x: never) => void> = {};
  const channel = {
    on(h: Record<string, (x: never) => void>) { Object.assign(handlers, h); return () => {}; },
    async send(chatId: string, input: Record<string, unknown>) {
      const m = { chatId, input, messageId: `om_fake_${sent.length}` };
      sent.push(m);
      return m;
    },
    async updateCard(id: string, card: Record<string, unknown>) {
      updates.push({ id, card, at: Date.now() });
      // 页内导航（翻页/进入/返回/回放翻页）走 patch 不产新消息：
      // 测试要“用户最终看到的卡”，所以 patch 也计一笔（与 sent 同形状）
      sent.push({ chatId: "oc_chat", input: { card }, messageId: id });
    },
    async start() {}, async stop() {}, async connect() {}, async disconnect() {},
  };
  const rt = new FeishuRuntime({ channel: channel as never, paths: { configDir, sessionsDir, agentDir }, log: () => {} });
  const cleanup = async () => { await rt.stop().catch(() => {}); rmSync(root, { recursive: true, force: true }); };

  const send = async (content: string) => {
    sent.length = 0;
    void handlers.message({ chatId: "oc_chat", chatType: "p2p", senderId: "ou_owner", content, messageId: `om_in_${Math.random()}` } as never);
    for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    return sent;
  };
  const title = (s: { input: Record<string, unknown> }) =>
    (s.input as { card?: { header?: { title?: { content?: string } } } }).card?.header?.title?.content;
  const textOf = (s: { input: Record<string, unknown> }) => (s.input as { text?: string }).text;
  const allText = (s: { input: Record<string, unknown> }) => JSON.stringify(s.input);

  /** 造第二个 runtime（模拟 daemon 重启）：同一份配置目录，新的假 channel */
  const restart = (): { rt: FeishuRuntime; sent: { chatId: string; input: Record<string, unknown>; messageId: string }[]; updates: { id: string; card: any; at: number }[] } => {
    const s2: { chatId: string; input: Record<string, unknown>; messageId: string }[] = [];
    const u2: { id: string; card: any; at: number }[] = [];
    const ch = {
      on() { return () => {}; },
      async send(chatId: string, input: Record<string, unknown>) {
        const m = { chatId, input, messageId: `om_restart_${s2.length}` };
        s2.push(m);
        return m;
      },
      async updateCard(id: string, card: Record<string, unknown>) {
        u2.push({ id, card, at: Date.now() });
        s2.push({ chatId: "oc_chat", input: { card }, messageId: id });
      },
      async start() {}, async stop() {}, async connect() {}, async disconnect() {},
    };
    const rt2 = new FeishuRuntime({ channel: ch as never, paths: { configDir, sessionsDir, agentDir }, log: () => {} });
    return { rt: rt2, sent: s2, updates: u2 };
  };
  return { rt, handlers, sent, updates, cleanup, send, title, textOf, allText, pathA, pathB, pathEmpty, projA, projB, sessionsDir, configDir, agentDir, restart };
}

test("/sessions：纯会话列表（跨项目按会话时间倒序），不再弹项目列表", async () => {
  const { rt, cleanup, send, title, allText } = setup();
  try {
    await rt.start();
    const sent = await send("/sessions");
    assert.equal(title(sent[0]), "会话列表", "sessions = 会话，第一屏就该是会话");
    // 跨项目视图必须在行里标出项目名，否则同名会话分不清
    assert.match(allText(sent[0]), /proj-a/);
    assert.match(allText(sent[0]), /proj-b/);
    // 卡上有搜索框（跨项目作用域），但没有「返回项目」——这一层没有上一级
    const card = (sent[0].input as any).card;
    assert.equal(collect(card, "form").length, 1, "会话卡要有搜索框");
    assert.equal(collect(card, "input")[0].name.startsWith("q:sessions:all:"), true, `scope 应是 all：${collect(card, "input")[0].name}`);
    assert.equal(collect(card, "button").some((b: any) => b.text.content === "返回项目"), false, "跨项目视图不该有「返回项目」");
  } finally {
    await cleanup();
  }
});

test("/project：纯项目列表（按项目内最新会话排序），点进去才是会话", async () => {
  const { rt, cleanup, send, title, allText } = setup();
  try {
    await rt.start();
    const sent = await send("/project");
    assert.equal(title(sent[0]), "项目列表");
    const card = (sent[0].input as any).card;
    assert.equal(collect(card, "form").length, 1, "项目卡要有搜索框");
    assert.match(collect(card, "input")[0].name, /^q:projects:all:\d+$/);
    // 项目搜索只认项目名/路径：组内会话名/首条消息不参与（那是 /sessions 的事）
    assert.doesNotMatch(allText(sent[0]), /帮我做部署回归清单/);
  } finally {
    await cleanup();
  }
});

test("/project 关键词：只按项目名/路径过滤，不拿组内会话名凑命中", async () => {
  const { rt, cleanup, send, title, allText, projA } = setup();
  try {
    await rt.start();
    const byName = await send("/project proj-a");
    assert.equal(title(byName[0]), "项目列表");
    assert.match(allText(byName[0]), new RegExp(projA.split("/").pop()!), "项目名命中");
    const bySession = await send("/project 部署");
    // 「部署」只在 proj-a 的会话首条消息里：项目列表不该因此命中
    assert.doesNotMatch(allText(bySession[0]), /interactive_container/, "项目搜索不该被会话内容带出命中");
  } finally {
    await cleanup();
  }
});

test("/sessions 关键词：直接出跨项目命中列表（回归：以前关键词被丢掉，什么都搜不到）", async () => {
  const { rt, cleanup, send, title, allText } = setup();
  try {
    await rt.start();
    const sent = await send("/sessions 部署");
    // 以前这里会是一张项目列表卡（且项目没过滤）；现在必须是会话列表卡
    assert.equal(title(sent[0]), "会话列表", `期望会话列表卡，实际 ${title(sent[0])}`);
    assert.match(allText(sent[0]), /帮我做部署回归清单/, "应命中 sess-a 的首条消息");
    assert.doesNotMatch(allText(sent[0]), /看看回放渲染/, "不应带出不相关的会话");
  } finally {
    await cleanup();
  }
});

test("/sessions 关键词 命中 0 条：给带搜索框的卡 + 卡内说明（不再发第二条纯文本把搜索框弄丢）", async () => {
  const { rt, cleanup, send, title, allText } = setup();
  try {
    await rt.start();
    const sent = await send("/sessions 绝不存在的关键词");
    assert.equal(title(sent[0]), "会话列表", "0 命中也要是一张能继续操作的卡");
    assert.match(allText(sent[0]), /没有会话名或首条消息含/, "卡内要说明搜了哪一层");
    assert.equal(collect((sent[0].input as any).card, "input").length, 1, "输入框要留着，方便改词重搜");
  } finally {
    await cleanup();
  }
});

test("点「进入」大项目（205 个会话）必须真发出卡片，不能被飞书 200 组件上限拒掉", async () => {
  const { rt, handlers, cleanup, sent, title, sessionsDir } = setup();
  try {
    await rt.start();
    // 造 205 个会话：回归用户实际场景（zt_gacydmx 205 个），20 行/页时会构建出 213 个组件
    const proj = join(sessionsDir, "--bulk-proj--");
    mkdirSync(proj, { recursive: true });
    for (let i = 0; i < 205; i++) {
      const id = `bulk-${i}`;
      writeFileSync(
        join(proj, `${id}.jsonl`),
        [
          JSON.stringify({ type: "session", id, cwd: "/bulk/proj", timestamp: new Date().toISOString() }),
          JSON.stringify({ type: "message", id: `${id}-m`, parentId: id, message: { role: "user", content: [{ type: "text", text: `批量会话 ${i}` }] } }),
        ].join("\n") + "\n",
      );
    }
    // 索引刷新有 INDEX_DEBOUNCE_MS(2s) 节流：等过窗口，否则刚建的文件进不了索引（假绿）
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    sent.length = 0;
    void handlers.message({ chatId: "oc_chat", chatType: "p2p", senderId: "ou_owner", content: "/project", messageId: "om_bulk_1" } as never);
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(title(sent[0]), "项目列表");

    // 点「进入」这个大项目（再等过窗口，保证 205 条都在索引里）
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    sent.length = 0;
    void (handlers as any).cardAction({
      messageId: "om_bulk_card",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "project_enter", cwd: "p:/bulk/proj" } },
    });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(sent.length > 0, "点「进入」后必须发卡（发不出 = 用户看到「点了没反应」）");
    assert.equal(title(sent[0]), "会话列表");
    const card = (sent[0].input as any).card;
    const n = countCardComponents(card);
    const rows = (card.body.elements as any[]).filter((e) => e.tag === "interactive_container").length;
    // 两个都必须成立：组件数在飞书硬上限内，且确实渲染了接近满页的行（不是被截成 1 行）
    assert.ok(n <= CARD_MAX_COMPONENTS, `组件数 ${n} 超限，飞书会 11310 拒绝（用户看到的就是「点了没反应」）`);
    assert.equal(rows, LIST_PAGE_SIZE, `默认只渲染 ${LIST_PAGE_SIZE} 条（实际 ${rows}）`);
  } finally {
    await cleanup();
  }
});

test("会话被 pi-web 占用：点「继续」直接只读展示最新对话，「切换绑定」一键接管（不再给中间占用卡）", async () => {
  const { rt, handlers, cleanup, sent, title, textOf, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 模拟 pi-web 正持有 sess-a（用当前进程 pid，保证判活为 true）；会话文件刚写过 = 活跃，不会被静默判定清掉
    const { readFileSync, writeFileSync: wf } = await import("node:fs");
    const configDir = (rt as any).paths?.configDir ?? join(pathA, "..", "..", "feishu");
    const ownPath = join(process.env.PI_AGENT_DIR!, "..", "feishu", "ownership.json");
    wf(ownPath, JSON.stringify({ version: 1, sessions: { [pathA]: { owner: "other", mode: "web", app: "pi-web", pid: process.pid, since: new Date().toISOString() } } }));
    void configDir;

    sent.length = 0;
    await (handlers as any).cardAction({
      messageId: "om_c",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "open", path: pathA } },
    });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

    assert.ok(sent.length > 0, "被占用时必须回一张卡");
    const card = (sent[0].input as any).card;
    const json = JSON.stringify(card);
    // 关键：不再给中间占用卡——直接就是回放卡（最新一页），「切换绑定」一键接管挂在同一张卡上
    assert.equal(card.header.title.content, "帮我做部署回归清单", "直接是会话回放卡（标题=会话标题）");
    // 卡底不再写「当前只读展示：正被 pi-web(pid) 使用…」（用户定案：废话，占版面）
    assert.doesNotMatch(json, /只读展示/, "不该再写只读展示提示");
    assert.doesNotMatch(json, /pi-web\(pid/, "不该再报占用者 pid");
    assert.match(json, /切换绑定/, "所有会话都能切换绑定进去（占用中自动强制接管）");
    assert.match(json, /"force":"1"/, "占用中的切换绑定必须带 force 标志");
  } finally {
    await cleanup();
  }
});

test("回放是只读的：会话被占用时仍能看历史（不受仲裁拦截）", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    const { writeFileSync: wf } = await import("node:fs");
    const ownPath = join(process.env.PI_AGENT_DIR!, "..", "feishu", "ownership.json");
    wf(ownPath, JSON.stringify({ version: 1, sessions: { [pathA]: { owner: "other", app: "pi-web", pid: process.pid, since: new Date().toISOString() } } }));

    sent.length = 0;
    await (handlers as any).cardAction({
      messageId: "om_r",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "replay", sid: "sess-a", path: pathA } },
    });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

    const json = JSON.stringify(sent[0]?.input ?? {});
    assert.ok(sent.length > 0, "回放必须有响应");
    assert.doesNotMatch(json, /正被 .* 使用/, "回放不该被占用拦住");
    assert.match(json, /帮我做部署回归清单|会话不存在|空会话|尚未落盘/, `回放应进入渲染或说明原因，实际：${json.slice(0, 160)}`);
  } finally {
    await cleanup();
  }
});

test("「历史」默认打开最新一页（回归：last 游标曾落在倒数第二页、第 2 页曾回不去第 1 页）", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 造 11 轮追加对话：1 + 22 = 23 条 → 4 页（REPLAY_PAGE_MAX_ITEMS=6，一页一屏）
    const { writeFileSync: wf, readFileSync: rf } = await import("node:fs");
    const lines = rf(pathA, "utf8").trim().split("\n");
    let parent = "sess-a-m1";
    for (let i = 2; i <= 12; i++) {
      lines.push(JSON.stringify({ type: "message", id: `m${i}u`, parentId: parent, message: { role: "user", content: [{ type: "text", text: `第${i}轮提问` }] } }));
      lines.push(JSON.stringify({ type: "message", id: `m${i}a`, parentId: `m${i}u`, message: { role: "assistant", content: [{ type: "text", text: `第${i}轮回答` }] } }));
      parent = `m${i}a`;
    }
    wf(pathA, lines.join("\n") + "\n");

    sent.length = 0;
    // 完成卡「历史」按钮传的 last 是数字 1（曾因 ==="1" 字符串比较恒 false → 永远从最旧一页看起）
    await (handlers as any).cardAction({ messageId: "om_last", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "replay", last: 1, sid: pathA } } });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const card: any = (sent[0]?.input as any)?.card;
    assert.ok(card, "必须发卡");
    const note = card.body.elements.find((e: any) => e.tag === "div")?.text?.content ?? "";
    assert.match(note, /第 4 \/ 4 页/, `默认最新一页：${note}`);
    assert.match(JSON.stringify(card), /第12轮回答/, "内容是最新一轮");
    // 最后一页顶部有「上一页」（回归：第 2 页曾因 cursor undefined 判定丢失上一页，回不去前一页）
    const top = card.body.elements[0];
    const navLabels = top.tag === "column_set" ? top.columns.map((c: any) => c.elements[0]?.text?.content) : [top.text?.content];
    assert.deepEqual(navLabels, ["上一页"], `顶部导航：${JSON.stringify(navLabels)}`);
    // 底部 = 返回列表 + 切换绑定（本测试未绑定，所有会话都能一键切过去；已在顶部「上一页」是裸按钮，排除掉）
    const collectButtons = (card: any): string[] => {
      const out: string[] = [];
      for (const [i, e] of (card.body?.elements ?? []).entries()) {
        if (i === 0 && e.tag === "button") continue; // 顶部「上一页」裸按钮
        if (e.tag === "button") out.push(e.text.content);
        if (e.tag === "column_set") for (const c of e.columns) if (c.elements[0]?.text?.content) out.push(c.elements[0].text.content);
      }
      return out;
    };
    assert.deepEqual(collectButtons(card), ["返回列表", "切换绑定"], `底部动作：${JSON.stringify(collectButtons(card))}`);
  } finally {
    await cleanup();
  }
});

test("实时镜像：外部写入绑定会话 → 自动推直播卡，连续写入 patch 同一张卡", async () => {
  const { rt, handlers, cleanup, sent, updates, pathA } = setup({ bind: true });
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 外部（模拟终端 pi）追加一轮对话
    const { appendFileSync } = await import("node:fs");
    appendFileSync(
      pathA,
      [
        JSON.stringify({ type: "message", id: "ext-1", parentId: "sess-a-m1", message: { role: "user", content: [{ type: "text", text: "终端里问的问题" }] } }),
        JSON.stringify({ type: "message", id: "ext-2", parentId: "ext-1", message: { role: "assistant", content: [{ type: "text", text: "终端里的回答" }] } }),
      ].map((l) => l + "\n").join(""),
    );
    // 等镜像 tick（MIRROR_TICK_MS=1500）+ 渲染
    for (let i = 0; i < 400 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const card: any = (sent[0]?.input as any)?.card;
    assert.ok(card, "外部写入必须自动推镜像卡");
    assert.match(JSON.stringify(card), /终端里的回答/, "内容是外部刚写的");
    // 用户定案：卡上不再放「只读镜像；发消息即接管」那行小字，只留页码
    assert.doesNotMatch(JSON.stringify(card), /只读镜像/, "不该再出现只读镜像小字");
    assert.match(JSON.stringify(card), /第 \d+ \/ \d+ 页/, "页码仍要保留");
    const firstId = sent[0].messageId;
    assert.ok(firstId, "镜像卡要有 messageId 供后续 patch");

    // 第二次外部写入 → patch 同一张卡（不发新消息刷屏）
    updates.length = 0;
    appendFileSync(pathA, JSON.stringify({ type: "message", id: "ext-3", parentId: "ext-2", message: { role: "user", content: [{ type: "text", text: "终端继续追问" }] } }) + "\n");
    for (let i = 0; i < 400 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(updates.length > 0, "连续写入应 patch 原卡");
    assert.equal(updates[0].id, firstId, "patch 的是同一张直播卡");
    assert.match(JSON.stringify(updates[0].card), /终端继续追问/, "patch 带来了新内容");
  } finally {
    await cleanup();
  }
});

test("镜像不误发：绑定但无外部写入 → 不推卡（回归：daemon 启动不应对每个绑定推卡）", async () => {
  const { rt, cleanup, sent } = setup({ bind: true });
  try {
    await rt.start();
    // 跨过 2 个镜像 tick（MIRROR_TICK_MS=1500）
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 3500));
    assert.equal(sent.length, 0, `没有外部写入不该推任何卡：${JSON.stringify(sent).slice(0, 200)}`);
  } finally {
    await cleanup();
  }
});

test("不留兜底：/resume /menu 这类旧写法在飞书里直接回「未知命令」", async () => {
  const { rt, cleanup, send, textOf } = setup();
  try {
    await rt.start();
    for (const old of ["/resume", "/browse", "/forget", "/menu", "/项目"]) {
      const t = textOf(await send(old).then((s) => s[0]));
      assert.match(t ?? "", /未知命令/, `${old} 应报未知命令，实际：${t}`);
    }
  } finally {
    await cleanup();
  }
});

test("手机接管：会话被 pi-web 占用时，发消息给「接管并发送」，而不是拒绝", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 先绑定到这个会话
    await (handlers as any).cardAction({
      messageId: "om_b",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "open", path: pathA } },
    });
    for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

    // pi-web 占着它
    const { writeFileSync: wf } = await import("node:fs");
    const ownPath = join(process.env.PI_AGENT_DIR!, "..", "feishu", "ownership.json");
    wf(ownPath, JSON.stringify({ version: 1, sessions: { [pathA]: { owner: "other", app: "pi-web", pid: process.pid, since: new Date().toISOString() } } }));

    sent.length = 0;
    void handlers.message({ chatId: "oc_chat", chatType: "p2p", senderId: "ou_owner", content: "手机上接着聊", messageId: "om_t1" } as never);
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

    const json = JSON.stringify(sent[0]?.input ?? {});
    // 关键：给「接管」出口，不是只说「被占用，未发送」
    assert.match(json, /接管并发送/, `占用时应给接管按钮，实际：${json.slice(0, 200)}`);
    assert.doesNotMatch(json, /重发这条/, "旧文案应已被「接管并发送」取代");
  } finally {
    await cleanup();
  }
});

test("「继续」遇到占用：直接只读展示最新对话 + 「切换绑定」一键接管（不再给中间占用卡，翻页不丢）", async () => {
  const { rt, handlers, cleanup, sent, updates, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    const { writeFileSync: wf, readFileSync: rf } = await import("node:fs");
    const ownPath = join(process.env.PI_AGENT_DIR!, "..", "feishu", "ownership.json");
    // 占用 + 造 22 条追加消息（1+22=23 条 → 3 页），验证翻页后卡上状态不丢
    const lines = rf(pathA, "utf8").trim().split("\n");
    let parent = "sess-a-m1";
    for (let i = 2; i <= 12; i++) {
      lines.push(JSON.stringify({ type: "message", id: `m${i}u`, parentId: parent, message: { role: "user", content: [{ type: "text", text: `第${i}轮提问` }] } }));
      lines.push(JSON.stringify({ type: "message", id: `m${i}a`, parentId: `m${i}u`, message: { role: "assistant", content: [{ type: "text", text: `第${i}轮回答` }] } }));
      parent = `m${i}a`;
    }
    wf(pathA, lines.join("\n") + "\n");
    wf(ownPath, JSON.stringify({ version: 1, sessions: { [pathA]: { owner: "other", mode: "web", app: "pi-web", pid: process.pid, since: new Date().toISOString() } } }));

    sent.length = 0;
    await (handlers as any).cardAction({
      messageId: "om_c2",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "open", path: pathA } },
    });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const card: any = (sent[0]?.input as any)?.card;
    assert.ok(card, `应直接给回放卡，实际：${JSON.stringify(sent[0]?.input ?? {}).slice(0, 200)}`);
    const json = JSON.stringify(card);
    assert.doesNotMatch(json, /这个会话正在别处使用/, "不再给中间占用卡");
    assert.equal(card.header.title.content, "帮我做部署回归清单", "直接就是会话的回放卡（标题=会话标题）");
    assert.doesNotMatch(json, /只读展示/, "不该再写只读展示提示（用户定案：废话）");
    assert.match(json, /切换绑定/, "所有会话都能切换绑定进去");
    assert.match(json, /"force":"1"/, "占用中的切换绑定自动带 force（一键接管）");

    // 翻页（上一页）→ 卡上状态必须原样带回：提示与切换按钮不能丢（回归：曾翻一页就丢）
    // evt.messageId 必须是被 patch 卡的真实 id（真实飞书回调如此）：#replayExtras 按它找回占用提示
    const cardMessageId = sent[0].messageId;
    sent.length = 0;
    const prevBtn = (() => {
      for (const e of card.body.elements) {
        if (e.tag === "button" && e.text.content === "上一页") return e;
        if (e.tag === "column_set") for (const c of e.columns) if (c.elements[0]?.text?.content === "上一页") return c.elements[0];
      }
      return undefined;
    })();
    assert.ok(prevBtn, "3 页的会话顶部应有上一页");
    await (handlers as any).cardAction({
      messageId: cardMessageId,
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: prevBtn.behaviors[0].value },
    });
    for (let i = 0; i < 300 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(updates.length > 0, "上一页应 patch 原卡");
    const patched = JSON.stringify(updates[0].card);
    assert.doesNotMatch(patched, /只读展示/, "只读提示已删，翻页也不该冒出来");
    assert.match(patched, /切换绑定/, "切换绑定翻页后还在");
    assert.match(patched, /"force":"1"/, "force 标志也在");
  } finally {
    await cleanup();
  }
});

test("点「继续」打开会话：直接回放最新一页，不再发「已切换」中间卡", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    sent.length = 0;
    await (handlers as any).cardAction({
      messageId: "om_o",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "open", path: pathA } },
    });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const card: any = (sent[0]?.input as any)?.card;
    assert.ok(card, "打开必须有响应");
    assert.equal(card.header.title.content, "帮我做部署回归清单", "直接是会话的回放卡（标题=会话标题）");
    const json = JSON.stringify(card);
    // 卡底不再写「已切换到这个会话，直接发消息即可继续」（用户定案：废话小字）
    assert.doesNotMatch(json, /已切换到这个会话/);
    assert.match(json, /第 1 \/ 1 页/, "卡底只留页码");
    assert.match(json, /blue-50/, "最新对话用微信式气泡展示");
    assert.doesNotMatch(json, /"已切换"/, "不再发中间卡");
  } finally {
    await cleanup();
  }
});

test("停止生成：这一轮其实已结束 → 就地修卡片，而不是毫无反应", async () => {
  const { rt, handlers, cleanup, updates } = setup();
  try {
    await rt.start();
    // 没有任何活会话 / 流式状态，模拟「卡片还挂着停止按钮，但其实早跑完了」
    updates.length = 0;
    await (handlers as any).cardAction({
      messageId: "om_stuck",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "stop" } },
    });
    for (let i = 0; i < 100 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(updates.length, 1, "必须就地更新那张卡（不能静默）");
    const title = updates[0].card?.header?.text_tag_list?.[0]?.text?.content;
    assert.equal(title, "已完成", `卡片应改成已完成，实际：${title}`);
    assert.match(JSON.stringify(updates[0].card), /卡片状态没跟上/, "要说清是状态没跟上，不是用户的错");
  } finally {
    await cleanup();
  }
});

test("回放：思考强度/模型横幅不再出现（只留提问+工具+回答）", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    const { writeFileSync: wf, readFileSync: rf } = await import("node:fs");
    // 往会话文件里补思考强度 / 模型切换 / thinking part
    const lines = rf(pathA, "utf8").trim().split("\n");
    lines.push(
      JSON.stringify({ type: "thinking_level_change", id: "th1", parentId: "sess-a-m1", thinkingLevel: "high" }),
      JSON.stringify({ type: "message", id: "a1", parentId: "th1", message: { role: "assistant", content: [{ type: "thinking", thinking: "内部推理不该出现" }, { type: "text", text: "这是回答" }] } }),
    );
    wf(pathA, lines.join("\n") + "\n");

    sent.length = 0;
    await (handlers as any).cardAction({ messageId: "om_r2", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "replay", sid: "sess-a", path: pathA } } });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const json = JSON.stringify(sent[0]?.input ?? {});
    assert.match(json, /这是回答/, "回答正文要在");
    for (const noise of ["思考强度", "thinkingLevel", "内部推理不该出现", "模型 →"]) {
      assert.doesNotMatch(json, new RegExp(noise), `回放不该出现「${noise}」`);
    }
  } finally {
    await cleanup();
  }
});

test("回放：一页塞满表格时也不能被飞书拒（表格降级 + 发卡失败要回话）", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    const { writeFileSync: wf, readFileSync: rf } = await import("node:fs");
    const table = ["| a | b |", "| --- | --- |", "| 1 | 2 |"].join("\n");
    const lines = rf(pathA, "utf8").trim().split("\n");
    // 回放只渲染 user/assistant（toolResult 是过程调用不渲染），塞表格必须用 assistant 消息
    for (let i = 0; i < 8; i++) {
      lines.push(JSON.stringify({ type: "message", id: `tr${i}`, parentId: "sess-a-m1", message: { role: "assistant", content: [{ type: "text", text: `结果 ${i}\n\n${table}` }] } }));
    }
    wf(pathA, lines.join("\n") + "\n");

    sent.length = 0;
    await (handlers as any).cardAction({ messageId: "om_r3", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "replay", sid: "sess-a", path: pathA, view: "full" } } });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const card: any = (sent[0]?.input as any)?.card;
    assert.ok(card, `回放必须发出卡片，实际：${JSON.stringify(sent[0]?.input).slice(0, 200)}`);
    const md: string = card.body.elements.find((e: any) => e.tag === "markdown").content;
    const tables = (md.match(/^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/gm) ?? []).filter((l) => l.includes("-")).length;
    assert.ok(tables <= 4, `单页 ${tables} 个表格会触发飞书 11310（card table number over limit）`);
  } finally {
    await cleanup();
  }
});

test("回放：图片上传失败也不能让整页发不出去（降级成文字）", async () => {
  const root = mkdtempSync(join(tmpdir(), "rt-img-"));
  const agentDir = join(root, "agent");
  const sessionsDir = join(agentDir, "sessions");
  const proj = join(root, "proj");
  for (const d of [join(agentDir, "extensions"), proj, sessionsDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), "{}\n");
  process.env.PI_AGENT_DIR = agentDir;
  const dir = join(sessionsDir, `--${proj.replace(/^\//, "").replace(/\//g, "-")}--`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "sess-img.jsonl");
  writeFileSync(
    path,
    [
      JSON.stringify({ type: "session", id: "sess-img", cwd: proj, timestamp: new Date().toISOString() }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: "看图" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }] } }),
    ].join("\n") + "\n",
  );
  const configDir = join(root, "feishu");
  mkdirSync(configDir, { recursive: true });
  saveConfig({ ...DEFAULT_CONFIG, ownerOpenId: "ou_owner", ownerChatId: "oc_chat", defaultCwd: proj }, join(configDir, "config.json"));
  writeFileSync(join(configDir, "ownership.json"), `${JSON.stringify({ version: 1, sessions: {} })}\n`);

  const sent: { input: any }[] = [];
  const handlers: Record<string, (x: never) => void> = {};
  const channel = {
    on(h: Record<string, (x: never) => void>) { Object.assign(handlers, h); return () => {}; },
    async send(_c: string, input: any) { sent.push({ input }); return { messageId: `om_${sent.length}` }; },
    async updateCard(_id: string, card: any) { sent.push({ input: { card } }); },
    async start() {}, async stop() {}, async connect() {}, async disconnect() {},
  };
  // 上传永远失败
  const rt = new FeishuRuntime({
    channel: channel as never,
    paths: { configDir, sessionsDir, agentDir },
    log: () => {},
    imageUploader: { upload: async () => { throw new Error("upload boom"); } },
  });
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    sent.length = 0;
    await (handlers as any).cardAction({ messageId: "om_i", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "replay", sid: "sess-img", path } } });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const json = JSON.stringify(sent[0]?.input ?? {});
    assert.ok(sent.length > 0, "图片上传失败也必须发出回放卡");
    assert.match(json, /图片上传失败/, "要降级成文字提示，而不是把占位符原样发出去");
    assert.doesNotMatch(json, /__pi_img_/, "占位符不能漏到用户面前");
  } finally {
    await rt.stop().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("按钮点击后不刷屏：翻页/进入/返回/回放翻页都是 patch 原卡（不发新消息）", async () => {
  const { rt, handlers, cleanup, sent, updates, pathA, projA } = setup();
  const titleOf = (card: any): string | undefined => card?.header?.title?.content;
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));

    const click = async (value: Record<string, unknown>, messageId = "om_target") => {
      sent.length = 0;
      updates.length = 0;
      void (handlers as any).cardAction({ messageId, chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value } });
      for (let i = 0; i < 200 && updates.length === 0 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      return { patched: updates.length > 0 && updates[0].id === messageId, card: updates[0]?.card };
    };

    // 「进入项目」→ patch 被点击的那张卡（新内容出现在用户当前看的位置，不用滚到底部）
    const enter = await click({ a: "project_enter", cwd: `p:${projA}` });
    assert.ok(enter.patched, "进入项目应原地刷新原卡，不该另发一条");
    assert.equal(titleOf(enter.card), "会话列表");

    // 「返回项目」→ 同一张卡切回项目列表
    const back = await click({ a: "project_page", page: 0, kw: "" });
    assert.ok(back.patched, "返回项目应原地刷新原卡");
    assert.equal(titleOf(back.card), "项目列表");

    // 回放 → 同一张卡换成回放内容
    const replay = await click({ a: "replay", sid: "sess-a", path: pathA });
    assert.ok(replay.patched, "回放应原地刷新原卡");
    assert.equal(titleOf(replay.card), "帮我做部署回归清单", "回放卡标题就是会话标题，不写「回放」也不露文件名");
  } finally {
    await cleanup();
  }
});

test("完成卡的「历史」按钮：sid 是文件路径也要能开（回归：曾一律当索引 id → 永远「会话不存在」）", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 完成卡历史上把 sessionPath 塞进 sid（不是索引 id）
    sent.length = 0;
    await (handlers as any).cardAction({ messageId: "om_h", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "replay", last: "1", sid: pathA } } });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const json = JSON.stringify(sent[0]?.input ?? {});
    assert.ok(sent.length > 0, "点「历史」必须有响应");
    assert.doesNotMatch(json, /会话不存在或尚未落盘/, `不该报不存在，实际：${json.slice(0, 160)}`);
    assert.match(json, /帮我做部署回归清单/, "应该真的渲染出历史内容");
  } finally {
    await cleanup();
  }
});

test("/rename 名称：手动改名（会话未激活时只写本地记录并说明）", async () => {
  const { rt, cleanup, send, textOf } = setup({ bind: true });
  try {
    await rt.start();
    const sent = await send("/rename 手工改名回归");
    const t = sent.map((s) => textOf(s)).find(Boolean) ?? "";
    assert.match(t, /已命名：手工改名回归/, `应确认改名，实际：${t}`);
    assert.match(t, /会话未激活/, "池里没有活会话，应说明只写了本地记录");
  } finally {
    await cleanup();
  }
});

test("/rename（不带名称）：自动生成标题；空会话给可执行出路（不弹输入框，不触模型）", async () => {
  const { rt, cleanup, send, allText } = setup({ bind: "empty" });
  try {
    await rt.start();
    const sent = await send("/rename");
    // 进度卡先到，失败卡经 updateCard 原地 patch（假 channel 也会记进 sent）
    let joined = "";
    for (let i = 0; i < 300; i++) {
      joined = sent.map((s) => allText(s)).join("\n");
      if (/自动命名失败/.test(joined)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.match(joined, /生成标题/, "应先出「生成标题」进度卡");
    assert.match(joined, /自动命名失败/, "空会话应明确失败而不是无限等待");
    assert.match(joined, /rename 名称/, "失败提示必须带手动改名的出路");
    assert.doesNotMatch(joined, /请输入/, "不再弹「请输入」对话框");
  } finally {
    await cleanup();
  }
});

test("/unbind（文本命令）：回一条确认，不碰卡片", async () => {
  const { rt, cleanup, send, textOf, updates } = setup({ bind: true });
  try {
    await rt.start();
    updates.length = 0;
    const sent = await send("/unbind");
    const t = sent.map((s) => textOf(s)).find(Boolean) ?? "";
    assert.equal(t, "✅ 已解除绑定", "文本命令只回一条确认");
    assert.equal(updates.length, 0, "文本命令不该去 patch 任何卡");
  } finally {
    await cleanup();
  }
});

test("点首页卡「解除绑定」：那张卡就地刷成未绑定状态（回归：卡上一直挂着「绑定中」）", async () => {
  const { rt, handlers, cleanup, send, sent, updates } = setup({ bind: true });
  try {
    await rt.start();
    const home = await send("/home");
    const homeId = home[0].messageId;
    // 绑定状态下首页卡上确实有「绑定中」
    assert.match(JSON.stringify(home[0].input), /绑定中/, "前置条件：首页卡上确实画了「绑定中」");

    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({ messageId: homeId, chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "cmd", name: "unbind" } } });
    for (let i = 0; i < 300 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

    assert.equal(updates.length, 1, "应该只 patch 一次");
    assert.equal(updates[0].id, homeId, "patch 的必须是被点的那张卡");
    const json = JSON.stringify(updates[0].card);
    assert.match(json, /Pi 首页/, "首页卡还是首页卡（导航按钮不能丢）");
    assert.match(json, /当前会话.*未绑定/, "状态要变成未绑定");
    assert.doesNotMatch(json, /绑定中/, "绑定中标签必须消失");
    assert.equal(sent.filter((s) => (s.input as any).text).length, 0, "不该再补一条纯文本回复");
  } finally {
    await cleanup();
  }
});

test("点已完成卡「解除」：那张卡就地改成「已解除绑定」终态卡（不必再发一条消息）", async () => {
  const { rt, handlers, cleanup, sent, updates } = setup({ bind: true });
  try {
    await rt.start();
    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({ messageId: "om_done", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "cmd", name: "unbind" } } });
    for (let i = 0; i < 300 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

    assert.equal(updates.length, 1, "应该只 patch 一次");
    assert.equal(updates[0].id, "om_done", "patch 的必须是被点的那张卡");
    const card: any = updates[0].card;
    assert.equal(card.header.title.content, "已解除绑定", "卡片标题直接给出结果");
    assert.match(JSON.stringify(card), /打开首页/, "终态卡给出回到首页的按钮");
    assert.equal(sent.filter((s) => (s.input as any).text).length, 0, "不该再补一条新消息");
  } finally {
    await cleanup();
  }
});

test("项目列表卡：不再置顶「全部项目的最新会话」虚拟行（列表本身已按最近活跃排序）", async () => {
  const { rt, cleanup, send } = setup();
  try {
    await rt.start();
    const sent = await send("/project");
    assert.equal(sent[0] && (sent[0].input as any).card?.header?.title?.content, "项目列表");
    const json = JSON.stringify(sent[0].input);
    assert.doesNotMatch(json, /全部项目的最新会话/, "项目列表不该再多一层跨项目视图");
    assert.doesNotMatch(json, /按最近活跃排序/, "也不该再挂排序说明小字");
  } finally {
    await cleanup();
  }
});

test("外部改名后进入会话列表：标题就是新名字（回归：就地 patch 拿旧索引，永远显示旧名/首条消息）", async () => {
  const { rt, handlers, cleanup, send, sent, updates, pathA, projA } = setup({ bind: true });
  try {
    await rt.start();
    await send("/project"); // 先出项目列表（此时索引里还没有名字）
    // 模拟 pi-web / 终端改名：往会话文件追加 session_info
    const { appendFileSync } = await import("node:fs");
    appendFileSync(pathA, JSON.stringify({ type: "session_info", id: "rename-1", timestamp: new Date().toISOString(), name: "改名后的标题" }) + "\n");
    // 索引刷新有 2s 节流：等过窗口再点「进入」
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 300));

    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({ messageId: "om_projects", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "project_enter", cwd: `p:${projA}` } } });
    for (let i = 0; i < 300 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

    assert.equal(updates.length, 1, "进入项目应就地刷新那张卡");
    const json = JSON.stringify(updates[0].card);
    assert.match(json, /改名后的标题/, `会话列表必须显示最新名字，实际：${json.slice(0, 300)}`);
    assert.doesNotMatch(json, /帮我做部署回归清单/, "改名后不该再退回首条消息当标题");
  } finally {
    await cleanup();
  }
});

test("搜索框（form 提交）：值只在 raw.action.form_value 里，SDK 归一化会丢掉它", async () => {
  const { rt, handlers, cleanup, send, sent, updates, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 先打开跨项目会话列表
    sent.length = 0;
    updates.length = 0;
    void handlers.message({ chatId: "oc_chat", chatType: "p2p", senderId: "ou_owner", content: "/sessions", messageId: "om_s1" } as never);
    for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const cardId = updates[0]?.id ?? sent[0].messageId;

    // 点「搜索」：action.tag=button，form_value 带用户输入，value 里只有 behaviors 的 a
    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({
      messageId: cardId,
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "sessions_search", cwd: "" }, form_value: { "q:sessions:all:7": "回放" } },
      raw: { action: { tag: "button", value: { a: "sessions_search", cwd: "" }, form_value: { "q:sessions:all:7": "回放" } }, operator: { open_id: "ou_owner" }, context: { open_message_id: cardId, open_chat_id: "oc_chat" } },
    });
    for (let i = 0; i < 200 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(updates.length, 1, "搜索应就地刷新那张卡");
    const json = JSON.stringify(updates[0].card);
    assert.match(json, /看看回放渲染/, "应命中 sess-b 的首条消息");
    assert.doesNotMatch(json, /帮我做部署回归清单/, "未命中的会话不该出现");
    assert.match(json, /"default_value":"回放"/, "输入框必须回填关键词（整卡 patch 会重建 input）");
    assert.match(json, /关键词「回放」/);

    // value 缺失（客户端忽略 behaviors）也要能靠 form_value 的 name 前缀兜底路由
    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({
      messageId: cardId,
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", form_value: { "q:sessions:all:8": "部署" } },
      raw: { action: { tag: "button", form_value: { "q:sessions:all:8": "部署" } } },
    });
    for (let i = 0; i < 200 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(updates.length, 1, "没有 behaviors.value 时也要能搜（靠 input.name 的 kind/scope）");
    assert.match(JSON.stringify(updates[0].card), /帮我做部署回归清单/);
    assert.equal(pathA.endsWith(".jsonl"), true, "（占位：确保 setup 返回的 pathA 可用）");
  } finally {
    await cleanup();
  }
});

test("项目列表搜索框：只按项目名/路径过滤，且项目关键词不串到会话列表", async () => {
  const { rt, handlers, cleanup, send, sent, updates, projA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    sent.length = 0;
    updates.length = 0;
    void handlers.message({ chatId: "oc_chat", chatType: "p2p", senderId: "ou_owner", content: "/project", messageId: "om_p1" } as never);
    for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const cardId = updates[0]?.id ?? sent[0].messageId;

    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({
      messageId: cardId,
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "project_search" }, form_value: { "q:projects:all:3": "proj-a" } },
      raw: { action: { tag: "button", value: { a: "project_search" }, form_value: { "q:projects:all:3": "proj-a" } } },
    });
    for (let i = 0; i < 200 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const json = JSON.stringify(updates[0].card);
    assert.match(json, /proj-a/, "命中项目名");
    assert.doesNotMatch(json, /proj-b/, "未命中的项目不该出现");
    assert.match(json, /"default_value":"proj-a"/);

    // 点进项目：项目关键词只用于「返回项目」还原，不能当成会话关键词
    const cwd = projA;
    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({
      messageId: cardId,
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "project_enter", cwd: `p:${cwd}`, kw: "proj-a" } },
    });
    for (let i = 0; i < 200 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const sessions = JSON.stringify(updates[0].card);
    assert.match(sessions, /会话列表/);
    assert.match(sessions, /"default_value":""/, "会话列表的搜索框不该继承项目关键词");
    assert.match(sessions, /"kw":"proj-a"/, "但「返回项目」要带着它，回去还是过滤态");
  } finally {
    await cleanup();
  }
});

test("单项目内搜索：作用域落在该项目（scope=base64url(cwd)）", async () => {
  const { rt, handlers, cleanup, send, sent, updates, projA, projB } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    const scope = Buffer.from(projA, "utf8").toString("base64url");
    sent.length = 0;
    updates.length = 0;
    void (handlers as any).cardAction({
      messageId: "om_scope",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", form_value: { [`q:sessions:${scope}:5`]: "部署" } },
      raw: { action: { tag: "button", form_value: { [`q:sessions:${scope}:5`]: "部署" } } },
    });
    for (let i = 0; i < 200 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const json = JSON.stringify(updates[0].card);
    assert.match(json, /帮我做部署回归清单/);
    assert.doesNotMatch(json, /看看回放渲染/, `不该越界搜到 ${projB}`);
    assert.match(json, new RegExp(`"cwd":"${projA.replace(/\//g, "\\/")}"`), "翻页/清除搜索要带回同一个项目");
  } finally {
    await cleanup();
  }
});

test("/home：发出去的就是首页卡本体（回归：曾多套一层 {card} → 飞书 200621 拒收，命令完全没反应）", async () => {
  const { rt, cleanup, send } = setup();
  try {
    await rt.start();
    const sent = await send("/home");
    const input: any = sent[0]?.input;
    assert.ok(input?.card, `必须发出卡片，实际：${JSON.stringify(input)?.slice(0, 200)}`);
    assert.equal(input.card.schema, "2.0", "外层本身就是卡片");
    assert.equal(input.card.card, undefined, "不能再嵌一层 card（飞书会 400 parse err）");
    assert.equal(input.card.header?.title?.content, "Pi 首页");
    assert.ok((input.card.body?.elements ?? []).length >= 3, "首页至少有状态行 + 两组按钮");
  } finally {
    await cleanup();
  }
});

// ---------- 点击按钮后不新发消息：导航类命令就地 patch ----------
// 飞书不开放客户端滚动控制（服务端只能发/改/撤，卡片 schema 无 scroll/anchor 字段），
// 所以「点完内容跑到视口下面、要手动滚」只能靠就地 patch 解决。

/** 触发卡片按钮回调，返回「用户最终看到的那张卡」是不是原卡（patch） */
async function clickCard(
  handlers: Record<string, (x: never) => void>,
  sent: { messageId: string; input: any }[],
  updates: { id: string; card: any; at: number }[],
  messageId: string,
  value: Record<string, unknown>,
) {
  sent.length = 0;
  updates.length = 0;
  void handlers.cardAction({ messageId, chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value } } as never);
  for (let i = 0; i < 200 && sent.length === 0 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  return { patched: updates.length > 0 && updates[0].id === messageId, updates, sent };
}

test("点首页「项目列表」：就地 patch 被点的卡，不新发消息（不用往下滚）", async () => {
  const { rt, handlers, sent, updates, cleanup } = setup({ bind: true });
  try {
    await rt.start();
    const r = await clickCard(handlers, sent, updates, "om_home1", { a: "cmd", name: "project" });
    assert.ok(r.patched, `应 patch om_home1，实际 updates=${JSON.stringify(r.updates.map((u) => u.id))}`);
    assert.equal(r.updates[0].card.header.title.content, "项目列表");
    assert.deepEqual(sent.map((s) => s.messageId), ["om_home1"], "不该出现新消息（新消息会落在视口下方）");
  } finally {
    await cleanup();
  }
});

test("点「历史」：就地 patch 回放卡（同一张卡里翻页，不新发消息）", async () => {
  const { rt, handlers, sent, updates, cleanup } = setup({ bind: true });
  try {
    await rt.start();
    const r = await clickCard(handlers, sent, updates, "om_done1", { a: "cmd", name: "replay" });
    assert.ok(r.patched, `应 patch om_done1，实际 updates=${JSON.stringify(r.updates.map((u) => u.id))}`);
    assert.equal(r.updates[0].card.header.title.content, "帮我做部署回归清单", "标题=会话标题");
    assert.deepEqual(sent.map((s) => s.messageId), ["om_done1"], "不该出现新消息");
  } finally {
    await cleanup();
  }
});

test("点 /help：仍发新消息（清单是参考信息，不该把用户正在看的卡替换掉）", async () => {
  const { rt, handlers, sent, updates, cleanup } = setup({ bind: true });
  try {
    await rt.start();
    const r = await clickCard(handlers, sent, updates, "om_any1", { a: "cmd", name: "help" });
    assert.equal(r.patched, false, "help 不该 patch 掉原卡");
    assert.equal(r.sent[0].input.card.header.title.content, "Pi 命令清单");
    assert.notEqual(r.sent[0].messageId, "om_any1", "必须是一条新消息");
  } finally {
    await cleanup();
  }
});

test("项目列表卡的「首页」：就地 patch 回首页（导航不能成死胡同）", async () => {
  const { rt, handlers, sent, updates, cleanup } = setup({ bind: true });
  try {
    await rt.start();
    const r = await clickCard(handlers, sent, updates, "om_proj1", { a: "cmd", name: "home" });
    assert.ok(r.patched, `应 patch om_proj1，实际 updates=${JSON.stringify(r.updates.map((u) => u.id))}`);
    assert.equal(r.updates[0].card.header.title.content, "Pi 首页");
    assert.deepEqual(sent.map((s) => s.messageId), ["om_proj1"], "不该出现新消息");
  } finally {
    await cleanup();
  }
});

// ---------- 连点防护：客户端会弹「操作太频繁了，请稍后再试」，我们这侧不该白烧配额 ----------

test("连点同一张卡的同一个按钮：CARD_CLICK_DEDUPE_MS 内只执行一次", async () => {
  const { rt, handlers, sent, updates, cleanup } = setup({ bind: true });
  try {
    await rt.start();
    sent.length = 0;
    updates.length = 0;
    // 同一张卡、同一页 → 同参数（真实场景：连点「下一页」但卡还没被 patch，参数完全一样）
    const value = { a: "sessions_page", cwd: "", page: 0 };
    void handlers.cardAction({ messageId: "om_dbl", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value } } as never);
    void handlers.cardAction({ messageId: "om_dbl", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value } } as never);
    for (let i = 0; i < 200 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(updates.length, 1, `连点只该渲染一次，实际 ${updates.length} 次`);
  } finally {
    await cleanup();
  }
});

test("翻页/不同参数不会被去重误杀（参数不同就是两次真操作）", async () => {
  const { rt, handlers, sent, updates, cleanup } = setup({ bind: true });
  try {
    await rt.start();
    sent.length = 0;
    updates.length = 0;
    // 不同页 → 不同参数 → 两次都要落地，且第二次必须等够 200ms（单条消息 5 QPS）
    void handlers.cardAction({ messageId: "om_seq", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "sessions_page", cwd: "", page: 0 } } } as never);
    for (let i = 0; i < 200 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    void handlers.cardAction({ messageId: "om_seq", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "sessions_page", cwd: "", page: 1 } } } as never);
    for (let i = 0; i < 200 && updates.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(updates.length, 2, `两次不同页都要生效，实际 ${updates.length}`);
    const gap = updates[1].at - updates[0].at;
    assert.ok(gap >= 180, `同一张卡的两次 patch 间隔应 ≥200ms（5 QPS），实际 ${gap}ms`);
  } finally {
    await cleanup();
  }
});

// ---------- 直播卡登记落盘：daemon 重启后仍 patch 同一张卡，而不是另发一张 ----------

test("重启后外部写入：patch 回原来那张直播卡（不再另发新卡）", async () => {
  const { rt, handlers, sent, cleanup, pathA, restart } = setup({ bind: true });
  const rt2Box: { rt?: FeishuRuntime } = {};
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 点「继续」→ 出一张回放卡，并把它登记成直播卡（落盘 mirror-cards.json）
    sent.length = 0;
    await (handlers as any).cardAction({ messageId: "om_open", chatId: "oc_chat", operator: { openId: "ou_owner" }, action: { tag: "button", value: { a: "open", path: pathA } } });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const liveCardId = sent[0]?.messageId;
    assert.ok(liveCardId, "点继续要出一张卡");

    // 模拟 daemon 重启：老 runtime 停掉，同一份配置目录起一个新的
    await rt.stop();
    const second = restart();
    rt2Box.rt = second.rt;
    await second.rt.start();
    // 等首个 tick 建基线（首见不渲染）
    await new Promise((r) => setTimeout(r, 2000));
    // 外部（终端 / pi-web）往会话文件里追加一条
    const { appendFileSync } = await import("node:fs");
    appendFileSync(
      pathA,
      JSON.stringify({ type: "message", id: "ext-1", parentId: "sess-a-m1", message: { role: "assistant", content: [{ type: "text", text: "外部写入的新回答" }] } }) + "\n",
    );
    for (let i = 0; i < 600 && second.updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(second.updates.length > 0, "外部写入应触发镜像 patch");
    assert.equal(second.updates[0].id, liveCardId, "必须 patch 重启前那张卡，而不是另发一张");
    assert.doesNotMatch(JSON.stringify(second.sent.filter((x) => x.messageId.startsWith("om_restart_"))), /会话列表|回放/, "不该新发回放卡");
  } finally {
    await rt2Box.rt?.stop().catch(() => {});
    await cleanup();
  }
});
