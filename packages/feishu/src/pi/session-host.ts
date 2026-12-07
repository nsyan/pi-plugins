/**
 * 会话宿主（§7.2.12）：飞书会话 key → live AgentSession 的池化封装。
 * 把 ownership 仲裁、指纹 resync（P0-C）、LRU 池、空闲 dispose 串成一条链：
 * prompt() 前置检查：指纹 changed → resync（重 open，不自动重发）；占用 → busy（不排队）。
 * 事件经 subscribe 转发给 runtime（CardKit 流式消费）；agent_settled 时推进指纹基线。
 */
import { existsSync } from "node:fs";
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

  /** 打开/接管会话并绑定到 key（已绑定则 touch 返回既有项） */
  async bind(key: string, input: { cwd: string; sessionPath?: string }): Promise<HostedSession> {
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
    });
    // SDK 延迟落盘：没有对话前 SessionManager.create() 不写文件（_persist 在 !_hasConversation 时返回）。
    // 因此 sessionPath 可能尚不存在；resync 时要按「文件是否存在」决定 open 还是 create。
    const sessionPath = sessionManager.getSessionFile() ?? input.sessionPath ?? "";
    if (input.sessionPath) {
      const verdict = this.#opts.ownership.canTakeOver(sessionPath);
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
  precheck(key: string): { status: "ok" } | PromptOutcome {
    const hosted = this.#pool.get(key);
    if (!hosted) return { status: "busy", reason: "会话未绑定（先 /new 或 /resume）" };
    const fpCheck = this.#opts.fingerprints.check(hosted.sessionPath);
    if (fpCheck === "changed") return { status: "resynced", reason: "检测到其他运行时写入，已按文件同步最新内容，请重新发送" };
    if (fpCheck === "unknown") this.#opts.fingerprints.capture(hosted.sessionPath);
    const verdict = this.#opts.ownership.canTakeOver(hosted.sessionPath);
    if (!verdict.ok) return { status: "busy", reason: verdict.reason ?? "会话被占用" };
    return { status: "ok" };
  }

  /**
   * 发消息：precheck → isStreaming ? followUp（立即返回）: 启动整轮（await 到结束）。
   */
  async prompt(key: string, text: string, images?: unknown[]): Promise<PromptOutcome> {
    const pre = this.precheck(key);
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
    this.#pool.get(key)?.session.steer(text);
  }

  async abort(key: string): Promise<void> {
    await this.#pool.get(key)?.session.abort();
  }

  /** /forget、/switch：主动释放（abort → dispose → ownership 释放） */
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
