import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "../src/core/config";
import { FeishuRuntime, pathsFromConfigDir } from "../src/runtime";

/**
 * daemon 重启后的绑定恢复链路：绑定行在磁盘、host 池为空 →
 * owner 普通文本应自动重新装配（会话文件被删则退化为新会话），
 * 而不是吃「会话被占用，未发送 / 会话未绑定」误导卡（回归：#prompt 只在无绑定行时才 bind）。
 *
 * 不真跑模型（无 API key）：prompt 在装配之后才触发，这里只断言装配与卡片路径，
 * prompt 的悬置 promise 由 rt.stop() → shutdown abort 收尾。
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "rt-restore-"));
  const agentDir = join(root, "agent");
  const projDir = join(root, "proj");
  const sessionsDir = join(root, "sessions");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(projDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), "{}\n");
  // 防止 SDK 读到真实 ~/.pi/agent 的 settings/凭据（测试密闭）
  process.env.PI_AGENT_DIR = agentDir;

  const configDir = join(root, "feishu");
  mkdirSync(configDir, { recursive: true });
  saveConfig({ ...DEFAULT_CONFIG, ownerOpenId: "ou_owner", ownerChatId: "oc_chat", defaultCwd: projDir }, join(configDir, "config.json"));
  // 模拟重启前的绑定：指向一个已删除的会话文件（stale）
  const staleSessionPath = join(sessionsDir, "missing.jsonl");
  writeFileSync(join(configDir, "bindings.json"), `${JSON.stringify({
    version: 1,
    chats: { oc_chat: { sessionPath: staleSessionPath, cwd: projDir, hadConversation: true, updatedAt: new Date().toISOString() } },
  }, null, 2)}\n`);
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
    async updateCard() {}, async start() {}, async stop() {},
  };
  const rt = new FeishuRuntime({ channel: channel as never, paths: { configDir, sessionsDir, agentDir }, log: () => {} });
  const cleanup = async () => { await rt.stop().catch(() => {}); rmSync(root, { recursive: true, force: true }); };
  const cardTitle = (s: { input: Record<string, unknown> }) =>
    (s.input as { card?: { header?: { title?: { content?: string } } } }).card?.header?.title?.content;
  return { rt, handlers, sent, cleanup, configDir, ownerChatId: "oc_chat", staleSessionPath, cardTitle };
}

test("重启后 owner 普通文本：按绑定自动重新装配，不发占用卡", async () => {
  const { rt, handlers, sent, cleanup, configDir, ownerChatId, staleSessionPath, cardTitle } = setup();
  try {
    await rt.start();
    assert.equal(rt.host.get(ownerChatId), undefined, "启动时池为空（模拟 daemon 刚重启）");
    // 不 await：装配完成后 host.prompt 会真调模型；断言点在装配与卡片
    void handlers.message({ chatId: ownerChatId, chatType: "p2p", senderId: "ou_owner", content: "重启后第一条", messageId: "om_in_1" } as never);
    // 等流式卡发出（此时 re-bind 已完成）
    for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(sent.length >= 1, "应有卡片发出");
    assert.equal(sent.find((s) => cardTitle(s) === "会话被占用，未发送"), undefined, "不应出现「会话被占用」误导卡");
    assert.ok(rt.host.get(ownerChatId), "绑定应已重新装配进 host 池");
    const row = JSON.parse(readFileSync(join(configDir, "bindings.json"), "utf8")).chats[ownerChatId];
    assert.notEqual(row.sessionPath, staleSessionPath, "绑定行应更新为新会话文件");
  } finally {
    await cleanup();
  }
});

test("重启后 stale 绑定退化为新会话：不再指向被删文件", async () => {
  const { rt, handlers, sent, cleanup, ownerChatId, staleSessionPath } = setup();
  try {
    await rt.start();
    void handlers.message({ chatId: ownerChatId, chatType: "p2p", senderId: "ou_owner", content: "第二条", messageId: "om_in_2" } as never);
    for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    const hosted = rt.host.get(ownerChatId);
    assert.ok(hosted, "host 池应已装配");
    assert.ok(hosted.sessionPath.endsWith(".jsonl"));
    assert.notEqual(hosted.sessionPath, staleSessionPath, "新会话不再指向被删文件");
  } finally {
    await cleanup();
  }
});

test("pathsFromConfigDir：agentDir 是 configDir 的父目录（回归：曾算成 ~/.pi 导致索引 0 个会话）", () => {
  const prev = process.env.FEISHU_AGENT_DIR;
  delete process.env.FEISHU_AGENT_DIR;
  try {
    const p = pathsFromConfigDir("/Users/x/.pi/agent/feishu");
    assert.equal(p.agentDir, "/Users/x/.pi/agent");
    assert.equal(p.sessionsDir, "/Users/x/.pi/agent/sessions");
    // 自定义目录：<父>/agent，避免把 sessions 指到 /
    const q = pathsFromConfigDir("/tmp/feishu-test");
    assert.equal(q.agentDir, "/tmp/agent");
    assert.equal(q.sessionsDir, "/tmp/agent/sessions");
    // 显式覆盖
    process.env.FEISHU_AGENT_DIR = "/custom/agent";
    assert.equal(pathsFromConfigDir("/tmp/feishu-test").agentDir, "/custom/agent");
  } finally {
    if (prev === undefined) delete process.env.FEISHU_AGENT_DIR;
    else process.env.FEISHU_AGENT_DIR = prev;
  }
});
