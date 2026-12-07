/**
 * 扩展入口（终端 pi 内）：owner 登记（仅 ctx.mode === "tui"）+ /feishu 状态面板 + 完成通知。
 * daemon 侧逻辑不在这里（AGENTS.md：index.ts 只做注册与 UI 编排，执行逻辑放 src/）。
 *
 * 登记门禁 ctx.mode === "tui"（设计 §7.2.3，防 daemon/pi-web 自锁）：
 * 用户级扩展会被每个以 agentDir=~/.pi/agent 装配的运行时加载，bindExtensions 会触发 session_start——
 * 不加门禁，daemon 自己的会话会登记成 tui、pid=daemon 然后拒绝自己。
 * app 字段按宿主识别：process.argv[1] 含 pi-web → "pi-web"（它谎报 tui），否则 "pi"。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OwnershipRegistry, type OwnershipEntry } from "./src/pi/ownership.js";

const FEISHU_DIR = join(homedir(), ".pi", "agent", "feishu");
const OWNERSHIP_FILE = join(FEISHU_DIR, "ownership.json");

function detectApp(): string {
  const a1 = process.argv[1] ?? "";
  if (/pi-web/i.test(a1)) return "pi-web";
  return "pi";
}

export default function piFeishuExtension(pi: any): void {
  // 登记：只认终端 pi；rpc/json/print 一律不写（daemon 自己登记 owner=daemon）
  pi.on("session_start", async (_event: any, ctx: any) => {
    if (ctx?.mode !== "tui") return;
    const file = ctx?.sessionManager?.getSessionFile?.() ?? (ctx as any)?.sessionFile;
    if (!file) return;
    try {
      const reg = new OwnershipRegistry(OWNERSHIP_FILE);
      reg.register(file, { owner: "tui", mode: "tui", app: detectApp(), pid: process.pid });
    } catch {}
  });
  pi.on("session_shutdown", async (_event: any, ctx: any) => {
    if (ctx?.mode !== "tui") return;
    const file = ctx?.sessionManager?.getSessionFile?.() ?? (ctx as any)?.sessionFile;
    if (!file) return;
    try {
      new OwnershipRegistry(OWNERSHIP_FILE).release(file, process.pid);
    } catch {}
  });

  pi.registerCommand("feishu", {
    description: "飞书桥接：状态 / 释放所有权",
    handler: async (_args: string, ctx: any) => {
      if (!existsSync(OWNERSHIP_FILE)) {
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
      if (mine && mine.owner !== "daemon") {
        const ok = reg.release(file, process.pid);
        lines.push(ok ? "已释放本会话所有权（飞书侧下一条消息可接管）" : "释放失败：登记的 pid 不是本进程");
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

// 防止被 tree-shake 掉的纯引用（pi 以 default export 加载扩展）
void readFileSync;
