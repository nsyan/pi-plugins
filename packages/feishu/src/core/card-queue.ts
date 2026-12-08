/**
 * 排队卡账本（#5 消息三态）：一条用户消息一张卡。
 * - 运行中的那一轮由 runtime 的 activeStreams 持有（算「第 1 条」）
 * - 之后的消息各自一张排队卡，position = 队列下标 + 2
 * 这里只做纯记账，发卡/改卡由 runtime 决定，便于单测覆盖「提升/清空/丢卡」。
 */

export interface QueuedCard {
  messageId: string;
  text: string;
}

export class CardQueue {
  #byKey = new Map<string, QueuedCard[]>();

  list(key: string): QueuedCard[] {
    return this.#byKey.get(key) ?? [];
  }

  get size(): number {
    let n = 0;
    for (const list of this.#byKey.values()) n += list.length;
    return n;
  }

  /** 入队并返回它的展示序号（运行中的算第 1 条） */
  enqueue(key: string, card: QueuedCard): number {
    const list = this.#byKey.get(key) ?? [];
    list.push(card);
    this.#byKey.set(key, list);
    return list.length + 1;
  }

  /** 取出队首（新一轮开始时调用）；没有则 undefined */
  promote(key: string): QueuedCard | undefined {
    const list = this.#byKey.get(key);
    if (!list?.length) return undefined;
    const next = list.shift();
    if (list.length === 0) this.#byKey.delete(key);
    return next;
  }

  /**
   * 按文本匹配提升：pi 把 followUp 作为一条 user 消息 append 时，用它找到对应的排队卡。
   * 匹配用「user 消息文本包含排队卡文本」（pi 可能给命令做展开，排队卡存的是用户原文）。
   * 返回被跳过的（理论上不该有）与被提升的那张。
   */
  promoteByText(key: string, userText: string): { next?: QueuedCard; skipped: QueuedCard[] } {
    const list = this.#byKey.get(key) ?? [];
    const text = userText.trim();
    if (!text) return { skipped: [] };
    const idx = list.findIndex((q) => text.includes(q.text.trim()));
    if (idx < 0) return { skipped: [] };
    const skipped = idx > 0 ? list.splice(0, idx) : [];
    const next = list.shift();
    if (list.length === 0) this.#byKey.delete(key);
    else this.#byKey.set(key, list);
    return { next, skipped };
  }

  /** 清空某会话的全部排队卡（用户点「清空排队」/ abort） */
  clear(key: string): QueuedCard[] {
    const list = this.#byKey.get(key) ?? [];
    this.#byKey.delete(key);
    return list;
  }

  /** 队列被外部裁短时用：保留前 n 张，返回被丢掉的 */
  keep(key: string, n: number): QueuedCard[] {
    const list = this.#byKey.get(key) ?? [];
    if (list.length <= n) return [];
    const dropped = list.slice(n);
    if (n === 0) this.#byKey.delete(key);
    else this.#byKey.set(key, list.slice(0, n));
    return dropped;
  }
}
