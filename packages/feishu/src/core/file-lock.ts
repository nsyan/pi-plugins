/**
 * 跨进程短锁（同步，纯 fs）。
 *
 * 用途：ownership.json 是「读 → 改 → 整文件 rename」的读改写。写者有两方——
 * 终端/pi-web 里的扩展进程（index.ts 的 session_start/shutdown）与 daemon
 * （session-host 的 register/release）。没有互斥时一次性整文件覆盖会丢登记：
 * A 读到 {x}，B 读到 {x} 并写入 {x,y}，A 再写入 {x} → y 消失，那个会话就变成
 * 「没人占用」，daemon 与终端会同时写同一个会话文件。
 *
 * 实现刻意保持同步（OwnershipRegistry 是同步 API）：O_EXCL 抢锁 + 少量重试，
 * 重试用 Atomics.wait 睡而不是忙等。锁文件带时间戳，超过 staleMs 视为崩溃残留。
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface FileLockOptions {
  /** 抢不到时最多等多久（毫秒，默认 150） */
  timeoutMs?: number;
  /** 重试间隔（毫秒，默认 5） */
  retryMs?: number;
  /** 锁文件超过这个时间视为残留（毫秒，默认 5000） */
  staleMs?: number;
  now?: () => number;
}

/** 同步睡眠（Node 主线程可用；不用忙等烧 CPU） */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockIsStale(lockPath: string, staleMs: number, now: number): boolean {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    const at = Number(raw.split(" ")[0]);
    if (!Number.isFinite(at)) return true; // 内容损坏 → 当残留
    return now - at > staleMs;
  } catch {
    return false; // 读不到（刚被删）→ 交给下一次抢
  }
}

/**
 * 在锁保护下执行 fn（同步）。抢不到锁时抛错——调用方应视为「这次写入失败」，
 * 而不是悄悄写坏文件。
 */
export function withFileLock<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? 150;
  const retryMs = opts.retryMs ?? 5;
  const staleMs = opts.staleMs ?? 5000;
  const now = opts.now ?? (() => Date.now());
  mkdirSync(dirname(lockPath), { recursive: true });

  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      writeFileSync(lockPath, `${now()} ${process.pid}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      if (lockIsStale(lockPath, staleMs, now())) {
        try {
          unlinkSync(lockPath);
        } catch {}
        continue;
      }
      if (now() >= deadline) throw new Error(`获取文件锁超时：${lockPath}`);
      sleepSync(retryMs);
    }
  }

  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}
