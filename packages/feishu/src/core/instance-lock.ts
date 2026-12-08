/**
 * daemon 单实例锁（纯 fs，不 import 任何 pi 模块）。
 *
 * 为什么需要：daemon 以前只靠「daemon.pid 存在且进程活着」判断是否已在运行，
 * 而**前台模式根本不写 pid 文件**（launchd/systemd 就是前台跑）。于是 `/feishu start`
 * 会再拉起一个 daemon：两个进程各自加载去重表（SDK 去重是进程内 Map），
 * 飞书重推的同一批事件会被两边各处理一次 —— 用户看到机器人回两遍。
 *
 * 语义：`daemon.lock` 里写持有者 pid；pid 活着 → 抢锁失败（返回 holderPid）；
 * pid 已死（崩溃残留）→ 覆盖。写入用 O_EXCL，避免两个进程同时判定「没锁」。
 */
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";

export interface AcquireResult {
  ok: boolean;
  /** 抢锁失败时的持有者 pid（可能是 0：文件存在但读不出 pid） */
  holderPid?: number;
}

export interface AcquireOptions {
  pid?: number;
  /** 判活（测试注入；默认 process.kill(pid, 0)） */
  alive?: (pid: number) => boolean;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程存在但属于别人
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readPid(path: string): number {
  try {
    return Number(readFileSync(path, "utf8").trim()) || 0;
  } catch {
    return 0;
  }
}

/** 抢锁：成功返回 {ok:true} 并把自己的 pid 写进 lockPath */
export function acquireInstanceLock(lockPath: string, opts: AcquireOptions = {}): AcquireResult {
  const pid = opts.pid ?? process.pid;
  const alive = opts.alive ?? pidAlive;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${pid}\n`);
      } finally {
        closeSync(fd);
      }
      return { ok: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      const holder = readPid(lockPath);
      if (holder && alive(holder)) return { ok: false, holderPid: holder };
      // 残留锁（持有者已死 / 文件为空）：清掉重试一次
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }
  return { ok: false, holderPid: readPid(lockPath) };
}

/** 释放锁：只删自己持有的（pid 对不上就不动，避免误删别人的） */
export function releaseInstanceLock(lockPath: string, pid: number = process.pid): boolean {
  if (!existsSync(lockPath)) return false;
  if (readPid(lockPath) !== pid) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}
