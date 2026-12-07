/**
 * 所有权仲裁·协作层（§7.2.3）：~/.pi/agent/feishu/ownership.json。
 * 登记项 {owner, mode, app, pid, pidStartedAt, since}；pidStartedAt 防 pid 复用。
 * 仲裁规则：
 * - 无登记 → 可接管
 * - owner=daemon 且 pid 是本进程 → 已是自己
 * - pid 死亡 / pid 复用（启动时间对不上）→ 清理登记后可接管
 * - 活着且非本 daemon → 拒绝；提示语按登记的 app 生成（pi=终端话术，其他=「被 <app> 占用」）
 * 本模块纯文件读写（node:fs + ps /proc），不 import pi 运行时。
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type OwnershipOwner = "daemon" | "tui" | "other";

export interface OwnershipEntry {
  owner: OwnershipOwner;
  mode?: string;
  app?: string;
  pid?: number;
  pidStartedAt?: string;
  since: string;
}

interface OwnershipFile {
  version: 1;
  sessions: Record<string, OwnershipEntry>;
}

/** 进程启动时刻的可比较标记（同机同格式即可）；拿不到返回 undefined */
export function pidStartedAt(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return `linux:${after[19]}`; // 第 22 个字段 starttime（去掉了 comm）
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class OwnershipRegistry {
  #file: string;
  #selfPid: number;
  #now: () => number;

  constructor(file: string, opts: { selfPid?: number; now?: () => number } = {}) {
    this.#file = file;
    this.#selfPid = opts.selfPid ?? process.pid;
    this.#now = opts.now ?? (() => Date.now());
  }

  #read(): OwnershipFile {
    try {
      const raw = JSON.parse(readFileSync(this.#file, "utf8"));
      if (raw?.version === 1 && raw.sessions) return raw as OwnershipFile;
    } catch {}
    return { version: 1, sessions: {} };
  }

  #write(file: OwnershipFile): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.#file);
    chmodSync(this.#file, 0o600);
  }

  get(sessionPath: string): OwnershipEntry | undefined {
    return this.#read().sessions[sessionPath];
  }

  all(): Record<string, OwnershipEntry> {
    return this.#read().sessions;
  }

  register(sessionPath: string, input: { owner: OwnershipOwner; mode?: string; app?: string; pid?: number }): OwnershipEntry {
    const file = this.#read();
    const entry: OwnershipEntry = {
      owner: input.owner,
      mode: input.mode,
      app: input.app,
      pid: input.pid,
      pidStartedAt: input.pid != null ? pidStartedAt(input.pid) : undefined,
      since: new Date(this.#now()).toISOString(),
    };
    file.sessions[sessionPath] = entry;
    this.#write(file);
    return entry;
  }

  /** CAS 释放：只删自己的登记（byPid 匹配才删），防止误删别人的 */
  release(sessionPath: string, byPid?: number): boolean {
    const file = this.#read();
    const e = file.sessions[sessionPath];
    if (!e) return false;
    if (byPid != null && e.pid != null && e.pid !== byPid) return false;
    delete file.sessions[sessionPath];
    this.#write(file);
    return true;
  }

  /** daemon 想写 sessionPath 的仲裁结论 */
  canTakeOver(sessionPath: string): { ok: boolean; reason?: string; entry?: OwnershipEntry } {
    const e = this.get(sessionPath);
    if (!e) return { ok: true };
    if (e.owner === "daemon" && e.pid === this.#selfPid) return { ok: true, entry: e };

    const alive = e.pid != null && pidAlive(e.pid);
    const reused = alive && e.pid != null && e.pidStartedAt != null && pidStartedAt(e.pid) !== e.pidStartedAt;
    if (!alive || reused) {
      this.release(sessionPath); // 顺手清理陈旧登记
      return { ok: true, entry: e };
    }

    if (e.owner === "tui" && (!e.app || e.app === "pi")) {
      return { ok: false, reason: "该会话正在终端运行，请先在终端 /exit 或切换会话", entry: e };
    }
    return { ok: false, reason: `该会话正被 ${e.app ?? e.owner ?? "其他运行时"}(pid ${e.pid}) 使用`, entry: e };
  }
}
