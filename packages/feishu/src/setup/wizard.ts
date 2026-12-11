/**
 * 绑定向导（在 pi 会话里用文字对话完成整个绑定）。
 *
 * 设计取舍：所有交互走 ctx.ui（select / confirm / input / notify / setWidget），
 * 因为它在 TUI 与 pi web（RPC）里都能用；不依赖任何 TUI 专有 API，
 * 所以同一份代码在终端和网页里表现一致。
 *
 * 流程是线性的三段（不是状态机回跳，避免「跳过 daemon → 又回到 daemon」这类死循环）：
 *   ① 凭据   —— 扫码建应用（终端画二维码 + 自动开浏览器）或手填 App ID/Secret
 *   ② daemon —— 起常驻服务（后台 spawn）。没跑起来就绑不了，只给「启动 / 稍后再说」
 *   ③ owner  —— 生成 6 位码 → 用户在飞书私聊机器人发送 → 轮询到 ownerOpenId 落盘
 * 每段内部可以重试（换码、重新启动），但不会退回上一段。任意一步取消即整体退出。
 *
 * 幂等：每次运行都从磁盘重新读状态，已完成的段自动跳过，重复运行不会重复写盘。
 */
import { join } from "node:path";
import { saveConfig, loadConfig, validateConfig, type FeishuConfig } from "../core/config.js";
import {
  credentialsLookValid,
  currentStep,
  formatBindCode,
  bindCodeRemainingSec,
  checklist,
  STEP_TITLES,
  type SetupSnapshot,
} from "../core/setup.js";
import { defaultConfigDir, loadCredentials, saveCredentials, isValidAppId, maskId } from "../core/credentials.js";
import { daemonState, describeDaemon, readStatusFile } from "../core/daemon-state.js";
import { issueAndSave, readBindCodeFile } from "../core/bind-code.js";
import { startDaemon } from "./daemon-control.js";
import { registerAppWithQr } from "./register-app.js";
import { linkLine, qrPanelLines } from "../ui/render.js";

/** 向导能用的最小 ctx 面（不 import pi 类型，方便 tsx 直接跑与单测） */
export interface WizardCtx {
  ui: {
    notify: (msg: string, kind?: "info" | "warning" | "error" | "success") => void;
    select: (title: string, options: string[], opts?: any) => Promise<string | undefined>;
    confirm: (title: string, message: string, opts?: any) => Promise<boolean>;
    input: (title: string, placeholder?: string, opts?: any) => Promise<string | undefined>;
    setWidget?: (key: string, lines: string[] | undefined, opts?: any) => void;
    setStatus?: (key: string, value: string | undefined) => void;
  };
  mode?: string;
}

export interface WizardDeps {
  configDir?: string;
  /** 不真的开浏览器（测试/预览） */
  noBrowser?: boolean;
  /** 不真的起 daemon（测试） */
  noSpawn?: boolean;
  /** 轮询绑定结果的间隔与上限（毫秒） */
  pollMs?: number;
  pollTimeoutMs?: number;
  now?: () => number;
}

const CANCEL = "取消";

export function configDirOf(deps: WizardDeps): string {
  return deps.configDir ?? defaultConfigDir();
}

/** 当前快照（全部从磁盘读，不缓存，保证与 daemon/CLI 看到的一致） */
export function snapshot(deps: WizardDeps = {}): SetupSnapshot {
  const dir = configDirOf(deps);
  const creds = loadCredentials(dir);
  const cfg = loadConfig(join(dir, "config.json"));
  return {
    hasCredentials: credentialsLookValid(creds),
    appId: creds?.appId,
    daemon: daemonState(dir),
    ownerOpenId: cfg.ownerOpenId ?? "",
    bind: readBindCode(dir),
    now: deps.now?.() ?? Date.now(),
  };
}

/** 读终端生成的绑定码状态（CLI 与向导共写这一个文件） */
export function readBindCode(dir: string): { code: string; expiresAt: number } | undefined {
  const f = readBindCodeFile(dir);
  return f ? { code: f.code, expiresAt: f.expiresAt } : undefined;
}

/** 生成新的绑定码并落盘（0600）。与 bin/pi-feishu.mjs 写同一份格式，daemon 启动时读它 */
export function issueBindCode(dir: string, cfg: FeishuConfig, now = Date.now()): { code: string; expiresAt: number } {
  return issueAndSave(dir, cfg.bindCode, now);
}

/** 面板正文（/feishu status 与向导首屏共用） */
export function statusLines(s: SetupSnapshot, deps: WizardDeps = {}): string[] {
  const dir = configDirOf(deps);
  const lines = [`pi-feishu · ${STEP_TITLES[currentStep(s)]}`, ""];
  for (const item of checklist(s)) {
    lines.push(`${item.ok ? "✅" : "⬜"} ${item.label}${item.detail ? ` — ${item.detail}` : ""}`);
  }
  if (s.daemon.state === "running") lines.push("", describeDaemon(s.daemon, readStatusFile(dir)));
  return lines;
}

/** 机器人入口链接（p2p 会话没有稳定 URL，用 bot open 深链） */
export function botEntryUrl(appId?: string): string {
  return appId
    ? `https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(appId)}`
    : "https://applink.feishu.cn/client/chat/open";
}

// ---------------- 主流程 ----------------

export async function runWizard(ctx: WizardCtx, deps: WizardDeps = {}): Promise<void> {
  if (!(await ensureCredentials(ctx, deps))) return;
  if (!(await ensureDaemon(ctx, deps))) return;
  if (!(await ensureOwner(ctx, deps))) return;
  await showDone(ctx, deps);
}

/** ① 凭据：已有则跳过 */
async function ensureCredentials(ctx: WizardCtx, deps: WizardDeps): Promise<boolean> {
  if (credentialsLookValid(loadCredentials(configDirOf(deps)))) return true;
  for (;;) {
    const choice = await ctx.ui.select("还没有飞书应用凭据，怎么做？", [
      "扫码创建新应用（推荐，自动配好权限）",
      "手填已有应用的 App ID / Secret",
      CANCEL,
    ]);
    if (!choice || choice === CANCEL) {
      ctx.ui.notify("已取消。随时运行 /feishu 继续。", "info");
      return false;
    }
    const ok = choice.startsWith("扫码") ? await scanCreate(ctx, deps) : await manualCredentials(ctx, deps);
    if (ok && credentialsLookValid(loadCredentials(configDirOf(deps)))) return true;
    // 失败就回到选择菜单，不退出（用户可能想换一种方式）
  }
}

async function manualCredentials(ctx: WizardCtx, deps: WizardDeps): Promise<boolean> {
  const appId = (await ctx.ui.input("App ID（cli_ 开头）", "cli_axxxxxxxxxxxxxxx"))?.trim();
  if (!appId) return false;
  if (!isValidAppId(appId)) {
    ctx.ui.notify("App ID 需以 cli_ 开头", "error");
    return false;
  }
  const appSecret = (await ctx.ui.input("App Secret（只写本地 0600 文件，不回显）", ""))?.trim();
  if (!appSecret) return false;
  saveCredentials({ appId, appSecret }, configDirOf(deps));
  ctx.ui.notify(`凭据已保存（${maskId(appId)}）。`, "success");
  return true;
}

async function scanCreate(ctx: WizardCtx, deps: WizardDeps): Promise<boolean> {
  const dir = configDirOf(deps);
  ctx.ui.notify("正在发起应用创建…终端会显示二维码，也会自动打开浏览器", "info");
  const controller = new AbortController();
  try {
    const creds = await registerAppWithQr({
      onEvent: (e) => {
        if (e.type === "qr") {
          const lines = qrPanelLines({
            url: e.url,
            title: "用飞书 App 扫码创建应用：",
            footer: [
              e.browserOpened ? "已自动打开浏览器，也可以直接点上面的链接确认。" : "请手动打开上面的链接确认。",
              `链接 ${Math.round(e.expireInSec / 60)} 分钟内有效，过期重新运行 /feishu 即可。`,
            ],
          });
          ctx.ui.setWidget?.("feishu-qr", lines);
          ctx.ui.notify(`二维码已显示在输入框上方；链接：${e.url}`, "info");
        } else if (e.type === "error") {
          ctx.ui.notify(`创建失败：${e.message}`, "error");
        }
      },
      configDir: dir,
      noBrowser: deps.noBrowser,
      signal: controller.signal,
    });
    ctx.ui.setWidget?.("feishu-qr", undefined);

    // 扫码人即 owner（个人自用场景），但仍让用户确认一次，避免替别人绑上
    const owner = creds.ownerOpenIdCandidate;
    if (owner) {
      const cfg = loadConfig(join(dir, "config.json"));
      if (!cfg.ownerOpenId) {
        const use = await ctx.ui.confirm("绑定 owner", `扫码人就是你？把 open_id ${owner} 设为唯一 owner？`);
        if (use) saveConfig({ ...cfg, ownerOpenId: owner }, join(dir, "config.json"));
      }
    }
    ctx.ui.notify(`应用已创建：${maskId(creds.appId)}`, "success");
    return true;
  } catch {
    return false;
  } finally {
    ctx.ui.setWidget?.("feishu-qr", undefined);
  }
}

/** ② daemon：没跑起来就绑不了（绑定码要靠它校验），所以只给「启动 / 稍后再说」 */
async function ensureDaemon(ctx: WizardCtx, deps: WizardDeps): Promise<boolean> {
  const dir = configDirOf(deps);
  if (daemonState(dir).state === "running") return true;

  for (;;) {
    const st = daemonState(dir);
    if (st.state === "running") return true;
    const reason = st.state === "stopped" ? st.reason : st.reason;
    const choice = await ctx.ui.select(`常驻服务没在运行（${reason}）`, [
      "现在启动（后台常驻）",
      "稍后再说（绑定必须在它运行时完成）",
      CANCEL,
    ]);
    if (!choice || choice === CANCEL) return false;
    if (choice.startsWith("稍后")) {
      ctx.ui.notify("已跳过。下次运行 /feishu 会从启动服务这一步继续。", "info");
      return false;
    }
    if (deps.noSpawn) {
      ctx.ui.notify("（预览模式）跳过实际启动", "info");
      return true;
    }
    const r = await startDaemon({ configDir: dir });
    if (!r.ok) {
      ctx.ui.notify(`启动失败：${r.error}`, "error");
      continue; // 让用户重试或换「稍后再说」
    }
    ctx.ui.notify(`daemon 已启动 pid=${r.pid}。日志：${r.logPath}`, "success");
    return true;
  }
}

/** ③ owner：发码 → 等回执；换码/查看入口都在这一层循环 */
async function ensureOwner(ctx: WizardCtx, deps: WizardDeps): Promise<boolean> {
  const dir = configDirOf(deps);
  for (;;) {
    if (loadConfig(join(dir, "config.json")).ownerOpenId) return true;

    const cfg = loadConfig(join(dir, "config.json"));
    const now = deps.now?.() ?? Date.now();
    const existing = readBindCode(dir);
    const bind = existing && now <= existing.expiresAt ? existing : issueBindCode(dir, cfg, now);
    const remaining = bindCodeRemainingSec(bind, now);

    const panel = [
      "在飞书里私聊机器人，把下面这 6 位数字发给它，你就成为 owner。",
      "",
      `        ${formatBindCode(bind.code)}`,
      "",
      `有效期还剩 ${Math.floor(remaining / 60)} 分 ${remaining % 60} 秒（过期选「重新生成」）。`,
      "绑定成功前机器人只认这 6 位数字，发别的内容不会响应。",
    ];
    ctx.ui.setWidget?.("feishu-bind", panel);
    ctx.ui.notify(`绑定码 ${formatBindCode(bind.code)}（${Math.floor(remaining / 60)} 分钟内有效）`, "info");

    const choice = await ctx.ui.select("绑定码已生成，接下来：", [
      "我已在飞书发送，去确认（自动轮询）",
      "重新生成绑定码",
      "打开机器人会话（链接 + 二维码）",
      CANCEL,
    ]);
    ctx.ui.setWidget?.("feishu-bind", undefined);
    if (!choice || choice === CANCEL) return false;
    if (choice.startsWith("重新生成")) continue;
    if (choice.startsWith("打开机器人")) {
      await showBotEntry(ctx, deps);
      continue;
    }

    // 「去确认」：轮询到 ownerOpenId 出现为止
    const got = await waitForOwner(ctx, deps);
    if (got) return true;
    const again = await ctx.ui.confirm("还没收到回执", "可能没发出去或码已过期。重新生成绑定码再试一次？");
    if (!again) return false;
  }
}

async function waitForOwner(ctx: WizardCtx, deps: WizardDeps): Promise<boolean> {
  const dir = configDirOf(deps);
  const pollMs = deps.pollMs ?? 2000;
  const timeoutMs = deps.pollTimeoutMs ?? 180_000;
  const started = deps.now?.() ?? Date.now();
  ctx.ui.notify("等待飞书侧回执…（绑定成功后我会自动继续）", "info");

  for (;;) {
    const cfg = loadConfig(join(dir, "config.json"));
    if (cfg.ownerOpenId) {
      ctx.ui.notify(`✅ 绑定成功：owner = ${cfg.ownerOpenId}`, "success");
      ctx.ui.setStatus?.("feishu-verify", undefined);
      return true;
    }
    const now = deps.now?.() ?? Date.now();
    if (now - started > timeoutMs) return false;
    ctx.ui.setStatus?.("feishu-verify", `等待绑定回执…已等 ${Math.floor((now - started) / 1000)}s`);
    await sleep(pollMs);
  }
}

/** 机器人入口：二维码 + 可点链接 + 自动开浏览器 */
async function showBotEntry(ctx: WizardCtx, deps: WizardDeps): Promise<void> {
  const appId = loadCredentials(configDirOf(deps))?.appId;
  const url = botEntryUrl(appId);
  const lines = qrPanelLines({
    url,
    title: "用飞书 App 扫码打开机器人会话：",
    footer: ["扫码后直接发 6 位绑定码即可。"],
  });
  ctx.ui.setWidget?.("feishu-bot", lines);
  ctx.ui.notify(linkLine("机器人入口", url), "info");
  await ctx.ui.confirm("机器人入口", "二维码与链接已显示（浏览器已尝试自动打开）。看完点确认继续。");
  ctx.ui.setWidget?.("feishu-bot", undefined);
}

/** 完成面板 */
async function showDone(ctx: WizardCtx, deps: WizardDeps): Promise<void> {
  const dir = configDirOf(deps);
  const s = snapshot(deps);
  const cfg = loadConfig(join(dir, "config.json"));
  const errs = validateConfig(cfg);
  if (errs.length) ctx.ui.notify(`配置有问题：${errs.join("；")}`, "error");

  const lines = [
    "✅ pi-feishu 已就绪",
    "",
    `App：${maskId(s.appId ?? "")}`,
    `owner：${cfg.ownerOpenId}`,
    `默认项目：${cfg.defaultCwd || "(未设置，/new <路径> 指定)"}`,
    `daemon：${describeDaemon(s.daemon)}`,
    "",
    "在飞书里直接发消息就是对话。常用命令：",
    "/new [路径]  新建会话     /sessions  会话列表",
    "/project    项目列表     /replay    只读回放",
    "/model      切模型       /stop      停止生成",
    "/stop       停止生成     /unbind    解除绑定",
  ];
  ctx.ui.setWidget?.("feishu-done", lines);
  ctx.ui.notify("pi-feishu 已就绪，去飞书发消息吧。", "success");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
