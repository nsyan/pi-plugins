#!/usr/bin/env node
/**
 * 增量授权脚本：把旧应用（颜士楠的飞书 CLI，cli_aa8d78448c781cc6）的权限清单对齐到 Pi 应用。
 * 依据 2026-12-07 两边 /application/v6/scopes 实测比对（tenant 32→33、user 0→150）。
 * 流程：运行 → 自动弹浏览器/终端二维码 → 飞书扫码 → 确认页显示权限 diff → 确认后即生效。
 * 用法：pnpm --filter @nsyan/feishu grant-scopes
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "node:child_process";
import * as Lark from "@larksuiteoapi/node-sdk";
import qrcode from "qrcode-terminal";

const dir = join(homedir(), ".pi", "agent", "feishu");
const creds = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));

/** 应用身份（tenant）目标清单：daemon 运行所需（cardkit 流式/im 收发/im:resource 附件等） */
const TENANT_SCOPES = [
    "application:application:self_manage",
    "application:bot.menu:write",
    "cardkit:card:read",
    "cardkit:card:write",
    "contact:contact.base:readonly",
    "docs:document.comment:create",
    "docs:document.comment:delete",
    "docs:document.comment:read",
    "docs:document.comment:update",
    "docs:document.comment:write_only",
    "docx:document.block:convert",
    "docx:document:create",
    "docx:document:readonly",
    "docx:document:write_only",
    "drive:drive.metadata:readonly",
    "im:chat.members:bot_access",
    "im:chat:create",
    "im:chat:read",
    "im:chat:readonly",
    "im:chat:update",
    "im:message.group_at_msg.include_bot:readonly",
    "im:message.group_at_msg:readonly",
    "im:message.p2p_msg:readonly",
    "im:message.pins:read",
    "im:message.pins:write_only",
    "im:message.reactions:read",
    "im:message.reactions:write_only",
    "im:message:readonly",
    "im:message:send_as_bot",
    "im:message:send_multi_users",
    "im:message:send_sys_msg",
    "im:message:update",
    "im:resource"
  ];

/** 用户身份（user）目标清单：daemon 当前无 user_access_token，属休眠储备（对齐旧应用） */
const USER_SCOPES = [
    "approval:instance:read",
    "approval:instance:write",
    "approval:task:read",
    "approval:task:write",
    "base:app:copy",
    "base:app:create",
    "base:app:read",
    "base:app:update",
    "base:dashboard:create",
    "base:dashboard:delete",
    "base:dashboard:read",
    "base:dashboard:update",
    "base:field:create",
    "base:field:delete",
    "base:field:read",
    "base:field:update",
    "base:form:create",
    "base:form:delete",
    "base:form:read",
    "base:form:update",
    "base:history:read",
    "base:record:create",
    "base:record:delete",
    "base:record:read",
    "base:record:update",
    "base:role:create",
    "base:role:delete",
    "base:role:read",
    "base:role:update",
    "base:table:create",
    "base:table:delete",
    "base:table:read",
    "base:table:update",
    "base:view:read",
    "base:view:write_only",
    "base:workflow:create",
    "base:workflow:delete",
    "base:workflow:read",
    "base:workflow:update",
    "base:workspace:list",
    "bitable:app",
    "board:whiteboard:node:create",
    "board:whiteboard:node:delete",
    "board:whiteboard:node:read",
    "calendar:calendar.event:create",
    "calendar:calendar.event:delete",
    "calendar:calendar.event:read",
    "calendar:calendar.event:update",
    "calendar:calendar.free_busy:read",
    "calendar:calendar:create",
    "calendar:calendar:delete",
    "calendar:calendar:read",
    "calendar:calendar:update",
    "contact:contact.base:readonly",
    "contact:user.base:readonly",
    "contact:user.basic_profile:readonly",
    "contact:user:search",
    "docs:document.comment:create",
    "docs:document.comment:delete",
    "docs:document.comment:read",
    "docs:document.comment:update",
    "docs:document.comment:write_only",
    "docs:document.content:read",
    "docs:document.media:download",
    "docs:document.media:upload",
    "docs:document:copy",
    "docs:document:export",
    "docs:document:import",
    "docs:event:subscribe",
    "docs:permission.member:auth",
    "docs:permission.member:create",
    "docs:permission.member:transfer",
    "docs:permission.setting:read",
    "docs:permission.setting:write_only",
    "docx:document",
    "docx:document:create",
    "docx:document:readonly",
    "docx:document:write_only",
    "drive:drive",
    "drive:drive.metadata:readonly",
    "drive:file:download",
    "drive:file:upload",
    "drive:file:view_record:readonly",
    "im:chat.members:read",
    "im:chat.members:write_only",
    "im:chat:create_by_user",
    "im:chat:read",
    "im:chat:update",
    "im:feed.flag:read",
    "im:feed.flag:write",
    "im:message",
    "im:message.group_msg:get_as_user",
    "im:message.p2p_msg:get_as_user",
    "im:message.pins:read",
    "im:message.pins:write_only",
    "im:message.reactions:read",
    "im:message.reactions:write_only",
    "im:message.send_as_user",
    "im:message:readonly",
    "im:message:recall",
    "mail:event",
    "mail:user_mailbox.mail_contact:read",
    "mail:user_mailbox.mail_contact:write",
    "mail:user_mailbox.message.address:read",
    "mail:user_mailbox.message.body:read",
    "mail:user_mailbox.message.subject:read",
    "mail:user_mailbox.message:modify",
    "mail:user_mailbox.message:readonly",
    "mail:user_mailbox:readonly",
    "minutes:minutes.search:read",
    "offline_access",
    "report:task:readonly",
    "search:docs:read",
    "search:message",
    "sheets:spreadsheet.meta:read",
    "sheets:spreadsheet.meta:write_only",
    "sheets:spreadsheet:create",
    "sheets:spreadsheet:read",
    "sheets:spreadsheet:write_only",
    "slides:presentation:create",
    "slides:presentation:read",
    "slides:presentation:update",
    "slides:presentation:write_only",
    "space:document:delete",
    "space:document:move",
    "space:document:shortcut",
    "space:folder:create",
    "task:attachment:write",
    "task:comment:write",
    "task:task:read",
    "task:task:write",
    "task:tasklist:read",
    "task:tasklist:write",
    "vc:meeting.meetingevent:read",
    "vc:meeting.search:read",
    "vc:note:read",
    "vc:record:readonly",
    "wiki:member:create",
    "wiki:member:retrieve",
    "wiki:member:update",
    "wiki:node:copy",
    "wiki:node:create",
    "wiki:node:move",
    "wiki:node:read",
    "wiki:node:retrieve",
    "wiki:node:update",
    "wiki:space:read",
    "wiki:space:retrieve",
    "wiki:space:write_only",
    "wiki:wiki:readonly"
  ];

console.log(`正在为 ${creds.appId}（Pi）发起增量授权（tenant ${TENANT_SCOPES.length} 项 + user ${USER_SCOPES.length} 项）…`);

/** @type {any} */
let result;
try {
  result = await Lark.registerApp({
    appId: creds.appId,
    addons: {
      scopes: { tenant: TENANT_SCOPES, user: USER_SCOPES },
      events: { items: { tenant: ["im.message.receive_v1"] } },
      callbacks: { items: ["card.action.trigger"] },
    },
    onQRCodeReady(info) {
      console.log("\n──────────────────────────────────────────────");
      console.log("用飞书 App 扫下面的码，或浏览器打开链接（已自动打开）确认权限 diff：");
      console.log(info.url);
      console.log(`（expireIn=${info.expireIn}；过期请重跑）\n`);
      try { qrcode.generate(info.url, { small: true }, (q) => console.log(q)); } catch {}
      try {
        const open = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : "start";
        exec(`${open} "${info.url}"`, () => {});
      } catch {}
      try { writeFileSync(join(dir, "register-url.txt"), `${info.url}\n`); } catch {}
    },
  });
} catch (err) {
  console.error("授权流程未完成：", err?.message ?? err);
  process.exit(1);
}

const newSecret = result.client_secret ?? result.clientSecret;
if (newSecret && newSecret !== creds.appSecret) {
  const next = { ...creds, appSecret: newSecret, rotatedAt: new Date().toISOString() };
  const tmp = `${join(dir, "credentials.json")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, join(dir, "credentials.json"));
  chmodSync(join(dir, "credentials.json"), 0o600);
  console.log("（secret 有轮换，credentials.json 已更新，仍 0600）");
}
console.log(`\n✅ 增量授权完成：${result.client_id ?? result.clientId}`);
