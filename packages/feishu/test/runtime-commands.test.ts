import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "../src/core/config";
import { FeishuRuntime } from "../src/runtime";
import { countCardComponents } from "../src/cards/build";
import { CARD_MAX_COMPONENTS, INDEX_DEBOUNCE_MS } from "../src/core/constants";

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

function setup() {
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

  const configDir = join(root, "feishu");
  mkdirSync(configDir, { recursive: true });
  saveConfig({ ...DEFAULT_CONFIG, ownerOpenId: "ou_owner", ownerChatId: "oc_chat", defaultCwd: projA }, join(configDir, "config.json"));
  writeFileSync(join(configDir, "ownership.json"), `${JSON.stringify({ version: 1, sessions: {} })}\n`);

  const sent: { chatId: string; input: Record<string, unknown>; messageId: string }[] = [];
  const updates: { id: string; card: any }[] = [];
  const handlers: Record<string, (x: never) => void> = {};
  const channel = {
    on(h: Record<string, (x: never) => void>) { Object.assign(handlers, h); return () => {}; },
    async send(chatId: string, input: Record<string, unknown>) {
      const m = { chatId, input, messageId: `om_fake_${sent.length}` };
      sent.push(m);
      return m;
    },
    async updateCard(id: string, card: Record<string, unknown>) { updates.push({ id, card }); },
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

  return { rt, handlers, sent, updates, cleanup, send, title, textOf, allText, pathA, projA, sessionsDir };
}

test("/sessions：出项目列表卡（不是空卡）", async () => {
  const { rt, cleanup, send, title } = setup();
  try {
    await rt.start();
    const sent = await send("/sessions");
    assert.equal(title(sent[0]), "会话列表 · 选择项目");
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

test("/sessions 关键词 命中 0 条：说明只查索引字段，不给空卡", async () => {
  const { rt, cleanup, send, textOf } = setup();
  try {
    await rt.start();
    const sent = await send("/sessions 绝不存在的关键词");
    assert.equal(textOf(sent[0]) !== undefined, true, "应是纯文本提示而不是空列表卡");
    assert.match(textOf(sent[0])!, /只查索引字段/);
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
    void handlers.message({ chatId: "oc_chat", chatType: "p2p", senderId: "ou_owner", content: "/sessions", messageId: "om_bulk_1" } as never);
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(title(sent[0]), "会话列表 · 选择项目");

    // 点「进入」这个大项目（再等过窗口，保证 205 条都在索引里）
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    sent.length = 0;
    void (handlers as any).cardAction({
      messageId: "om_bulk_card",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "sessions_project", cwd: "p:/bulk/proj" } },
    });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(sent.length > 0, "点「进入」后必须发卡（发不出 = 用户看到「点了没反应」）");
    assert.equal(title(sent[0]), "会话列表");
    const card = (sent[0].input as any).card;
    const n = countCardComponents(card);
    const rows = (card.body.elements as any[]).filter((e) => e.tag === "interactive_container").length;
    // 两个都必须成立：组件数在飞书硬上限内，且确实渲染了接近满页的行（不是被截成 1 行）
    assert.ok(n <= CARD_MAX_COMPONENTS, `组件数 ${n} 超限，飞书会 11310 拒绝（用户看到的就是「点了没反应」）`);
    assert.ok(rows >= 10, `只渲染了 ${rows} 行，说明截断过头或分页算错`);
  } finally {
    await cleanup();
  }
});

test("会话被 pi-web 占用：点「继续」不只是一行红字，要给「只读查看」出路", async () => {
  const { rt, handlers, cleanup, sent, title, textOf, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    // 模拟 pi-web 正持有 sess-a（用当前进程 pid，保证判活为 true）
    const { readFileSync, writeFileSync: wf } = await import("node:fs");
    const configDir = (rt as any).paths?.configDir ?? join(pathA, "..", "..", "feishu");
    const ownPath = join(process.env.PI_AGENT_DIR!, "..", "feishu", "ownership.json");
    wf(ownPath, JSON.stringify({ version: 1, sessions: { [pathA]: { owner: "other", app: "pi-web", pid: process.pid, since: new Date().toISOString() } } }));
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
    // 关键：不能只有一行「❌ 该会话正被…」，必须带只读出口
    assert.match(json, /只读查看/, "缺少「只读查看」按钮，用户连历史都翻不了");
    assert.match(json, /pi-web/, "要说明是谁占着");
    assert.match(json, /去 pi-web/, "释放指引要指向 pi-web，不能叫他去终端 /exit");
    assert.doesNotMatch(json, /终端 \/exit/, "占用者是 pi-web 时不该提终端");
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
    assert.match(json, /回放|会话不存在|空会话|尚未落盘/, `回放应进入渲染或说明原因，实际：${json.slice(0, 160)}`);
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

test("「继续」遇到占用时给「接管这个会话」入口（电脑跑着 → 手机接管）", async () => {
  const { rt, handlers, cleanup, sent, pathA } = setup();
  try {
    await rt.start();
    await new Promise((r) => setTimeout(r, INDEX_DEBOUNCE_MS + 200));
    const { writeFileSync: wf } = await import("node:fs");
    const ownPath = join(process.env.PI_AGENT_DIR!, "..", "feishu", "ownership.json");
    wf(ownPath, JSON.stringify({ version: 1, sessions: { [pathA]: { owner: "other", app: "pi-web", pid: process.pid, since: new Date().toISOString() } } }));

    sent.length = 0;
    await (handlers as any).cardAction({
      messageId: "om_c2",
      chatId: "oc_chat",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "open", path: pathA } },
    });
    for (let i = 0; i < 300 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const json = JSON.stringify((sent[0].input as any).card);
    assert.match(json, /只读查看/, "要有只读出口");
    assert.match(json, /接管这个会话/, "要有主动接管入口");
    assert.match(json, /"force":"1"/, "接管按钮必须带 force 标志");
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
