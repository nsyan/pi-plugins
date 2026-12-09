/**
 * 飞书会话 ↔ Pi 会话绑定（bindings.json，原子写 0600）：{chatId: {sessionPath, cwd, name?}}。
 * 一个飞书会话 = 一个 Pi 会话（P0 #2）；daemon 重启后由此恢复（P0 #9）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Binding {
  sessionPath: string;
  cwd: string;
  name?: string;
  /** 最近一次 /sessions 列表缓存（供 /switch 名称|#序号 解析） */
  lastList?: string[];
  /** 已有过至少一轮对话（文件必已落盘）；用于启动校验区分「未落盘」与「被删」 */
  hadConversation?: boolean;
  updatedAt: string;
}

interface BindingsFile {
  version: 1;
  chats: Record<string, Binding>;
}

export class BindingStore {
  #file: string;
  #data: BindingsFile;
  #now: () => number;

  constructor(file: string, now: () => number = () => Date.now()) {
    this.#file = file;
    this.#now = now;
    this.#data = { version: 1, chats: {} };
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8"));
        if (raw?.version === 1 && raw.chats) this.#data = raw;
      } catch {
        // 损坏 → 空启动；runtime 层告警
      }
    }
  }

  get(chatId: string): Binding | undefined {
    return this.#data.chats[chatId];
  }

  all(): Record<string, Binding> {
    return { ...this.#data.chats };
  }

  set(chatId: string, binding: Omit<Binding, "updatedAt">): Binding {
    const b: Binding = { ...binding, updatedAt: new Date(this.#now()).toISOString() };
    this.#data.chats[chatId] = b;
    this.#flush();
    return b;
  }

  update(chatId: string, patch: Partial<Omit<Binding, "updatedAt">>): Binding | undefined {
    const cur = this.#data.chats[chatId];
    if (!cur) return undefined;
    const b: Binding = { ...cur, ...patch, updatedAt: new Date(this.#now()).toISOString() };
    this.#data.chats[chatId] = b;
    this.#flush();
    return b;
  }

  delete(chatId: string): boolean {
    if (!this.#data.chats[chatId]) return false;
    delete this.#data.chats[chatId];
    this.#flush();
    return true;
  }

  /**
   * 启动校验：sessionPath 指向的文件已不存在 → 失效（返回其 chatId，runtime 发恢复卡片）。
   * 注意 SDK 延迟落盘：从未对话的新会话文件可能尚未存在——用 hadConversation 标记区分「未落盘」与「被删」。
   */
  validate(): { stale: string[]; total: number } {
    const stale: string[] = [];
    const chats = Object.entries(this.#data.chats);
    for (const [chatId, b] of chats) {
      if (b.hadConversation && !existsSync(b.sessionPath)) stale.push(chatId);
    }
    return { stale, total: chats.length };
  }

  #flush(): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.#data, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.#file);
    chmodSync(this.#file, 0o600);
  }
}
