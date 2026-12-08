/**
 * 断线/恢复通知的状态机（#7）。
 * 只有「真的断了」和「真的恢复了」各发一张卡；抖动（窗口期内反复断连）只发第一次断开，
 * 恢复时再补一张，避免每 3 秒弹一次「重连中」把聊天刷满。
 */

export type LinkAction = "notify-down" | "notify-up" | "none";

export class LinkNoticeState {
  #state: "up" | "down" = "up";
  #flapWindowMs: number;
  #lastDownNoticeAt = Number.NEGATIVE_INFINITY;
  /** 已经发过「断开」卡，恢复时要闭环 */
  #notifiedDown = false;

  constructor(opts: { flapWindowMs?: number } = {}) {
    this.#flapWindowMs = opts.flapWindowMs ?? 60_000;
  }

  get state(): "up" | "down" {
    return this.#state;
  }

  onDown(now: number): LinkAction {
    if (this.#state === "down") return "none";
    this.#state = "down";
    if (now - this.#lastDownNoticeAt < this.#flapWindowMs) return "none";
    this.#lastDownNoticeAt = now;
    this.#notifiedDown = true;
    return "notify-down";
  }

  /**
   * 定时调用（runtime 每分钟一次）：抖动窗口内被节流的「断开」如果一直没恢复，
   * 窗口过后补发一张——否则用户永远不知道已经断了。
   */
  tick(now: number): LinkAction {
    if (this.#state !== "down" || this.#notifiedDown) return "none";
    if (now - this.#lastDownNoticeAt < this.#flapWindowMs) return "none";
    this.#lastDownNoticeAt = now;
    this.#notifiedDown = true;
    return "notify-down";
  }

  onUp(now: number): LinkAction {
    if (this.#state === "up") return "none";
    this.#state = "up";
    if (!this.#notifiedDown) return "none";
    this.#notifiedDown = false;
    void now;
    return "notify-up";
  }
}
