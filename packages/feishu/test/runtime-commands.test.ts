import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "../src/core/config";
import { FeishuRuntime } from "../src/runtime";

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
  const handlers: Record<string, (x: never) => void> = {};
  const channel = {
    on(h: Record<string, (x: never) => void>) { Object.assign(handlers, h); return () => {}; },
    async send(chatId: string, input: Record<string, unknown>) {
      const m = { chatId, input, messageId: `om_fake_${sent.length}` };
      sent.push(m);
      return m;
    },
    async updateCard() {}, async start() {}, async stop() {}, async connect() {}, async disconnect() {},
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

  return { rt, handlers, sent, cleanup, send, title, textOf, allText, pathA, projA };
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

test("旧名 /resume 与 /resume 关键词 行为与 /sessions 完全一致", async () => {
  const { rt, cleanup, send, title, allText } = setup();
  try {
    await rt.start();
    assert.equal(title(await send("/resume").then((s) => s[0])), "会话列表 · 选择项目");
    const hit = await send("/resume 部署");
    assert.equal(title(hit[0]), "会话列表");
    assert.match(allText(hit[0]), /帮我做部署回归清单/);
  } finally {
    await cleanup();
  }
});

test("/replay 与旧名 /browse：未绑定时给同一句引导（不是未知命令）", async () => {
  const { rt, cleanup, send, textOf } = setup();
  try {
    await rt.start();
    const a = textOf(await send("/replay").then((s) => s[0]));
    const b = textOf(await send("/browse").then((s) => s[0]));
    assert.ok(a && /没有绑定会话|还没有产生内容/.test(a), `实际：${a}`);
    assert.equal(a, b, "旧名必须与新名同一路径");
  } finally {
    await cleanup();
  }
});

test("/unbind 与旧名 /forget：都回「没有绑定会话」而不是未知命令", async () => {
  const { rt, cleanup, send, textOf } = setup();
  try {
    await rt.start();
    for (const cmd of ["/unbind", "/forget", "/解绑"]) {
      const t = textOf(await send(cmd).then((s) => s[0]));
      assert.equal(t, "当前没有绑定会话", `${cmd} 未走 unbind 分支`);
    }
  } finally {
    await cleanup();
  }
});

test("旧卡片回调仍生效：改名（browse / resume_* / cmd:forget）前已发出的卡片不能变成死按钮", async () => {
  const { rt, handlers, cleanup, sent, title, textOf } = setup();
  try {
    await rt.start();
    const fire = async (value: Record<string, unknown>, tag = "button", option?: string) => {
      sent.length = 0;
      // ⚠ 卡片回调在 runtime.start() 里是 fire-and-forget（void #onCardAction），
      // 所以 handlers.cardAction 返回时业务还没跑完 —— 必须轮询等卡片落地。
      await (handlers as any).cardAction({
        messageId: "om_old_card",
        chatId: "oc_chat",
        operator: { openId: "ou_owner" },
        action: { tag, value, option },
      });
      for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      return sent;
    };

    // 旧项目列表翻页（resume_projects）→ 必须真的出项目列表卡（不能落进 default 静默返回）
    const projects = await fire({ a: "resume_projects", page: 0, kw: "" });
    assert.equal(title(projects[0]), "会话列表 · 选择项目", "旧 resume_projects 回调失效");

    // 旧会话翻页（resume_page）→ 必须出会话列表卡
    const sessions = await fire({ a: "resume_page", page: 0, kw: "", cwd: "p:__all__" });
    assert.equal(title(sessions[0]), "会话列表", "旧 resume_page 回调失效");

    // 旧项目行点击（resume_project）→ 进该项目的会话列表
    const project = await fire({ a: "resume_project", cwd: "p:__all__" });
    assert.equal(title(project[0]), "会话列表", "旧 resume_project 回调失效");

    // 旧行内点击（browse）→ 未绑定给纯文本引导（不是静默）
    const browse = await fire({ a: "browse", sid: "", view: "chat" });
    assert.match(textOf(browse[0]) ?? "", /没有绑定会话|还没有产生内容|尚未落盘/, "旧 browse 回调失效");

    // 旧 overflow（cmd:forget）→ 走 unbind 分支
    const forget = await fire({}, "overflow", "cmd:forget");
    assert.equal(textOf(forget[0]), "当前没有绑定会话", "旧 cmd:forget 选项失效");
  } finally {
    await cleanup();
  }
});
