/**
 * 日志限频（#7）：同一条日志在窗口期内只写一行，重复次数在下次换行时补一行汇总。
 * 动机：飞书 WS 抖动时 SDK 会连续刷 ENOTFOUND / socket hang up，日志文件几分钟涨到几十 MB，
 * 真正有用的信息被淹没。纯数据实现，daemon 只负责把返回的行写出去。
 */

export interface LogThrottleOptions {
  /** 同一 key 的合并窗口，默认 60s */
  windowMs?: number;
  now?: () => number;
}

/** 把易变部分抹平，让「同一条错误」能命中同一个 key */
export function normalizeLogLine(line: string): string {
  return line
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "<ts>")
    // 注意不能用 \b：om_9f8e7d6c 里 _ 也是词字符，\b 匹配不到
    .replace(/(?<![0-9a-z])[0-9a-f]{8,}(?![0-9a-z])/gi, "<id>")
    .replace(/\b\d+(\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

export class LogThrottle {
  #windowMs: number;
  #now: () => number;
  #lastKey = "";
  #lastAt = 0;
  #repeats = 0;

  constructor(opts: LogThrottleOptions = {}) {
    this.#windowMs = opts.windowMs ?? 60_000;
    this.#now = opts.now ?? (() => Date.now());
  }

  /** 待写出的行（0 行 = 被合并；换行时会先补上一段的重复汇总） */
  push(line: string): string[] {
    const key = normalizeLogLine(line);
    const now = this.#now();
    if (key === this.#lastKey && now - this.#lastAt < this.#windowMs) {
      this.#repeats++;
      this.#lastAt = now;
      return [];
    }
    const out: string[] = [];
    if (this.#repeats > 0) out.push(`  ↳ 上一条重复 ${this.#repeats} 次（已合并）`);
    out.push(line);
    this.#lastKey = key;
    this.#lastAt = now;
    this.#repeats = 0;
    return out;
  }

  /** 进程退出前把还没写出的重复次数补上 */
  flush(): string[] {
    if (this.#repeats === 0) return [];
    const out = [`  ↳ 上一条重复 ${this.#repeats} 次（已合并）`];
    this.#repeats = 0;
    return out;
  }
}
