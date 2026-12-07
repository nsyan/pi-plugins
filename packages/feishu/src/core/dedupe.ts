/**
 * event_id / message_id 去重：append-only JSONL 落盘（dedupe.log）。
 * TTL 必须覆盖飞书最长重推窗口（15s/5min/1h/6h → 常量 DEDUPE_TTL_MS=6h）：
 * 纯内存 map 在 daemon 重启后会放过重推造成重复 prompt——这是正确性问题（P0 #9）。
 * 追加即冲刷（appendFileSync，单行，量小）；重启加载按 at 过滤 TTL 外条目。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEDUPE_TTL_MS } from "./constants.js";

interface Entry {
  id: string;
  at: number;
}

export class DedupeStore {
  #seen = new Map<string, number>();
  #file?: string;
  #ttl: number;
  #now: () => number;

  constructor(file?: string, ttl: number = DEDUPE_TTL_MS, now: () => number = () => Date.now()) {
    this.#file = file;
    this.#ttl = ttl;
    this.#now = now;
    this.#load();
  }

  #load(): void {
    if (!this.#file || !existsSync(this.#file)) return;
    let raw: string;
    try {
      raw = readFileSync(this.#file, "utf8");
    } catch {
      return; // 读不到当空
    }
    const now = this.#now();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Entry;
        if (typeof e.id === "string" && typeof e.at === "number" && now - e.at < this.#ttl) {
          this.#seen.set(e.id, e.at);
        }
      } catch {
        // 损坏行跳过（断电半行）
      }
    }
  }

  has(id: string): boolean {
    return this.#seen.has(id);
  }

  /** 标记并立即落盘；重复 mark 幂等（不重复写行） */
  mark(id: string): void {
    if (this.#seen.has(id)) return;
    this.#seen.set(id, this.#now());
    if (!this.#file) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    const e: Entry = { id, at: this.#seen.get(id)! };
    appendFileSync(this.#file, `${JSON.stringify(e)}\n`);
  }

  /** 内存条目数（TTL 过滤后） */
  get size(): number {
    return this.#seen.size;
  }
}
