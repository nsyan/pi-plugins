/**
 * 占用卡暂存的未发送文本（#12）。
 * 会话被占用时消息没有发出去，用户刚打的字不能丢：按 chatId 暂存，点「重发这条」时取出。
 * 不放进按钮 value（长文本会把卡片撑过 30KB），也不落盘（重启后丢失是预期，提示重新发送）。
 */

export interface PendingSend {
  text: string;
  at: number;
}

export interface TakenSend {
  text: string;
  expired: boolean;
}

export class PendingSendStore {
  #byChat = new Map<string, PendingSend>();
  #ttlMs: number;
  #now: () => number;

  constructor(opts: { ttlMs: number; now?: () => number }) {
    this.#ttlMs = opts.ttlMs;
    this.#now = opts.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#byChat.size;
  }

  set(chatId: string, text: string): void {
    this.#byChat.set(chatId, { text, at: this.#now() });
  }

  peek(chatId: string): PendingSend | undefined {
    return this.#byChat.get(chatId);
  }

  /** 取出并删除；过期时返回 expired=true（调用方提示重新发送） */
  take(chatId: string): TakenSend | undefined {
    const item = this.#byChat.get(chatId);
    if (!item) return undefined;
    this.#byChat.delete(chatId);
    return { text: item.text, expired: this.#now() - item.at > this.#ttlMs };
  }

  /** 空闲清理（daemon 定时调用），返回清掉的条数 */
  sweep(): number {
    const now = this.#now();
    let n = 0;
    for (const [chatId, item] of this.#byChat) {
      if (now - item.at > this.#ttlMs) {
        this.#byChat.delete(chatId);
        n++;
      }
    }
    return n;
  }
}
