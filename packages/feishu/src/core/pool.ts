/**
 * 通用 LRU 会话池（§7.2.12）：key → value，maxLiveSessions 上限，超出驱逐最旧。
 * 空闲 dispose 的定时扫描由 runtime 层做，池只提供 touch/oldest 时间戳。
 * 泛型 + 注入时钟，测试用假会话对象。
 */
export interface PoolStats {
  size: number;
  max: number;
  evictions: number;
}

export interface PoolOptions<T> {
  max: number;
  /** 驱逐时调用（调用方在这里做 abort+dispose；池不管实现） */
  dispose: (key: string, value: T, reason: "evict" | "remove") => Promise<void> | void;
  now?: () => number;
}

export class LRUPool<T> {
  #items = new Map<string, { value: T; lastUsedAt: number }>();
  #max: number;
  #dispose: PoolOptions<T>["dispose"];
  #now: () => number;
  #evictions = 0;

  constructor(opts: PoolOptions<T>) {
    this.#max = Math.max(1, opts.max);
    this.#dispose = opts.dispose;
    this.#now = opts.now ?? (() => Date.now());
  }

  get stats(): PoolStats {
    return { size: this.#items.size, max: this.#max, evictions: this.#evictions };
  }

  get(key: string): T | undefined {
    const item = this.#items.get(key);
    if (!item) return undefined;
    item.lastUsedAt = this.#now(); // touch
    // 重插到 Map 尾部保持插入序 = LRU 序
    this.#items.delete(key);
    this.#items.set(key, item);
    return item.value;
  }

  has(key: string): boolean {
    return this.#items.has(key);
  }

  keys(): string[] {
    return [...this.#items.keys()];
  }

  /**
   * 放入（已存在则替换值并 touch）；超出 max 时按 lastUsedAt 最旧驱逐。
   * 返回被驱逐的项（dispose 已调用）。
   */
  async set(key: string, value: T): Promise<{ evicted?: { key: string; value: T } }> {
    const old = this.#items.get(key);
    if (old) {
      old.value = value;
      old.lastUsedAt = this.#now();
      return {};
    }
    this.#items.set(key, { value, lastUsedAt: this.#now() });
    let evicted: { key: string; value: T } | undefined;
    while (this.#items.size > this.#max) {
      const oldestKey = this.#oldestKey();
      if (!oldestKey) break;
      const item = this.#items.get(oldestKey)!;
      this.#items.delete(oldestKey);
      this.#evictions++;
      evicted = { key: oldestKey, value: item.value };
      await this.#dispose(oldestKey, item.value, "evict");
    }
    return { evicted };
  }

  /** 删除（调用方先做会话级 abort/cleanup；dispose 以 remove 原因回调） */
  async delete(key: string): Promise<boolean> {
    const item = this.#items.get(key);
    if (!item) return false;
    this.#items.delete(key);
    await this.#dispose(key, item.value, "remove");
    return true;
  }

  /** 最久未使用的 key（空闲扫描用） */
  oldest(): { key: string; lastUsedAt: number } | undefined {
    const k = this.#oldestKey();
    if (!k) return undefined;
    return { key: k, lastUsedAt: this.#items.get(k)!.lastUsedAt };
  }

  #oldestKey(): string | undefined {
    let oldest: string | undefined;
    let oldestAt = Infinity;
    for (const [k, v] of this.#items) {
      if (v.lastUsedAt < oldestAt) {
        oldestAt = v.lastUsedAt;
        oldest = k;
      }
    }
    return oldest;
  }
}
