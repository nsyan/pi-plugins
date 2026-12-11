#!/usr/bin/env node
/**
 * 配置机器人原生菜单（#8）：把常用命令钉在输入框左侧，手机/PC 都是原生控件，不占卡片。
 *
 * 用的是「千人千面菜单」接口 POST /open-apis/bot/v3/bot_menu（bot 侧 SDK 无封装，走 fetch）：
 * - 必须 tenant_access_token；scope: application:bot.menu:write
 * - bot_menu_items 最多 5 项（官方数据校验 1~5）
 * - behavior type = "send_message" 的语义是「把菜单项名称当消息发给会话」，
 *   所以 name 必须直接写成命令本身（/new），不要写成「新建会话」——那样发出去的是这句话。
 * - 传 user_id 时只对该用户可见（owner 单聊场景正好），user_id_type 默认 open_id。
 *
 * 用法：
 *   pnpm --filter @nsyan/feishu bot-menu            # 读 ~/.pi/agent/feishu/{credentials,config}.json
 *   pnpm --filter @nsyan/feishu bot-menu --dry-run  # 只打印请求体
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = process.env.FEISHU_CONFIG_DIR ?? join(homedir(), ".pi", "agent", "feishu");
const dryRun = process.argv.includes("--dry-run");

function readJson(name) {
  return JSON.parse(readFileSync(join(dir, name), "utf8"));
}

let cfg = {};
try {
  cfg = readJson("config.json");
} catch {
  // 未绑定 owner：仍可配置全局菜单（不传 user_id）
}

/**
 * 一级菜单（飞书硬上限 5 项）：name 即点击后发送的文本。顺序按用户口径：**project 第 1、new 第 2**。
 * /model 不在菜单里：/model 仍可手打，新建会话卡上也有「切换模型」按钮，
 * 不像 /stop 那样有时效性。
 */
const ITEMS = [
  { name: "/project", i18n_name: { zh_cn: "/project", en_us: "/project" }, icon: { ud_icon: { token: "folder_outlined", color: "blue" } }, tag: "project" },
  { name: "/new", i18n_name: { zh_cn: "/new", en_us: "/new" }, icon: { ud_icon: { token: "add_outlined", color: "blue" } }, tag: "new" },
  { name: "/sessions", i18n_name: { zh_cn: "/sessions", en_us: "/sessions" }, icon: { ud_icon: { token: "list_outlined", color: "blue" } }, tag: "sessions" },
  { name: "/replay", i18n_name: { zh_cn: "/replay", en_us: "/replay" }, icon: { ud_icon: { token: "history_outlined", color: "blue" } }, tag: "replay" },
  { name: "/stop", i18n_name: { zh_cn: "/stop", en_us: "/stop" }, icon: { ud_icon: { token: "stop_outlined", color: "red" } }, tag: "stop" },
].map((item) => ({ ...item, behaviors: [{ type: "send_message", is_primary: true }] }));

const body = { bot_menu: { bot_menu_items: ITEMS } };
if (cfg.ownerOpenId) body.user_id = cfg.ownerOpenId;

if (dryRun) {
  console.log(JSON.stringify(body, null, 2));
  process.exit(0);
}

async function main() {
  // 用 SDK 的 Client.request：它自己取 tenant_access_token、自己认 domain（飞书/Lark），
  // 以前这里手写 fetch + 硬编码 open.feishu.cn，Lark 租户直接 401。
  const Lark = await import("@larksuiteoapi/node-sdk");
  const creds = readJson("credentials.json");
  const client = new Lark.Client({
    appId: creds.appId,
    appSecret: creds.appSecret,
    loggerLevel: Lark.LoggerLevel.error,
    ...(process.env.FEISHU_DOMAIN === "lark" ? { domain: Lark.Domain.Lark } : {}),
  });
  let r;
  try {
    r = await client.request({
      method: "POST",
      url: "/open-apis/bot/v3/bot_menu",
      ...(body.user_id ? { params: { user_id_type: "open_id" } } : {}),
      data: body,
    });
  } catch (e) {
    throw new Error(`配置菜单请求失败：${e?.message ?? e}`);
  }
  if (r?.code !== 0) {
    const hint =
      r?.code === 99991672 || r?.code === 99991679
        ? "缺权限 application:bot.menu:write：先在开发者后台开通（或重跑 pnpm --filter @nsyan/feishu grant-scopes），再发一版应用。"
        : r?.code === 230027
          ? "无权限：确认应用已发布且机器人能力已开启。"
          : "检查 items 数量（1~5）、name 长度（2~60）、icon token 是否在图标库里。";
    throw new Error(`配置菜单失败：${r?.code} ${r?.msg}\n${hint}`);
  }

  console.log(`✅ 机器人菜单已写入${body.user_id ? `（仅 owner ${String(body.user_id).slice(0, 10)}… 可见）` : "（全局）"}：${ITEMS.map((i) => i.name).join(" ")}`);
  console.log("提示：客户端需 ≥7.22 才显示悬浮菜单；菜单生效有延迟，发布版本后请等 5 分钟再看。");
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
