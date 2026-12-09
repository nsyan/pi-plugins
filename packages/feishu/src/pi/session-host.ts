/**
 * 会话宿主（§7.2.12）：飞书会话 key → live AgentSession 的池化封装。
 * 把 ownership 仲裁、指纹 resync（P0-C）、LRU 池、空闲 dispose 串成一条链：
 * prompt() 前置检查：指纹 changed → resync（重 open，不自动重发）；占用 → busy（不排队）。
 * 事件经 subscribe 转发给 runtime（CardKit 流式消费）；agent_settled 时推进指纹基线。
 */
import { existsSync } from "node:fs";
import { FINGERPRINT_QUIET_MS } from "../core/constants.js";
import type { AgentSession, AgentSessionEvent, AgentSessionServices } from "@earendil-works/pi-coding-agent";
import { LRUPool } from "../core/pool.js";
import { createDaemonSession, type CreateDaemonSessionOptions } from "./sdk.js";
import { SessionFingerprints } from "./fingerprint.js";
import { OwnershipRegistry } from "./ownership.js";

export interface SessionHostOptions {
  agentDir?: string;
  /** 会话文件目录；测试传临时目录（默认 SDK 的 ~/.pi/agent/sessions） */
  sessionDir?: string;
  maxLiveSessions: number;
  idleDisposeMs: number;
  ownership: OwnershipRegistry;
  fingerprints: SessionFingerprints;
  daemonPid: number;
  /** 登记进 ownership.json 的 app 名（如 "pi-feishu"） */
  daemonApp: string;
  /** 已建好的 P0-A 宿主（ui-context） */
  uiContext: CreateDaemonSessionOptions["uiContext"];
  /** 中止所有活会话的 model runtime 后台刷新（daemon 退出/测试清理） */
  modelRuntimeSignal?: AbortSignal;
  resolveProjectTrust?: (cwd: string) => Promise<boolean>;
  /** runtime 挂钩：转发 SDK 事件（message_update/agent_settled/…） */
  onEvent?: (info: { key: string; event: AgentSessionEvent }) => void;
  onEvicted?: (key: string) => void;
  /** 内部错误出口（扩展抛错、steer 被拒等）；不接就只能靠未处理异常砸死进程 */
  onError?: (msg: string) => void;
  /** 指纹 changed 后等待文件安静的阈值（默认 FINGERPRINT_QUIET_MS） */
  quietMs?: number;
  now?: () => number;
}

export interface HostedSession {
  key: string;
  session: AgentSession;
  services: AgentSessionServices;
  sessionPath: string;
  cwd: string;
}

export type PromptOutcome =
  | { status: "started" }
  | { status: "queued" }
  | { status: "busy"; reason: string }
  /** 另一个运行时正在写会话文件（mtime 太新）：此时重 open 会读到半截 JSONL，等安静再重试 */
  | { status: "wait"; reason: string }
  | { status: "resynced"; reason: string };

export class SessionHost {
  #opts: SessionHostOptions;
  #pool: LRUPool<HostedSession>;

  constructor(opts: SessionHostOptions) {
    this.#opts = opts;
    this.#pool = new LRUPool<HostedSession>({
      max: opts.maxLiveSessions,
      now: opts.now,
      dispose: async (key, hosted, reason) => {
        try {
          await hosted.session.abort();
        } catch {}
        hosted.session.dispose();
        this.#opts.fingerprints.forget(hosted.sessionPath);
        // 只有还登记着自己时才释放（resync 重 open 期间可能已重登记）
        this.#opts.ownership.release(hosted.sessionPath, opts.daemonPid);
        if (reason === "evict") this.#opts.onEvicted?.(key);
      },
    });
  }

  get stats() {
    return this.#pool.stats;
  }

  get(key: string): HostedSession | undefined {
    return this.#pool.get(key);
  }

  keys(): string[] {
    return this.#pool.keys();
  }

  /** 读某个会话文件当前的所有权登记（给「被占用」提示用，不含写入能力） */
  ownershipOf(sessionPath: string) {
    return this.#opts.ownership.get(sessionPath);
  }

  /** 打开/接管会话并绑定到 key（已绑定则 touch 返回既有项） */
  async bind(key: string, input: { cwd: string; sessionPath?: string; force?: boolean }): Promise<HostedSession> {
    const existing = this.#pool.get(key);
    if (existing) return existing;
    const { session, services, sessionManager } = await createDaemonSession({
      cwd: input.cwd,
      agentDir: this.#opts.agentDir,
      sessionDir: this.#opts.sessionDir,
      sessionPath: input.sessionPath,
      uiContext: this.#opts.uiContext,
      modelRuntimeSignal: this.#opts.modelRuntimeSignal,
      resolveProjectTrust: this.#opts.resolveProjectTrust,
      ...(this.#opts.onError ? { onExtensionError: this.#opts.onError } : {}),
    });
    // SDK 延迟落盘：没有对话前 SessionManager.create() 不写文件（_persist 在 !_hasConversation 时返回）。
    // 因此 sessionPath 可能尚不存在；resync 时要按「文件是否存在」决定 open 还是 create。
    const sessionPath = sessionManager.getSessionFile() ?? input.sessionPath ?? "";
    if (input.sessionPath) {
      const verdict = this.#opts.ownership.canTakeOver(sessionPath, { force: input.force });
      if (!verdict.ok) {
        session.dispose();
        throw new Error(verdict.reason ?? "会话被占用");
      }
    }
    this.#opts.ownership.register(sessionPath, { owner: "daemon", mode: "rpc", app: this.#opts.daemonApp, pid: this.#opts.daemonPid });
    this.#opts.fingerprints.capture(sessionPath);
    const hosted: HostedSession = { key, session, services, sessionPath, cwd: input.cwd };
    session.subscribe((event: AgentSessionEvent) => {
      if (event.type === "agent_settled") {
        // 本轮落盘完成：推进指纹基线（防自己的写入触发 resync）
        this.#opts.fingerprints.update(sessionPath);
      }
      this.#opts.onEvent?.({ key, event });
    });
    const { evicted } = await this.#pool.set(key, hosted);
    void evicted;
    return hosted;
  }

  /** resync：dispose 后按文件现状重新 open + capture（P0-C 定案：不自动重发） */
  async resync(key: string): Promise<HostedSession | undefined> {
    const current = this.#pool.get(key);
    if (!current) return undefined;
    const { cwd, sessionPath } = current;
    await this.#pool.delete(key);
    // 文件不存在（延迟落盘、从未对话）→ 当新会话重建；存在 → 按文件 open
    const exists = existsSync(sessionPath);
    return this.bind(key, exists ? { cwd, sessionPath } : { cwd });
  }

  /**
   * prompt 前置检查（不触发运行）：指纹 changed → 需 resync；占用 → busy；未绑定 → unbound。
   * runtime 在「发流式卡 → 注册状态 → prompt()」的顺序里需要先跑这个——
   * 因为 session.prompt() 会 await 整轮（_startRun → await agent.prompt），事件都在 await 期间派发。
   */
  precheck(key: string, opts: { force?: boolean } = {}): { status: "ok" } | PromptOutcome {
    const hosted = this.#pool.get(key);
    if (!hosted) return { status: "busy", reason: "会话未绑定（先 /new 或 /sessions）" };
    const fpCheck = this.#opts.fingerprints.check(hosted.sessionPath);
    if (fpCheck === "changed") {
      // 外部写入方（终端 pi / pi-web）是连续 append：文件刚被动过就重 open 可能读到半截行。
      // 设计里 FINGERPRINT_QUIET_MS 就是干这个的，之前是死常量。
      const fp = this.#opts.fingerprints.current(hosted.sessionPath);
      const quietMs = this.#opts.quietMs ?? FINGERPRINT_QUIET_MS;
      // 用真实时钟比 mtime（注入的 now 是给 LRU/空闲判定用的逻辑时钟，与文件时间不同源）。
      // 允许 1 分钟内的「未来」mtime（APFS 纳秒精度 + 取整会算出 -0.7ms），
      // 但严重超前的时间戳按时钟偏移处理，否则会永久卡在 wait。
      const ageMs = fp ? Date.now() - fp.mtimeMs : Number.POSITIVE_INFINITY;
      if (quietMs > 0 && ageMs > -60_000 && ageMs < quietMs) {
        return { status: "wait", reason: `检测到另一个运行时正在写这个会话（${Math.round(quietMs / 1000)} 秒内有过写入），等它写完再发一次` };
      }
      return { status: "resynced", reason: "检测到其他运行时写入，已按文件同步最新内容，请重新发送" };
    }
    if (fpCheck === "unknown") this.#opts.fingerprints.capture(hosted.sessionPath);
    const verdict = this.#opts.ownership.canTakeOver(hosted.sessionPath, { force: opts.force });
    if (!verdict.ok) return { status: "busy", reason: verdict.reason ?? "会话被占用" };
    return { status: "ok" };
  }

  /**
   * 发消息：precheck → isStreaming ? followUp（立即返回）: 启动整轮（await 到结束）。
   */
  async prompt(key: string, text: string, images?: unknown[], opts: { force?: boolean } = {}): Promise<PromptOutcome> {
    const pre = this.precheck(key, opts);
    if (pre.status === "resynced") {
      await this.resync(key); // 就地重建；不自动重发（P0-C 定案）——用户需重新发送
      return pre;
    }
    if (pre.status !== "ok") return pre;
    const hosted = this.#pool.get(key)!;
    const streaming = hosted.session.isStreaming;
    await hosted.session.prompt(text, {
      ...(images ? { images } : {}),
      streamingBehavior: streaming ? ("followUp" as const) : undefined,
    } as Parameters<AgentSession["prompt"]>[1]);
    return { status: streaming ? "queued" : "started" };
  }

  steer(key: string, text: string): void {
    const hosted = this.#pool.get(key);
    if (!hosted) return;
    // 1.8.0 的 steer() 返回 Promise 且可能 reject（例如文本是扩展命令），
    // 直接丢掉会变成 unhandled rejection —— Node 默认就会把 daemon 整个打死。
    void Promise.resolve(hosted.session.steer(text)).catch((e) =>
      this.#opts.onError?.(`steer failed: ${(e as Error)?.message}`),
    );
  }

  /**
   * 清空排队（steering + followUp 全量清，pi SDK 只有这个粒度）。
   * 「清空排队」按钮用它；单条撤回需要 clearQueue 后按序重排，暂不做。
   */
  clearQueue(key: string): { steering: string[]; followUp: string[] } | undefined {
    return this.#pool.get(key)?.session.clearQueue();
  }

  async abort(key: string): Promise<void> {
    await this.#pool.get(key)?.session.abort();
  }

  /** /unbind、/switch：主动释放（abort → dispose → ownership 释放） */
  async release(key: string): Promise<boolean> {
    return this.#pool.delete(key);
  }

  /** 空闲扫描（runtime 定时调用）：返回本轮 dispose 的 key 列表 */
  async sweepIdle(): Promise<string[]> {
    const swept: string[] = [];
    for (;;) {
      const oldest = this.#pool.oldest();
      if (!oldest) break;
      const idleFor = (this.#opts.now?.() ?? Date.now()) - oldest.lastUsedAt;
      if (idleFor < this.#opts.idleDisposeMs) break;
      await this.#pool.delete(oldest.key);
      swept.push(oldest.key);
    }
    return swept;
  }

  /** 测试钩子：显式把某文件当前状态记为基线（等价于 daemon 自己 flush 后的 update） */
  __test_capture(sessionPath: string): void {
    this.#opts.fingerprints.capture(sessionPath);
  }

  /** daemon 退出：释放全部活会话（abort → dispose → ownership 释放） */
  async shutdown(): Promise<void> {
    for (const key of this.#pool.keys()) {
      try {
        await this.#pool.delete(key);
      } catch {}
    }
  }
}
