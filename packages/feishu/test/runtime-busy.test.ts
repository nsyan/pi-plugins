import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("会话被占用：发占用卡并暂存文本，点「重发这条」会重新走一遍（仍占用则再回占用卡）", async () => {
  const { rt, handlers, sent, cleanup, configDir, ownerChatId, cardOf, buttonsOf, waitFor } = setup();
  try {
    await rt.start();
    // 第一条消息：正常绑定 + 发处理中卡
    void handlers.message({ chatId: ownerChatId, chatType: "p2p", senderId: "ou_owner", content: "第一条", messageId: "om_in_1" } as never);
    await waitFor(() => rt.host.get(ownerChatId) !== undefined);
    const hosted = rt.host.get(ownerChatId);
    assert.ok(hosted, "应已绑定会话");

    // 模拟终端 pi 接管了这个会话（活着且不是本 daemon）
    writeFileSync(
      join(configDir, "ownership.json"),
      `${JSON.stringify({ version: 1, sessions: { [hosted.sessionPath]: { owner: "tui", app: "pi", pid: process.ppid, since: new Date().toISOString() } } }, null, 2)}\n`,
    );

    sent.length = 0;
    void handlers.message({ chatId: ownerChatId, chatType: "p2p", senderId: "ou_owner", content: "继续跑一遍回归", messageId: "om_in_2" } as never);
    await waitFor(() => sent.some((s) => cardOf(s)?.header?.title?.content === "会话被占用，未发送"));
    const busy = sent.find((s) => cardOf(s)?.header?.title?.content === "会话被占用，未发送");
    assert.ok(busy, "应发占用卡");
    assert.deepEqual(buttonsOf(cardOf(busy)), ["只读查看该会话", "重发这条"], "有暂存文本时给两个出口");

    // 点「重发这条」：重新 precheck → 仍被占用 → 再回占用卡（预览还是同一条文本）
    sent.length = 0;
    await handlers.cardAction({
      chatId: ownerChatId,
      messageId: busy.messageId,
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "resend" } },
    } as never);
    await waitFor(() => sent.length > 0);
    const again = sent.find((s) => cardOf(s)?.header?.title?.content === "会话被占用，未发送");
    assert.ok(again, "重发应再走一遍占用判定");
    assert.match(JSON.stringify(cardOf(again)), /继续跑一遍回归/, "预览应还是刚才那条文本");

    // 再点一次仍然可用：每次占用都会重新暂存，用户可以在终端释放前反复重试
    sent.length = 0;
    await handlers.cardAction({
      chatId: ownerChatId,
      messageId: busy.messageId,
      operator: { openId: "ou_owner" },
      action: { tag: "button", value: { a: "resend" } },
    } as never);
    await waitFor(() => sent.length > 0);
    assert.match(JSON.stringify(sent[0].input), /继续跑一遍回归/, "反复重试不该把文本弄丢");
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
