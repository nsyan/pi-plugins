/**
 * 扫码创建飞书应用（P2 #20）：把 scripts/register-app.mjs 的能力搬进向导。
 *
 * 与脚本版的区别：
 * - 二维码由 core/qr.ts 画成半块字符（终端/TUI 都能扫），不再用 ANSI 背景色方块；
 * - 链接走 OSC 8 超链接 + 自动打开浏览器（src/setup/browser.ts）；
 * - 流程是异步的（registerApp 内部轮询扫码状态，最长 10 分钟），所以用 onEvent 回调驱动 UI，
 *   而不是在向导里 await 到底（否则整个 TUI 卡住，用户看不到二维码）。
 *
 * 权限/事件/回调清单与脚本版保持一致（最小基座：只开机器人能力，不带平台默认业务权限）。
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import { saveCredentials, type Credentials } from "../core/credentials.js";
import { openInBrowser } from "./browser.js";

/** daemon 运行所需的最小权限集（与 scripts/register-app.mjs 同步；改一处要改两处） */
export const MINIMAL_TENANT_SCOPES = [
  "im:message:send_as_bot",
  "im:message.p2p_msg:readonly",
  "im:chat:readonly",
  // 机器人原生菜单（scripts/configure-bot-menu.mjs）需要；缺了会 403/99991672
  "application:bot.menu:write",
];

export const MINIMAL_EVENTS = ["im.message.receive_v1"];
export const MINIMAL_CALLBACKS = ["card.action.trigger"];

export type RegisterEvent =
  | { type: "qr"; url: string; expireInSec: number; browserOpened: boolean }
  | { type: "status"; status: "polling" | "slow_down" | "domain_switched"; interval?: number }
  | { type: "created"; appId: string; ownerOpenId?: string; credentialsPath: string }
  | { type: "error"; message: string };

export interface RegisterOptions {
  appName?: string;
  /** 二维码就绪时回调（向导在这里画码 + 开浏览器） */
  onEvent: (e: RegisterEvent) => void;
  /** 配置目录（默认 ~/.pi/agent/feishu） */
  configDir?: string;
  /** 不真的开浏览器（测试/预览） */
  noBrowser?: boolean;
  signal?: AbortSignal;
}

/**
 * 发起创建流程，resolve 时凭据已落盘。失败抛错（调用方转成向导里的错误文案）。
 * 注意：本函数会一直等到用户扫码确认或超时，调用方应放在后台任务里跑。
 */
export async function registerAppWithQr(opts: RegisterOptions): Promise<Credentials> {
  const appName = opts.appName ?? "Pi";
  let result: Awaited<ReturnType<typeof Lark.registerApp>>;
  try {
    result = await Lark.registerApp({
      appPreset: {
        name: appName,
        desc: "在飞书里驱动 pi coding agent：单聊对话、历史回放、分支",
      },
      addons: {
        preset: false,
        scopes: { tenant: MINIMAL_TENANT_SCOPES },
        events: { items: { tenant: MINIMAL_EVENTS } },
        callbacks: { items: MINIMAL_CALLBACKS },
      },
      signal: opts.signal,
      onQRCodeReady(info) {
        const browserOpened = opts.noBrowser ? false : openInBrowser(info.url);
        opts.onEvent({ type: "qr", url: info.url, expireInSec: info.expireIn, browserOpened });
      },
      onStatusChange(info) {
        opts.onEvent({ type: "status", status: info.status, interval: info.interval });
      },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    opts.onEvent({ type: "error", message });
    throw e;
  }

  const appId = result.client_id ?? (result as { clientId?: string }).clientId;
  const appSecret = result.client_secret ?? (result as { clientSecret?: string }).clientSecret;
  const ownerOpenId = result.user_info?.open_id ?? "";
  if (!appId || !appSecret) {
    const message = `返回缺少 client_id/client_secret：${Object.keys(result).join(",")}`;
    opts.onEvent({ type: "error", message });
    throw new Error(message);
  }

  const creds: Credentials = {
    appId,
    appSecret,
    ...(ownerOpenId ? { ownerOpenIdCandidate: ownerOpenId } : {}),
    createdAt: new Date().toISOString(),
  };
  saveCredentials(creds, opts.configDir);
  opts.onEvent({ type: "created", appId, ownerOpenId: ownerOpenId || undefined, credentialsPath: "credentials.json" });
  return creds;
}
