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
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock } from "../core/file-lock.js";

/**
 * web 壳（pi-web）的占用登记没有可靠的退出钩子：标签页/会话直接关掉，登记就永远留着
 * （实测 ownership.json 里堆着几天前的登记，服务进程还活着，「明明没在用」却被拦）。
 * 用「会话文件多久没被写过」判定真闲：pi 边对话边落盘，活跃会话 mtime 必然新鲜；
 * 超过 WEB_STALE_MS 没写 = 那边早就不在用了 → 清登记放行
 * （那边真回来再写，会话文件同一份，走同一套指纹 resync，不丢上下文）。
 */
export const WEB_STALE_MS = 30 * 60_000;

export type OwnershipOwner = "daemon" | "tui" | "other";

/**
 * 宿主是不是**真**终端 pi（而不是谎报 mode="tui" 的 pi-web）。
 *
 * pi-web 从 0.10 起把 bindExtensions 的 mode 从 "rpc" 改成 "tui"（0.21.0 实测），
 * 但它的扩展 UI 上下文里 getAllThemes() 恒返回 []；真 TUI 走
 * getAvailableThemesWithPaths()，至少含内置 system 主题，永远非空。
 * 缺这个方法的旧宿主按 mode 兜底，保持原有行为。
 *
 * 纯函数，不 import 任何 pi 运行时模块（本文件零依赖边界）。
 */
export function isRealTuiHost(ctx: any): boolean {
  if (ctx?.mode !== "tui") return false;
  if (typeof ctx?.ui?.custom !== "function") return false;
  if (typeof ctx?.ui?.getAllThemes !== "function") return true;
  try {
    const themes = ctx.ui.getAllThemes();
    if (!Array.isArray(themes)) return true;
    return themes.length > 0;
  } catch {
    return true;
  }
}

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

/** 会话文件多久没被写过（ms）；文件不存在 = 早就没人用 */
function fileQuietMs(sessionPath: string, now: number): number {
  try {
    return now - statSync(sessionPath).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * 本次登记该写成什么。
 *
 * 真终端：owner=tui、app=pi（（或探测到的 pi-web）），提示语是「该会话正在终端运行」。
 * 谎报 mode="tui" 的 web 壳：owner=other、mode=web、app=pi-web，提示语是
 * 「该会话正被 pi-web(pid …) 使用」——而不是叫用户去终端 /exit（他根本不在终端）。
 */
export function ownershipForHost(
  ctx: any,
  appOf: () => string = () => "pi",
): { owner: OwnershipOwner; mode: string; app: string } {
  if (isRealTuiHost(ctx)) return { owner: "tui", mode: "tui", app: appOf() };
  return { owner: "other", mode: "web", app: "pi-web" };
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

  /**
   * 读改写整套操作必须在同一把跨进程锁里：写者除 daemon 还有终端/pi-web 里的扩展进程，
   * 各自「读 → 改 → 整文件 rename」会互相覆盖掉对方的登记（丢登记 = 该会话被两边同时写）。
   */
  #mutate<T>(fn: (file: OwnershipFile) => T): T {
    return withFileLock(`${this.#file}.lock`, () => {
      const file = this.#read();
      const result = fn(file);
      this.#write(file);
      return result;
    });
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
    return this.#mutate((file) => {
      const entry: OwnershipEntry = {
        owner: input.owner,
        mode: input.mode,
        app: input.app,
        pid: input.pid,
        pidStartedAt: input.pid != null ? pidStartedAt(input.pid) : undefined,
        since: new Date(this.#now()).toISOString(),
      };
      file.sessions[sessionPath] = entry;
      return entry;
    });
  }

  /** CAS 释放：只删自己的登记（byPid 匹配才删），防止误删别人的 */
  release(sessionPath: string, byPid?: number): boolean {
    return this.#mutate((file) => {
      const e = file.sessions[sessionPath];
      if (!e) return false;
      if (byPid != null && e.pid != null && e.pid !== byPid) return false;
      delete file.sessions[sessionPath];
      return true;
    });
  }

  /**
   * daemon 想写 sessionPath 的仲裁结论。
   *
   * `force` 的语义：用户**明确要求接管**（在飞书里点了「接管」按钮 / 发了一条消息）。
   * 默认（false）只用于「被动检查」——比如打开列表、刷新状态。
   *
   * 为什么要有 force：核心场景是「电脑上跑着，人离开，手机上接着聊」。
   * 这时候 pi-web 的进程必然还活着（浏览器标签没关），如果不分「被动查看」与
   * 「用户主动接管」，手机就永远进不去。风险由调用方承担：接管后 pi-web 那边
   * 的上下文会失步，但会话文件是同一份，下次它在写之前也会走同一套 resync。
   */
  canTakeOver(sessionPath: string, opts: { force?: boolean } = {}): { ok: boolean; reason?: string; entry?: OwnershipEntry } {
    const e = this.get(sessionPath);
    if (!e) return { ok: true };
    if (e.owner === "daemon" && e.pid === this.#selfPid) return { ok: true, entry: e };

    const alive = e.pid != null && pidAlive(e.pid);
    const reused = alive && e.pid != null && e.pidStartedAt != null && pidStartedAt(e.pid) !== e.pidStartedAt;
    if (!alive || reused) {
      this.release(sessionPath); // 顺手清理陈旧登记
      return { ok: true, entry: e };
    }

    // web 登记只代表「服务进程活着」，不代表会话还开着。文件久未写入 → 陈旧登记，清理后放行。
    // 终端（tui）登记不适用这个判定：终端进程活着就是人在用。
    if (e.mode === "web" && fileQuietMs(sessionPath, this.#now()) >= WEB_STALE_MS) {
      this.release(sessionPath);
      return { ok: true, entry: e };
    }

    // 用户明确要求接管 → 放行（占用登记由调用方随后覆盖成本进程）。
    if (opts.force) return { ok: true, entry: e };

    if (e.owner === "tui" && (!e.app || e.app === "pi")) {
      return { ok: false, reason: "该会话正在终端运行，请先在终端 /exit 或切换会话", entry: e };
    }
    // 提示语必须指向**用户真正能去的地方**：他在 pi-web 里，叫他去终端 /exit 是没用的。
    return { ok: false, reason: `该会话正被 ${e.app ?? e.owner ?? "其他运行时"}(pid ${e.pid}) 使用`, entry: e };
  }

  /**
   * 给用户看的「怎么释放占用」指引。
   * 以前卡片上一律写「终端 /exit 后释放占用」，而实际占用者是 pi-web 时这句话完全没用（用户不在终端）。
   */
  static releaseHint(entry?: OwnershipEntry): string {
    if (!entry) return "";
    const app = entry.app ?? entry.owner ?? "其他运行时";
    if (app === "pi-web") return "去 pi-web 把那个会话关掉（或在那边 /exit），占用就会释放；下一条消息会自动接管。";
    if (entry.owner === "tui" || app === "pi") return "在终端那个 pi 会话里 /exit 或切走，占用就会释放；下一条消息会自动接管。";
    if (app === "pi-feishu") return "是另一个飞书 daemon 实例占着它（可能正在跑），等它这轮跑完或重启 daemon。";
    return `等 ${app}(pid ${entry.pid ?? "?"}) 释放；下一条消息会自动接管。`;
  }
}
