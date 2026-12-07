#!/usr/bin/env node
/**
 * 一次性应用创建脚本（md P2 #20「扫码创建飞书应用」提前使用）。
 *
 * 流程：运行 → 终端打印确认链接 → 飞书 App 扫码（或浏览器打开链接）→ 确认创建 →
 *       应用以指定名称创建，权限/事件/回调按下方清单预配，确认后即生效（无需再进后台发版本）。
 *
 * 用法：
 *   pnpm --filter @nsyan/feishu register-app              # 应用名默认 Pi
 *   pnpm --filter @nsyan/feishu register-app --name 某名字
 *   pnpm --filter @nsyan/feishu register-app --force      # 覆盖已存在的 credentials.json
 *
 * 产物：
 *   ~/.pi/agent/feishu/credentials.json  0600（appId/appSecret，不打印到终端）
 *   ~/.pi/agent/feishu/config.json       ownerOpenId 为空时写入扫码人 open_id
 */
import { exec } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as Lark from "@larksuiteoapi/node-sdk";
import qrcode from "qrcode-terminal";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const appName = flag("--name") ?? "Pi";
const force = argv.includes("--force");
const dir = join(homedir(), ".pi", "agent", "feishu");
const credsPath = join(dir, "credentials.json");

if (existsSync(credsPath) && !force) {
  console.error(`已存在 ${credsPath}，避免覆盖；确认要重建请加 --force`);
  process.exit(1);
}

console.log(`正在发起应用创建流程（名称：${appName}）…`);

/** @type {any} */
let result;
try {
  result = await Lark.registerApp({
    appPreset: {
      name: appName,
      desc: "在飞书里驱动 pi coding agent：单聊对话、历史回放、分支",
    },
    addons: {
      // 最小基座：仅机器人能力，不带入平台默认模板的业务权限
      preset: false,
      scopes: {
        tenant: [
          "im:message:send_as_bot",      // 机器人发消息
          "im:message.p2p_msg:readonly", // 接收单聊消息（im.message.receive_v1 依赖）
          "im:chat:readonly",            // 读取会话信息（绑定与展示；确认页若提示无效可去掉重跑）
        ],
      },
      events: { items: { tenant: ["im.message.receive_v1"] } },
      callbacks: { items: ["card.action.trigger"] },
    },
    onQRCodeReady(info) {
      console.log("\n──────────────────────────────────────────────");
      console.log("方式一：用飞书 App 扫下面终端二维码（推荐）；");
      console.log("方式二：用浏览器打开链接后确认（已自动打开浏览器）：");
      console.log(info.url);
      console.log(`（expireIn=${info.expireIn}；过期请重跑本脚本）`);
      try {
        qrcode.generate(info.url, { small: true }, (q) => console.log(q));
      } catch {}
      try {
        const open =
          process.platform === "darwin" ? "open" :
          process.platform === "linux" ? "xdg-open" : "start";
        exec(`${open} "${info.url}"`, () => {});
      } catch {}
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "register-url.txt"), `${info.url}\n`);
      } catch {}
    },
  });
} catch (err) {
  console.error("创建流程未完成：", err?.message ?? err);
  process.exit(1);
}

// README 返回值是 snake_case（client_id / user_info.open_id），做一次兼容读取
const appId = result.client_id ?? result.clientId;
const appSecret = result.client_secret ?? result.clientSecret;
const ownerOpenId = result.user_info?.open_id ?? result.user_info?.openId ?? "";

if (!appId || !appSecret) {
  console.error("返回缺少 client_id/client_secret：", JSON.stringify(Object.keys(result)));
  process.exit(1);
}

mkdirSync(dir, { recursive: true });
const creds = { appId, appSecret, ownerOpenIdCandidate: ownerOpenId, createdAt: new Date().toISOString() };
const tmp = `${credsPath}.tmp`;
writeFileSync(tmp, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
chmodSync(tmp, 0o600);
renameSync(tmp, credsPath);
chmodSync(credsPath, 0o600);

// owner：扫码人即 owner（个人自用）；config.json 已有 ownerOpenId 时不覆盖
let ownerNote = "（config.json 未改动：无此文件或 ownerOpenId 已设置）";
if (ownerOpenId) {
  const cfgPath = join(dir, "config.json");
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  } catch {}
  if (!cfg.ownerOpenId) {
    cfg.ownerOpenId = ownerOpenId;
    const t2 = `${cfgPath}.tmp`;
    writeFileSync(t2, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    chmodSync(t2, 0o600);
    renameSync(t2, cfgPath);
    chmodSync(cfgPath, 0o600);
    ownerNote = "（已写入 config.json 的 ownerOpenId）";
  }
}

try {
  unlinkSync(join(dir, "register-url.txt"));
} catch {}

console.log(`\n✅ 应用已创建：${appId}（${appName}）`);
console.log(`凭据已写入 ${credsPath}（0600，不回显）`);
console.log(`owner：${ownerOpenId || "未知"} ${ownerNote}`);
console.log("\n下一步：回 pi 会话说一声，继续 M0（WS spike 验证长连接收消息）。");
