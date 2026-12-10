/**
 * 断线/恢复通知的状态机（#7）。
 *
 * ## 为什么需要它（真实事故）
 *
 * macOS 合盖后不是关机，而是 Deep Idle：系统每 15–20 分钟 DarkWake 一次（`rtc/SleepService`
 * / `rtc/Maintenance`），每次只醒 2–7 秒。daemon 在那一瞬间连上 ws，系统随即睡回去、连接又断。
 * 2026-12-09 19:22 合盖到次日 08:25 的一夜里，daemon.log 记录了 **17 轮**「reconnecting → reconnected」，
 * 而 `pmset -g log` 显示其中 10 次重连落在 DarkWake 之后 1–7 秒内——**断线根本不是网络故障，
 * 是机器在睡觉**。
 *
 * 旧实现在每轮都发一对「断开 + 恢复」卡（17 轮 = 34 张），把飞书单聊刷满。
 *
 * ## 判定依据：睡醒检测，而不是「断线多久」
 *
 * 试过的错误方向：把抖动窗口从 60s 调大。实测窗口调到 600s 仍是 34 张，
 * 因为**断线时长 ≈ DarkWake 间隔（15–20 分钟）**，任何「按断线时长」的阈值都分不开
 * 「睡眠期断线」和「真故障断线」。
 *
 * 正确依据是「这段时间机器是不是在睡」：runtime 的 sweeper 每 60s 跑一次，
 * 如果某次发现**实际间隔远大于 60s**（比如 16 分钟），说明系统睡过。
 * 醒来后的第一次 tick 标记 `wokeFromSleep`，这期间的断线**不算故障**。
 *
 * 这条判据不依赖任何平台 API，Linux/Windows 同样成立。
 */

export type LinkAction = "notify-down" | "notify-up" | "none";

export interface LinkNoticeOptions {
  /** 断线持续超过它才值得打扰用户（默认 5 分钟） */
  graceMs?: number;
  /** 唤醒后多久之内的断线一律算「睡眠期断线」（默认 2 分钟） */
  sleepWakeWindowMs?: number;
  /** tick 的正常间隔；实际间隔超过 `intervalMs * sleepFactor` 判定为睡过（默认 60s / 2 倍） */
  intervalMs?: number;
  sleepFactor?: number;
}

export class LinkNoticeState {
  #state: "up" | "down" = "up";
  #graceMs: number;
  #sleepWakeWindowMs: number;
  #intervalMs: number;
  #sleepFactor: number;

  /** 本轮断线开始的时刻（挂起中，还没通知） */
  #downAt = Number.NEGATIVE_INFINITY;
  /** 本轮断线是否「在睡眠期发生」——是则整轮静默，不因后续醒着时超时而发卡 */
  #downInSleep = false;
  /** 已经发出「断开」卡（用户被明确告知断了），恢复时要闭环 */
  #notifiedDown = false;
  /**
   * 待确认的恢复：`onUp` 时先记下，等下一次 tick 确认「机器是醒着的」再发卡。
   *
   * 为什么不能直接发：DarkWake 里 ws 会连上，系统随即又睡回去（`reconnected` 只是
   * 「这一瞬间连上了」）。若当场发「已恢复连接，直接发消息即可」，用户还合着盖，
   * 发了也收不到——那是谎报。下次 tick 如果发现睡过（间隔远超 60s），就丢弃这张卡。
   */
  #pendingUpAt = Number.NEGATIVE_INFINITY;
  /** 最近一次「机器刚睡醒」的时刻；这之后 `sleepWakeWindowMs` 内的断线都算睡眠期 */
  #wokeAt = Number.NEGATIVE_INFINITY;

  constructor(opts: LinkNoticeOptions = {}) {
    this.#graceMs = opts.graceMs ?? 5 * 60_000;
    this.#sleepWakeWindowMs = opts.sleepWakeWindowMs ?? 2 * 60_000;
    this.#intervalMs = opts.intervalMs ?? 60_000;
    this.#sleepFactor = opts.sleepFactor ?? 2;
  }

  get state(): "up" | "down" {
    return this.#state;
  }

  /** 是否已经就本轮断线通知过用户（测试与日志用） */
  get notifiedDown(): boolean {
    return this.#notifiedDown;
  }

  /**
   * 心跳：由 runtime 的 sweeper 定期调用（正常情况下每 `intervalMs` 一次）。
   *
   * 两件事：
   * 1. **睡醒检测**——实际间隔远超预期说明系统睡过，记下 `#wokeAt`。
   * 2. **超时补发**——断线持续超过 `graceMs` 才发「断开」卡。
   *
   * ⚠ 关键点：睡醒**那一刻**就把当前挂起的断线标记为「睡眠期断线」（`#downInSleep`）。
   * 不能只靠「睡醒后 N 分钟内不通知」——DarkWake 之后断线往往还要持续十几分钟
   * （机器又睡回去了），光靠时间窗口挡不住，那正是上一版仍然发 22 张卡的原因。
   *
   * @param now 当前时刻（ms）
   * @param lastTickAt 上一次 tick 的时刻（ms）；首次调用传 `now` 本身
   */
  tick(now: number, lastTickAt: number): LinkAction {
    const elapsed = now - lastTickAt;
    const slept = elapsed > this.#intervalMs * this.#sleepFactor;
    if (slept) {
      this.#wokeAt = now;
      // 睡醒时 ws 还断着 → 这条断线是睡眠造成的，整轮静默
      if (this.#state === "down") this.#downInSleep = true;
      // 睡醒说明刚才那次「恢复」只是 DarkWake 里的一瞬，丢弃待确认的恢复卡
      this.#pendingUpAt = Number.NEGATIVE_INFINITY;
    }

    // 待确认的恢复：这次 tick 没睡过，说明机器真的醒着、连接真的回来了 → 发卡
    if (this.#pendingUpAt !== Number.NEGATIVE_INFINITY) {
      if (!slept) {
        this.#pendingUpAt = Number.NEGATIVE_INFINITY;
        return "notify-up";
      }
      this.#pendingUpAt = Number.NEGATIVE_INFINITY;
    }

    if (this.#state !== "down" || this.#notifiedDown) return "none";
    // 睡眠期发生的断线：无论后来醒了多久、断得多长，都不打扰用户
    if (this.#downInSleep) return "none";
    // 刚睡醒就断的也算睡眠造成（`#downAt` 落在睡醒窗口内）
    if (this.#downAt - this.#wokeAt >= 0 && this.#downAt - this.#wokeAt < this.#sleepWakeWindowMs) return "none";
    // 断线期间长时间没有 tick（机器睡了、daemon 没跑）→ 同样归为睡眠期断线。
    // 这覆盖「daemon 刚启动就合盖」：那轮没有上一次 tick 作参照，但醒来后
    // 第一次 tick 与 #downAt 的巨大间隔本身就是睡眠证据。
    if (now - this.#downAt > this.#intervalMs * this.#sleepFactor && elapsed > this.#intervalMs * this.#sleepFactor) {
      this.#downInSleep = true;
      return "none";
    }
    if (now - this.#downAt < this.#graceMs) return "none";
    this.#notifiedDown = true;
    return "notify-down";
  }

  /** 连接断开：只挂起，不立刻发卡（要等 `graceMs` 确认不是抖动） */
  onDown(now: number): LinkAction {
    if (this.#state === "down") return "none";
    this.#state = "down";
    this.#downAt = now;
    // 刚睡醒就断：归为睡眠期断线
    this.#downInSleep = now - this.#wokeAt >= 0 && now - this.#wokeAt < this.#sleepWakeWindowMs;
    return "none";
  }

  /** 连接恢复：只有「已经通知过断开」才进入待确认，否则两张都不发 */
  onUp(now: number): LinkAction {
    if (this.#state === "up") return "none";
    this.#state = "up";
    this.#downAt = Number.NEGATIVE_INFINITY;
    this.#downInSleep = false;
    if (!this.#notifiedDown) return "none";
    this.#notifiedDown = false;
    // 不当场发卡：DarkWake 里的「连上」随时会跟着睡回去。
    // 留给下一次 tick 确认（见 tick 里的 `#pendingUpAt` 分支）。
    this.#pendingUpAt = now;
    return "none";
  }
}
