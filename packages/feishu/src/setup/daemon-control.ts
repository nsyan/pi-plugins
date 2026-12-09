/**
 * daemon 启停（不依赖 bin/pi-feishu.mjs，让向导在 pi 会话里就能起服务）。
 *
 * 启动方式：`node --import tsx src/daemon.ts`，与 bin 脚本一致。
 * tsx 是 dependencies（不是 devDependencies）——npm 装包只装 dependencies，
 * 放 devDependencies 会让别人装完直接 ERR_MODULE_NOT_FOUND（0.1.0 的老坑）。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCredentials } from "../core/credentials.js";
import { daemonState } from "../core/daemon-state.js";
import { resolveHostPackageDir } from "../pi/host-sdk.js";

export type EnsureAction = "already-running" | "started" | "no-credentials" | "disabled" | "failed";

export interface EnsureResult {
  action: EnsureAction;
  pid?: number;
  message?: string;
}

export interface EnsureOptions {
  configDir: string;
  /** false = 只判定不真的 spawn（单测用） */
  spawn?: boolean;
  /** 读取的配置对象里是否允许自动启动（缺省允许） */
  autoStart?: boolean;
  env?: NodeJS.ProcessEnv;
  packageRoot?: string;
}

/**
 * 会话启动时的「守护检查」：daemon 没跑且凭据齐全就自动拉起。
 * 这样「装一次插件」之后不用每次手动 start（之前的设计缺陷）。
 */
export async function ensureDaemonRunning(opts: EnsureOptions): Promise<EnsureResult> {
  const env = opts.env ?? process.env;
  if (opts.autoStart === false || env.FEISHU_NO_AUTOSTART === "1") return { action: "disabled" };

  const cur = daemonState(opts.configDir);
  if (cur.state === "running") return { action: "already-running", pid: cur.pid };
  if (!loadCredentials(opts.configDir)) return { action: "no-credentials" };
  if (opts.spawn === false) return { action: "started" };

  const r = await startDaemon({ configDir: opts.configDir, packageRoot: opts.packageRoot });
  return r.ok ? { action: "started", pid: r.pid, message: r.error } : { action: "failed", message: r.error };
}

export interface StartResult {
  ok: boolean;
  pid?: number;
  logPath?: string;
  error?: string;
}

export interface StartOptions {
  configDir: string;
  /** 包根（含 src/daemon.ts）；缺省从本文件位置推 */
  packageRoot?: string;
  /** 等待 daemon 写 status.json 的时间 */
  readyTimeoutMs?: number;
}

export function packageRootOf(fromUrl = import.meta.url): string {
  // src/setup/daemon-control.ts → ../../..
  return join(dirname(fileURLToPath(fromUrl)), "..", "..");
}

/**
 * 后台启动 daemon。已在跑则直接返回（幂等）。
 * 不阻塞等 WS 就绪：daemon 自己会写 status.json，向导下一步会读。
 */
export async function startDaemon(opts: StartOptions): Promise<StartResult> {
  const dir = opts.configDir;
  const root = opts.packageRoot ?? packageRootOf();
  const entry = join(root, "src", "daemon.ts");
  const logPath = join(dir, "daemon.log");

  const cur = daemonState(dir);
  if (cur.state === "running") return { ok: true, pid: cur.pid, logPath };

  if (!loadCredentials(dir)) return { ok: false, error: "缺 credentials.json，先完成第 ① 步" };
  if (!existsSync(entry)) return { ok: false, error: `daemon 入口不存在：${entry}` };

  mkdirSync(dir, { recursive: true });
  const out = openSync(logPath, "a");
  // daemon 是独立进程，宿主 SDK 只能靠 PI_PACKAGE_DIR 告诉它在哪
  // （host-provided 包不会出现在 node_modules 里，见 src/pi/host-sdk.ts）。
  const hostDir = resolveHostPackageDir();
  let child;
  try {
    child = spawn(process.execPath, ["--import", "tsx", entry], {
      detached: true,
      stdio: ["ignore", out, out],
      cwd: root,
      // FEISHU_CONFIG_DIR 让 daemon 读写调用方指定的目录（向导传的可能是临时目录/自定义路径）
      env: { ...process.env, FEISHU_LOG_FILE: logPath, FEISHU_CONFIG_DIR: dir, ...(hostDir ? { PI_PACKAGE_DIR: hostDir } : {}) },
    });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (!child.pid) return { ok: false, error: "spawn 未返回 pid" };
  // pid 文件由 daemon 自己写（它先抢 daemon.lock 再写 pid）：
  // 在这里抢先写会把「抢锁失败随即退出」的子进程 pid 留在盘上，
  // daemonState 就会显示一个假 pid，`stop` 也停不掉真正在跑的那个。
  child.unref();
  const exit = { code: null as number | null, signal: null as string | null };
  child.once("exit", (code, signal) => {
    exit.code = code ?? 0;
    exit.signal = signal ?? null;
  });

  // 给它一点时间把进程建起来（ESM + tsx 首次加载约 0.3–1s）
  const deadline = Date.now() + (opts.readyTimeoutMs ?? 1500);
  while (Date.now() < deadline) {
    if (exit.code !== null || exit.signal !== null) {
      return { ok: false, error: `daemon 启动后立即退出（code=${exit.code ?? "-"} signal=${exit.signal ?? "-"}）。常见原因：已有一个 daemon 在跑（看 daemon.lock）、凭据无效。日志：${logPath}` };
    }
    const st = daemonState(dir);
    if (st.state === "running" && st.pid === child.pid) return { ok: true, pid: child.pid, logPath };
    await new Promise((r) => setTimeout(r, 100));
  }
  // 没等到也返回成功（进程可能还在初始化）；真正的失败会在 status/logs 里体现
  return { ok: true, pid: child.pid, logPath };
}

export interface StopResult {
  ok: boolean;
  message: string;
}

/** 停 daemon：SIGTERM → 等 3s → SIGKILL，然后删 pid 文件 */
export async function stopDaemon(configDir: string): Promise<StopResult> {
  const pidPath = join(configDir, "daemon.pid");
  let pid: number | undefined;
  try {
    pid = Number(readFileSync(pidPath, "utf8").trim()) || undefined;
  } catch {}
  if (!pid) return { ok: true, message: "没有在跑的 daemon" };

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return { ok: true, message: `pid=${pid} 已不存在` };
  }
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
  try {
    unlinkSync(pidPath);
  } catch {}
  return { ok: true, message: `已停止 pid=${pid}` };
}

/** 读最后 n 行日志 */
export function tailLog(configDir: string, n = 40): string {
  const path = join(configDir, "daemon.log");
  try {
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    return lines.slice(-n).join("\n");
  } catch {
    return "(无日志)";
  }
}
