/**
 * 扩展入口（终端 pi 内）：/feishu 向导 + owner 登记 + 完成通知。
 * daemon 侧逻辑不在这里（AGENTS.md：index.ts 只做注册与 UI 编排，执行逻辑放 src/）。
 *
 * 登记门禁 ctx.mode === "tui"（设计 §7.2.3，防 daemon/pi-web 自锁）：
 * 用户级扩展会被每个以 agentDir=~/.pi/agent 装配的运行时加载，bindExtensions 会触发 session_start——
 * 不加门禁，daemon 自己的会话会登记成 tui、pid=daemon 然后拒绝自己。
 * app 字段按宿主识别：process.argv[1] 含 pi-web → "pi-web"（它谎报 tui），否则 "pi"。
 *
 * 光看 mode 不够：pi-web 从 0.10 起也报 "tui"（0.21.0 实测），而它的 next 进程
 * argv[1] 是 next 的 bin，detectApp 认不出来，结果网页会话被登记成 owner=tui、app=pi，
 * daemon 就按「该会话正在终端运行，请先在终端 /exit」拒绝接管——话术是错的。
 * 所以先探 getAllThemes()：真 TUI 非空，pi-web 恒 []；非真 TUI 登记成 owner=other、
 * app=pi-web，提示语才是「被 pi-web(pid …) 使用」。探不出来时按旧行为处理。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { OwnershipRegistry, ownershipForHost, type OwnershipEntry } from "./src/pi/ownership.js";
import { defaultConfigDir } from "./src/core/credentials.js";
import { runWizard, snapshot, statusLines, configDirOf } from "./src/setup/wizard.js";
import { daemonState, describeDaemon, readStatusFile } from "./src/core/daemon-state.js";
import { loadConfig } from "./src/core/config.js";
import { ensureDaemonRunning, startDaemon, stopDaemon, tailLog } from "./src/setup/daemon-control.js";

const FEISHU_DIR = defaultConfigDir();
const OWNERSHIP_FILE = join(FEISHU_DIR, "ownership.json");

function detectApp(): string {
  const a1 = process.argv[1] ?? "";
  if (/pi-web/i.test(a1)) return "pi-web";
  return "pi";
}

/** 本次登记该写成什么：真终端 = owner tui；谎报 tui 的 web 壳 = owner other + app pi-web */
function ownershipFor(ctx: any) {
  return ownershipForHost(ctx, detectApp);
}

export default function piFeishuExtension(pi: ExtensionAPI): void {
  // 登记：只认带 UI 的宿主；rpc/json/print 一律不写（daemon 自己登记 owner=daemon）
  pi.on("session_start", async (_event, ctx: any) => {
    if (ctx?.mode !== "tui") return;
    const file = ctx?.sessionManager?.getSessionFile?.() ?? (ctx as any)?.sessionFile;
    if (!file) return;
    try {
      const reg = new OwnershipRegistry(OWNERSHIP_FILE);
      reg.register(file, { ...ownershipFor(ctx), pid: process.pid });
    } catch {}
  });
  pi.on("session_shutdown", async (_event, ctx: any) => {
    if (ctx?.mode !== "tui") return;
    const file = ctx?.sessionManager?.getSessionFile?.() ?? (ctx as any)?.sessionFile;
    if (!file) return;
    try {
      new OwnershipRegistry(OWNERSHIP_FILE).release(file, process.pid);
    } catch {}
  });

  /**
   * /feishu —— 唯一入口。
   * 无参数 = 打开向导（未配置时从第 ① 步开始，已配置时显示状态并给动作菜单）。
   * 子命令给熟练用户留后门：status / start / stop / logs / release。
   */
  pi.registerCommand("feishu", {
    description: "飞书桥接：绑定向导 / 状态 / 启停常驻服务 / reload / 释放所有权",
    handler: async (args: string, ctx: any) => {
      const sub = (args ?? "").trim().toLowerCase();
      const dir = configDirOf({});

      if (sub === "status") {
        const s = snapshot();
        ctx.ui.notify(statusLines(s, {}).join("\n"), "info");
        return;
      }
      if (sub === "start" || sub === "stop" || sub === "logs") {
        if (sub === "logs") return void ctx.ui.notify(tailLog(dir, 60), "info");
        if (sub === "start") {
          const r = await startDaemon({ configDir: dir });
          ctx.ui.notify(r.ok ? `daemon 已启动 pid=${r.pid}` : `启动失败：${r.error}`, r.ok ? "success" : "error");
        } else {
          const r = await stopDaemon(dir);
          ctx.ui.notify(r.message, "info");
        }
        return;
      }
      if (sub === "reload") {
        // reload() 只在「命令上下文」可用（pi 的 CLI 没有 reload 子命令，shell 触发不了）
        const reload = (ctx as any)?.reload ?? (ctx as any)?.actions?.reload;
        if (typeof reload !== "function") return void (ctx.ui.notify("当前宿主不支持在命令里重载，请手动 /reload", "warning"));
        ctx.ui.notify("正在重载扩展（新装版本生效）…", "info");
        await reload.call(ctx);
        return;
      }
      if (sub === "release") {
        if (!(await import("node:fs")).existsSync(OWNERSHIP_FILE)) {
          ctx.ui.notify("pi-feishu：ownership.json 尚不存在（daemon 未运行过）", "info");
          return;
        }
        const reg = new OwnershipRegistry(OWNERSHIP_FILE);
        const file = ctx.sessionManager?.getSessionFile?.();
        const entries = reg.all();
        const mine: OwnershipEntry | undefined = file ? entries[file] : undefined;
        const lines = [
          `pi-feishu 登记：${Object.keys(entries).length} 条`,
          mine ? `本会话：owner=${mine.owner} app=${mine.app ?? "-"} pid=${mine.pid}` : "本会话：未登记",
        ];
        if (mine && mine.owner !== "daemon" && file) {
          const ok = reg.release(file, process.pid);
          lines.push(ok ? "已释放本会话所有权（飞书侧下一条消息可接管）" : "释放失败：登记的 pid 不是本进程");
        }
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      // 无参数：向导
      await runWizard(ctx as any, {});
    },
  });

  // 常驻服务守护：会话启动时检查 daemon，没跑就自动拉起（默认行为，可用 config.autoStartDaemon=false
  // 或 FEISHU_NO_AUTOSTART=1 关掉）。之前只在缺绑定时提示一句，用户每次都得手动 start，是设计缺陷。
  let autoStartTried = false;
  pi.on("session_start", async (_event, ctx: any) => {
    try {
      const s = snapshot();
      if (!s.hasCredentials) return;

      if (!s.ownerOpenId) {
        // 还没绑定 owner：提示走向导（这里不该自动起服务）
        if (ctx?.mode === "tui") ctx.ui.notify("pi-feishu 还没完成绑定：运行 /feishu 走一遍向导。", "info");
        return;
      }

      const cfg = loadConfig(join(FEISHU_DIR, "config.json"));
      if (!autoStartTried) {
        autoStartTried = true;
        const r = await ensureDaemonRunning({ configDir: FEISHU_DIR, autoStart: cfg.autoStartDaemon !== false });
        if (r.action === "started") {
          ctx.ui?.notify?.(`飞书服务未运行，已自动拉起（pid=${r.pid ?? "?"}）。停止用 /feishu stop。`, "info");
        } else if (r.action === "failed") {
          ctx.ui?.notify?.(`飞书服务自动拉起失败：${r.message ?? "未知原因"}（看 /feishu logs）`, "error");
        }
      }
    } catch {}
  });
}

// 防止被 tree-shake 掉的纯引用（pi 以 default export 加载扩展）
void readStatusFile;
void describeDaemon;
