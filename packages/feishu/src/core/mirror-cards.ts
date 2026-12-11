/**
 * 直播卡登记（落盘）：哪个单聊的「实时镜像卡」是哪条 messageId。
 *
 * 为什么必须落盘：镜像只能 patch「登记过的 messageId」，而它原来只存在内存里
 * （SessionMirror 的 #chats）。daemon 一重启登记就没了 —— 用户在飞书里正看着的那张
 * 回放卡从此不再刷新，下一次外部写入只能**另发一张新卡**（实测就是这样：聊天里留下
 * 一张停在「第 25 / 25 页」的旧卡，下面又冒出一张「第 30 / 30 页」的新卡）。
 *
 * 只记 (chatId → {path, cardMessageId})：path 用来防「换绑到别的会话后还去 patch 旧卡」。
 * 读失败一律当空（配置坏了不能拖住 daemon 启动）；写失败只吞掉（下一次 tick 会再写）。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface MirrorCardEntry {
  /** 这张卡展示的会话文件（换绑后不匹配就不再 patch 它） */
  path: string;
  cardMessageId: string;
  updatedAt: string;
}

/** 一份文件里最多记多少个单聊（单聊总数是人级别的量级，50 足够；超出丢最旧的） */
const MAX_CHATS = 50;

export class MirrorCardStore {
  #file: string;
  #now: () => Date;
  #map = new Map<string, MirrorCardEntry>();

  constructor(file: string, opts: { now?: () => Date } = {}) {
    this.#file = file;
    this.#now = opts.now ?? (() => new Date());
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { chats?: Record<string, MirrorCardEntry> };
      for (const [chatId, e] of Object.entries(raw.chats ?? {})) {
        if (e && typeof e.path === "string" && typeof e.cardMessageId === "string") this.#map.set(chatId, e);
      }
    } catch {
      // 文件不存在 / JSON 坏了：从空开始（下次 mark 会覆盖写入一份干净的）
    }
  }

  /** 取该单聊的直播卡 id；登记的会话与当前绑定不一致就不给（避免 patch 到换绑前的旧卡） */
  get(chatId: string, path: string): string | undefined {
    const e = this.#map.get(chatId);
    return e && e.path === path ? e.cardMessageId : undefined;
  }

  set(chatId: string, path: string, cardMessageId: string): void {
    this.#map.set(chatId, { path, cardMessageId, updatedAt: this.#now().toISOString() });
    if (this.#map.size > MAX_CHATS) {
      const sorted = [...this.#map.entries()].sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
      for (const [id] of sorted.slice(0, this.#map.size - MAX_CHATS)) this.#map.delete(id);
    }
    this.#save();
  }

  /** 绑定已解除的单聊：连登记一起删 */
  prune(keep: Set<string>): void {
    let changed = false;
    for (const chatId of this.#map.keys()) {
      if (!keep.has(chatId)) {
        this.#map.delete(chatId);
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  #save(): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(this.#file, `${JSON.stringify({ version: 1, chats: Object.fromEntries(this.#map) }, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // 写不进去不影响功能：下一次 tick / 下一次打开会话还会再登记
    }
  }
}
