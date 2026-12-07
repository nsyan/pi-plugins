#!/usr/bin/env node
/**
 * M0 spike：验证三件事——① 凭据可用 ② bot 能发消息 ③ WS 长连接能收到 im.message.receive_v1。
 * 流程：起长连接 → bot 给 owner 发一条 ping → owner 回复任意内容 →
 *       打印事件结构 → 以 bot 身份回一条 pong → 结果落 ~/.pi/agent/feishu/spike-result.json → 退出。
 * 退出码：0=成功；1=事件处理异常；2=等回复超时；3=发 ping 失败；4=前置条件缺失。
 * 用法：pnpm --filter @nsyan/feishu spike:ws
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as Lark from "@larksuiteoapi/node-sdk";

const dir = join(homedir(), ".pi", "agent", "feishu");
const creds = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));
let cfg = {};
try { cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")); } catch {}
const resultPath = join(dir, "spike-result.json");
const exitAfter = (code, obj, note) => {
  try { writeFileSync(resultPath, `${JSON.stringify(obj, null, 1)}\n`); } catch {}
  if (note) console.log(note);
  process.exit(code);
};
if (!cfg.ownerOpenId) {
  console.error("config.json 缺 ownerOpenId（先跑 register-app）");
  exitAfter(4, { ok: false, stage: "precondition" });
}

const client = new Lark.Client({ appId: creds.appId, appSecret: creds.appSecret });
const wsClient = new Lark.WSClient({
  appId: creds.appId,
  appSecret: creds.appSecret,
  loggerLevel: Lark.LoggerLevel.error,
  onReady() { console.log("✅ WS 长连接已建立"); },
});

await wsClient.start({
  eventDispatcher: new Lark.EventDispatcher({}).register({
    "im.message.receive_v1": async (data) => {
      try {
        const m = data.message ?? {};
        console.log("📥 收到 im.message.receive_v1：");
        console.log("  sender  :", data.sender?.sender_id?.open_id ?? JSON.stringify(data.sender));
        console.log("  type    :", m.message_type, "| chat_type:", m.chat_type);
        console.log("  content :", m.content);
        // 注意：SDK typed 资源的路径参数在 payload.path（params 是 query），formatPayload 解构 { headers, params, data, path }
        await client.im.v1.message.reply({
          path: { message_id: m.message_id },
          data: { msg_type: "text", content: JSON.stringify({ text: "✅ spike OK：长连接收件正常。" }) },
        });
        exitAfter(0, { ok: true, at: new Date().toISOString(), event: data }, "✅ spike 通过");
      } catch (e) {
        exitAfter(1, { ok: false, stage: "handle-event", error: String(e?.message ?? e), event: data });
      }
    },
  }),
});

console.log("WSClient.start() 已返回，发 ping 给 owner…");
const resp = await client.im.v1.message.create({
  params: { receive_id_type: "open_id" },
  data: {
    receive_id: cfg.ownerOpenId,
    msg_type: "text",
    content: JSON.stringify({ text: "Pi spike：请回复任意内容（验证长连接收件，5 分钟内有效）" }),
  },
});
if (resp.code !== 0) {
  exitAfter(3, { ok: false, stage: "send-ping", code: resp.code, msg: resp.msg }, `❌ 发 ping 失败 code=${resp.code} ${resp.msg}`);
}
console.log(`✅ ping 已发出（message_id=${resp.data?.message_id}），等 owner 回复（300s 超时）…`);
setTimeout(() => exitAfter(2, { ok: false, stage: "wait-reply", reason: "300s 无回复" }), 300_000);
