/**
 * 把 daemon 注册成系统服务（macOS launchd / Linux systemd --user）。
 *
 * 为什么需要：扩展只在 pi 进程内自动加载；daemon 是独立常驻进程。
 * 「会话启动时自动拉起」只在 pi 开着时有效，机器重启/崩溃后没人拉 ——
 * 注册成服务才能做到 RunAtLoad + 崩溃自动重启。
 *
 * 这是一次性、需用户显式执行的动作（会写系统目录）：
 *   pi-feishu service install     # 注册并立即启动
 *   pi-feishu service status
 *   pi-feishu service uninstall
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { packageRootOf } from "./daemon-control.js";

export const LABEL = "com.nsyan.pi-feishu";

export interface ServiceOptions {
  configDir: string;
  /** 包根（含 src/daemon.ts）；缺省从本文件推 */
  packageRoot?: string;
  platform?: NodeJS.Platform;
  home?: string;
  /** 只打印将要写的内容 */
  dryRun?: boolean;
}

export interface ServicePaths {
  unitPath: string;
  logPath: string;
}

export function servicePaths(opts: ServiceOptions): ServicePaths & { kind: "launchd" | "systemd" } {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  return platform === "darwin"
    ? { kind: "launchd", unitPath: join(home, "Library", "LaunchAgents", `${LABEL}.plist`), logPath: join(opts.configDir, "daemon.log") }
    : { kind: "systemd", unitPath: join(home, ".config", "systemd", "user", "pi-feishu.service"), logPath: join(opts.configDir, "daemon.log") };
}

/** launchd plist（RunAtLoad + KeepAlive：开机自启、崩了自动重启） */
export function launchdPlist(opts: ServiceOptions & { nodePath?: string }): string {
  const root = opts.packageRoot ?? packageRootOf();
  const node = opts.nodePath ?? process.execPath;
  const { configDir } = opts;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>--import</string><string>tsx</string>
    <string>${join(root, "src", "daemon.ts")}</string>
  </array>
  <key>WorkingDirectory</key><string>${root}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FEISHU_CONFIG_DIR</key><string>${configDir}</string>
    <key>FEISHU_LOG_FILE</key><string>${join(configDir, "daemon.log")}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${join(configDir, "daemon.log")}</string>
  <key>StandardErrorPath</key><string>${join(configDir, "daemon.log")}</string>
</dict>
</plist>
`;
}

/** systemd user unit */
export function systemdUnit(opts: ServiceOptions & { nodePath?: string }): string {
  const root = opts.packageRoot ?? packageRootOf();
  const node = opts.nodePath ?? process.execPath;
  const { configDir } = opts;
  return `[Unit]
Description=pi-feishu daemon (Feishu bridge for pi)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${root}
ExecStart=${node} --import tsx ${join(root, "src", "daemon.ts")}
Environment=FEISHU_CONFIG_DIR=${configDir}
Environment=FEISHU_LOG_FILE=${join(configDir, "daemon.log")}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

export function installService(opts: ServiceOptions): { ok: boolean; kind: string; unitPath: string; message: string } {
  const p = servicePaths(opts);
  const content = p.kind === "launchd" ? launchdPlist(opts) : systemdUnit(opts);
  if (opts.dryRun) return { ok: true, kind: p.kind, unitPath: p.unitPath, message: content };
  mkdirSync(join(p.unitPath, ".."), { recursive: true });
  mkdirSync(opts.configDir, { recursive: true });
  writeFileSync(p.unitPath, content);
  if (p.kind === "launchd") {
    chmodSync(p.unitPath, 0o644);
    // 先卸载旧的（不存在会失败，忽略）
    try { execFileSync("launchctl", ["unload", "-w", p.unitPath], { stdio: "ignore" }); } catch {}
    execFileSync("launchctl", ["load", "-w", p.unitPath], { stdio: "inherit" });
    return { ok: true, kind: p.kind, unitPath: p.unitPath, message: `已注册并启动（launchctl load -w ${p.unitPath}）` };
  }
  execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
  execFileSync("systemctl", ["--user", "enable", "--now", "pi-feishu.service"], { stdio: "inherit" });
  return { ok: true, kind: p.kind, unitPath: p.unitPath, message: "已注册并启动（systemctl --user enable --now pi-feishu）" };
}

export function uninstallService(opts: ServiceOptions): { ok: boolean; message: string } {
  const p = servicePaths(opts);
  if (!existsSync(p.unitPath)) return { ok: false, message: `没有找到服务文件：${p.unitPath}` };
  if (opts.dryRun) return { ok: true, message: `[dry-run] 将删除 ${p.unitPath}` };
  try {
    if (p.kind === "launchd") execFileSync("launchctl", ["unload", "-w", p.unitPath], { stdio: "ignore" });
    else {
      execFileSync("systemctl", ["--user", "disable", "--now", "pi-feishu.service"], { stdio: "ignore" });
      execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    }
  } catch {}
  try { unlinkSync(p.unitPath); } catch {}
  return { ok: true, message: `已卸载并删除 ${p.unitPath}` };
}

export function serviceStatus(opts: ServiceOptions): { kind: string; installed: boolean; active?: boolean; unitPath: string; detail: string } {
  const p = servicePaths(opts);
  const installed = existsSync(p.unitPath);
  if (!installed) return { kind: p.kind, installed, unitPath: p.unitPath, detail: "未注册（pi-feishu service install）" };
  let detail = "";
  let active: boolean | undefined;
  try {
    const out = p.kind === "launchd"
      ? execFileSync("launchctl", ["list"], { encoding: "utf8" })
      : execFileSync("systemctl", ["--user", "is-active", "pi-feishu.service"], { encoding: "utf8" });
    active = p.kind === "launchd" ? out.includes(LABEL) : out.trim() === "active";
    detail = p.kind === "launchd" ? (active ? "已加载（launchctl list 命中）" : "已注册但未加载") : `systemd: ${out.trim()}`;
  } catch (e) {
    active = false;
    detail = `无法查询：${(e as Error).message.split("\n")[0]}`;
  }
  return { kind: p.kind, installed, active, unitPath: p.unitPath, detail };
}

/** 读 plist/unit 里的内容（测试/排查用） */
export function readUnit(opts: ServiceOptions): string | undefined {
  const p = servicePaths(opts);
  try {
    return readFileSync(p.unitPath, "utf8");
  } catch {
    return undefined;
  }
}
