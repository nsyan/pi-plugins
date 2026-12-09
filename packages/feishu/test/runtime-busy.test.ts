import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "../src/core/config";
import { FeishuRuntime } from "../src/runtime";

/**
 * 占用卡 + 重发（#12）的端到端链路：会话被别的运行时占住 → 发占用卡并把文本暂存 →
 * 点「重发这条」重新走 precheck（仍然占用就再回占用卡）。
 * 不真跑模型：第一轮 prompt 会悬置/快速失败，占用判定在 prompt 之前。
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "rt-busy-"));
  const agentDir = join(root, "agent");
  const projDir = join(root, "proj");
  const sessionsDir = join(root, "sessions");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(projDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), "{}\n");
  process.env.PI_AGENT_DIR = agentDir;

  const configDir = join(root, "feishu");
  mkdirSync(configDir, { recursive: true });
  saveConfig({ ...DEFAULT_CONFIG, ownerOpenId: "ou_owner", ownerChatId: "oc_chat", defaultCwd: projDir }, join(configDir, "config.json"));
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
  const cardOf = (s: { input: Record<string, unknown> }) => (s.input as { card?: any }).card;
  const buttonsOf = (card: any): string[] => {
    const out: string[] = [];
    const walk = (n: any) => {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!n || typeof n !== "object") return;
      if (n.tag === "button") out.push(n.text?.content);
      Object.values(n).forEach(walk);
    };
    walk(card);
    return out;
  };
  const waitFor = async (fn: () => boolean, ms = 5000) => {
    for (let i = 0; i < ms / 25 && !fn(); i++) await new Promise((r) => setTimeout(r, 25));
  };
  return { rt, handlers, sent, cleanup, configDir, ownerChatId: "oc_chat", cardOf, buttonsOf, waitFor };
}

test("会话被占用：给「接管并发送」；点了就真的接管并发出去（手机接管的主动作）", async () => {
  const { rt, handlers, sent, cleanup, configDir, ownerChatId, cardOf, buttonsOf, waitFor } = setup();
  try {
    await rt.start();
    void handlers.message({ chatId: ownerChatId, chatType: "p2p", senderId: "ou_owner", content: "第一条", messageId: "om_in_1" } as never);
    await waitFor(() => rt.host.get(ownerChatId) !== undefined);
    const hosted = rt.host.get(ownerChatId);
    assert.ok(hosted, "应已绑定会话");

    // 模拟终端 pi 占着这个会话（活着且不是本 daemon）
    writeFileSync(
      join(configDir, "ownership.json"),
      `${JSON.stringify({ version: 1, sessions: { [hosted.sessionPath]: { owner: "tui", app: "pi", pid: process.ppid, since: new Date().toISOString() } } }, null, 2)}\n`,
    );

    sent.length = 0;
    void handlers.message({ chatId: ownerChatId, chatType: "p2p", senderId: "ou_owner", content: "继续跑一遍回归", messageId: "om_in_2" } as never);
    await waitFor(() => sent.some((s) => cardOf(s)?.header?.title?.content === "会话在别处使用中"));
    const busy = sent.find((s) => cardOf(s)?.header?.title?.content === "会话在别处使用中");
    assert.ok(busy, "应发占用卡");
    assert.deepEqual(buttonsOf(cardOf(busy)), ["只读查看", "接管并发送"], "有暂存文本时给「接管」出口");

    // 点「接管并发送」：强制接管 → 立刻把暂存文本发出去（不再回占用卡）
    sent.length = 0;
    await handlers.cardAction({
      chatId: ownerChatId,
      messageId: busy.messageId,
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "takeover" } },
    } as never);
    // 接管后会把暂存文本重新投递（测试环境没有 API key，prompt 会悬置，
    // 所以断言点是「接管成功 + 占用登记改到本 daemon」，而不是「模型回了」）
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(join(configDir, "ownership.json"), "utf8")).sessions[hosted.sessionPath]?.app === "pi-feishu";
      } catch { return false; }
    });
    const own = JSON.parse(readFileSync(join(configDir, "ownership.json"), "utf8"));
    assert.equal(own.sessions[hosted.sessionPath]?.app, "pi-feishu", "接管后占用应记到本 daemon 名下");
    const after = JSON.stringify(sent.map((s) => s.input));
    assert.doesNotMatch(after, /会话在别处使用中|接管失败/, `接管不该失败或再回占用卡，实际：${after.slice(0, 300)}`);
  } finally {
    await cleanup();
  }
});


test("清空排队：没有排队时明确回「没有排队消息」", async () => {
  const { rt, handlers, sent, cleanup, ownerChatId, waitFor } = setup();
  try {
    await rt.start();
    await handlers.cardAction({
      chatId: ownerChatId,
      messageId: "om_x",
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "clear_queue" } },
    } as never);
    await waitFor(() => sent.length > 0);
    assert.match(JSON.stringify(sent[0].input), /没有排队消息/);
  } finally {
    await cleanup();
  }
});
