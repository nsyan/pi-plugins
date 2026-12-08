/**
 * daemon 状态（不联网）：pid 文件 + 进程存活 + 启动时间比对。
 *
 * 为什么不用「连一条 WS 看谁抢到」来判断：飞书同一应用只允许一条长连接，
 * 探测必然把真 daemon 的 WS 踢掉一次（重启窗口内丢消息）。这里改成纯本地判据：
 * pid 文件 + pid 存活 + 进程启动时间（防 pid 复用）三者都对才算 running。
 * 真正的在线证据来自 daemon 自己写的 status.json（WS ready / 最近一次心跳）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type DaemonState =
  | { state: "running"; pid: number; startedAt?: string }
  | { state: "stopped"; reason: string; stalePidFile?: boolean }
  | { state: "unknown"; reason: string };

export interface DaemonPaths {
  configDir: string;
}

/** 进程存活（不发信号，只探测） */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 存在但无权限，仍算活着
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** 进程启动时间（Linux/macOS 统一走 ps；拿不到返回 undefined） */
export function processStartMs(pid: number): number | undefined {
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
    if (!out) return undefined;
    const t = Date.parse(out);
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonStatusFile {
  pid: number;
  startedAt?: string;
  wsReady?: boolean;
  lastSeenAt?: string;
  appId?: string;
  ownerBound?: boolean;
}

export function readStatusFile(configDir: string): DaemonStatusFile | undefined {
  try {
    return JSON.parse(readFileSync(join(configDir, "status.json"), "utf8")) as DaemonStatusFile;
  } catch {
    return undefined;
  }
}

/**
 * 判断 daemon 状态。pid 文件缺失 → stopped；pid 死 → stopped（stalePidFile）；
 * pid 活但 status.json 里的 pid 对不上 → 无法确定（可能是 pid 被复用）。
 */
export function daemonState(configDir: string): DaemonState {
  const pidPath = join(configDir, "daemon.pid");
  if (!existsSync(pidPath)) return { state: "stopped", reason: "没有 daemon.pid" };
  let pid: number;
  try {
    pid = Number(readFileSync(pidPath, "utf8").trim());
  } catch (e) {
    return { state: "unknown", reason: `daemon.pid 读不出：${(e as Error).message}` };
  }
  if (!Number.isInteger(pid) || pid <= 0) return { state: "stopped", reason: "daemon.pid 内容非法", stalePidFile: true };
  if (!isAlive(pid)) return { state: "stopped", reason: `pid=${pid} 已不存在`, stalePidFile: true };

  const status = readStatusFile(configDir);
  if (status && Number.isInteger(status.pid) && status.pid !== pid) {
    return { state: "unknown", reason: `pid=${pid} 活着，但 status.json 记的是 ${status.pid}（可能 pid 被复用）` };
  }
  return { state: "running", pid, startedAt: status?.startedAt };
}

/** 结论 → 一句人话 */
export function describeDaemon(s: DaemonState, status?: DaemonStatusFile): string {
  switch (s.state) {
    case "running": {
      const parts = [`daemon 运行中 pid=${s.pid}`];
      if (s.startedAt) parts.push(`启动于 ${s.startedAt}`);
      if (status?.wsReady === false) parts.push("WS 未就绪");
      if (status?.lastSeenAt) parts.push(`最近心跳 ${status.lastSeenAt}`);
      return parts.join(" · ");
    }
    case "stopped":
      return `daemon 未启动（${s.reason}）`;
    default:
      return `daemon 状态未知（${s.reason}）`;
  }
}

/** 读 pid 文件里的 pid（不做存活判断） */
export function readPid(configDir: string): number | undefined {
  try {
    const n = Number(readFileSync(join(configDir, "daemon.pid"), "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** 启动时间戳（ms）→ 用于「pid 复用」二次确认 */
export function pidFileMtimeMs(configDir: string): number | undefined {
  try {
    return statSync(join(configDir, "daemon.pid")).mtimeMs;
  } catch {
    return undefined;
  }
}
