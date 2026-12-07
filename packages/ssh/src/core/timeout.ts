// core/timeout.ts —— 空闲超时。有输出就续期，静默才判定卡住。
//
// 早期实现是「总时长上限」：一个 setTimeout 从命令开始计时，到点就杀。
// 于是长任务只能靠调用方猜一个大值（模型写 300 / 900 就是这么来的），
// 而真卡住的命令又会白等满整个上限。现在反过来：收到任何输出就重新计时，
// 只有连续 N 秒一个字都没有才判定为卡住。绝大多数命令几十毫秒就返回，
// 默认值可以降到 60s，调用方也不必再猜。

/** 默认空闲上限（秒）。 */
export const DEFAULT_IDLE_SEC = 60;
/** 空闲上限的上限（秒）。 */
export const MAX_IDLE_SEC = 3600;
/** 绝对硬顶：命令一直有输出（如 tail -f）也不能无限占着通道。 */
export const HARD_CEILING_MS = 60 * 60 * 1000;

/**
 * 把调用方给的秒数收成毫秒。
 * 非法值（NaN / 0 / 负数）退回默认值，而不是当成「不超时」：
 * 静默的无限等待比一次明确失败更难排查。
 */
export function idleTimeoutMs(requested?: number, fallback?: number): number {
  const seconds = requested ?? fallback ?? DEFAULT_IDLE_SEC;
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_IDLE_SEC * 1000;
  return Math.min(MAX_IDLE_SEC, Math.max(1, Math.floor(seconds))) * 1000;
}

/**
 * 传输层的入参已经是毫秒（ExecRequest.timeoutMs），不要拿去当秒用。
 * 历史坑：传输层直接调 idleTimeoutMs(ms)，80ms 被当成 80s，单测里的
 * 超时用例跑满 5s 也没触发，看起来像「空闲超时没生效」。
 */
export function clampIdleMs(requested?: number): number {
  if (requested === undefined) return DEFAULT_IDLE_SEC * 1000;
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_IDLE_SEC * 1000;
  return Math.min(MAX_IDLE_SEC * 1000, Math.max(1, Math.floor(requested)));
}

export type ExpireReason = "idle" | "ceiling";

export interface IdleTimer {
  /** 收到输出时调用，重新计时。 */
  touch(): void;
  /** 命令正常结束时调用。之后 touch 与到期都不会再有动作。 */
  stop(): void;
}

/**
 * 空闲看门狗。
 * `onExpire` 只会被调用一次；之后定时器自行停止，调用方不必再 stop。
 * 定时器 unref：超时监控不应该成为进程退出的阻碍。
 */
export function startIdleTimer(options: {
  idleMs: number;
  ceilingMs?: number;
  onExpire: (reason: ExpireReason) => void;
}): IdleTimer {
  const idleMs = Math.max(1, Math.floor(options.idleMs));
  const ceilingMs = Math.max(idleMs, Math.floor(options.ceilingMs ?? HARD_CEILING_MS));
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const fire = (reason: ExpireReason) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    options.onExpire(reason);
  };

  const arm = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    const left = ceilingMs - (Date.now() - startedAt);
    timer = setTimeout(() => {
      // 到期那一刻再判定，避免「续期把硬顶推后」这类边界。
      fire(Date.now() - startedAt >= ceilingMs ? "ceiling" : "idle");
    }, Math.max(0, Math.min(idleMs, left)));
    timer.unref?.();
  };

  arm();

  return {
    touch: arm,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
