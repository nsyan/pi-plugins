/**
 * runtime：daemon 装配与编排（AGENTS.md：index.ts 只做注册，执行逻辑在这里）。
 * 分层：transport(SDK Channel) → inbound(parse) → policy → bindings → sessionHost → cards → outbound。
 * 本文件只做编排与 I/O 边界；所有可测逻辑都在 core/ 与 pi/ 的纯模块里。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { expandPath } from "./core/paths.js";
import type { LarkChannel, CardActionEvent, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { BindingStore } from "./core/bindings.js";
import {
  BUSY_PREVIEW_TTL_MS,
  CARD_PATCH_MIN_INTERVAL_MS,
  INDEX_DEBOUNCE_MS,
  LINK_NOTICE_GRACE_MS,
  LINK_NOTICE_SLEEP_FACTOR,
  LINK_NOTICE_SLEEP_WAKE_WINDOW_MS,
  LINK_NOTICE_TICK_MS,
  PROJECT_ROW_COMPONENTS,
  REPLAY_PAGE_BUDGET_BYTES,
  SESSION_ROW_COMPONENTS,
  STREAM_BODY_BUDGET_BYTES,
  listPageSize,
} from "./core/constants.js";
import { CardQueue, type QueuedCard } from "./core/card-queue.js";
import { LinkNoticeState } from "./core/link-notice.js";
import { PendingSendStore } from "./core/pending-send.js";
import { loadConfig, saveConfig, type FeishuConfig } from "./core/config.js";
import { DedupeStore } from "./core/dedupe.js";
import { DialogManager } from "./core/dialogs.js";
import { countPages, encodeCursor, decodeCursor, getPage } from "./core/paging.js";
import { BindState, Policy } from "./core/policy.js";
import { loadBindState, saveBindState } from "./core/bind-code.js";
import { buildReplayDoc, type ReplayItem, type ReplayView } from "./core/replay.js";
import { displayName, groupByProject, groupByTime, listByCwd, orderByPinned, parseSearchQuery, scanSessions, searchIndex, type IndexEntry, type ScanCache } from "./core/session-index.js";
import { truncateBytes } from "./core/text.js";
import { loadPinned, PI_WEB_STATE_FILE } from "./core/pi-web-state.js";
import { createTransport } from "./feishu/transport.js";
import { parseInbound, type Command } from "./feishu/inbound.js";
import {
  buildCard,
  buildBusyCard,
  buildCompletedCard,
  buildDialogCard,
  buildHomeCard,
  buildModelCard,
  buildProcessingCard,
  buildQueuedCard,
  buildHelpCard,
  buildProjectListCard,
  buildResumeCard,
  COMPLETED_OVERFLOW,
  esc,
  trimToComponentBudget,
  type Button,
  type HomeState,
  type ProjectRow,
  type ResumeRow,
} from "./cards/build.js";
import { SessionHost, type HostedSession } from "./pi/session-host.js";
import { OwnershipRegistry, type OwnershipEntry } from "./pi/ownership.js";
import { SessionFingerprints } from "./pi/fingerprint.js";
import { createExtensionUIHost } from "./pi/ui-context.js";
import { DEFAULT_AGENT_DIR, defaultTrustLookup } from "./pi/sdk.js";

/** 取 user 消息的纯文本（content 可能是 string 或内容块数组） */
function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

interface StreamState {
  messageId: string;
  text: string;
  toolLines: string[];
  lastPush: number;
  /** 本轮开始时间（已完成卡的「6.2s」副标题） */
  startedAt: number;
  pushTimer?: ReturnType<typeof setTimeout>;
  /** agent_settled 后延迟收尾：给 followUp 续跑留窗口（续跑会有新 message_update） */
  settleTimer?: ReturnType<typeof setTimeout>;
  stopped: boolean;
  /** patch 连续失败次数（超限后停止推送，避免白烧 5 QPS 并让失败可见） */
  patchFailures?: number;
}

export interface RuntimePaths {
  configDir: string;
  sessionsDir: string;
  agentDir: string;
}

export function defaultPaths(): RuntimePaths {
  const agentDir = DEFAULT_AGENT_DIR;
  return { configDir: join(agentDir, "feishu"), sessionsDir: join(agentDir, "sessions"), agentDir };
}

/**
 * 从配置目录反推运行时路径（daemon 启动时用）：
 * configDir 可由 FEISHU_CONFIG_DIR 覆盖（向导/测试传临时目录），sessionsDir 与 agentDir 跟随。
 */
/**
 * 从配置目录反推运行时路径。
 * configDir 约定是 `<agentDir>/feishu`（默认 ~/.pi/agent/feishu），所以 agentDir 是它的**父目录**。
 * ⚠ 以前写成 dirname(dirname(configDir))，把 agentDir 算成 ~/.pi，
 * sessionsDir 落到 ~/.pi/sessions（不存在）→ 索引进 0 个会话、/sessions 空白。
 * 自定义目录（FEISHU_CONFIG_DIR=/tmp/x）时用 <父目录>/agent 隔离，另有 FEISHU_AGENT_DIR 可显式指定。
 */
export function pathsFromConfigDir(configDir: string): RuntimePaths {
  const parent = dirname(configDir);
  const agentDir =
    process.env.FEISHU_AGENT_DIR ?? (basename(configDir) === "feishu" ? parent : join(parent, "agent"));
  return { configDir, sessionsDir: join(agentDir, "sessions"), agentDir };
}

export interface RuntimeDeps {
  channel: LarkChannel;
  paths: RuntimePaths;
  config?: FeishuConfig;
  now?: () => number;
  log?: (msg: string) => void;
}

export class FeishuRuntime {
  #channel: LarkChannel;
  #paths: RuntimePaths;
  #cfg: FeishuConfig;
  #log: (msg: string) => void;
  #now: () => number;
  #policy!: Policy;
  #bindings!: BindingStore;
  #dedupe!: DedupeStore;
  #dialogs!: DialogManager;
  #host!: SessionHost;
  #index: IndexEntry[] = [];
  /** 增量索引缓存（path → mtime/size/解析结果），避免每次重建都读 1.7 GB */
  #indexCache: ScanCache = new Map();
  #indexAt = Number.NEGATIVE_INFINITY;
  /** owner 最近一次私聊的 chat_id：对话框卡（P0-A）只能发到这里 */
  #ownerChatId?: string;
  #abort = new AbortController();
  /** 排队卡账本（#5）：一条用户消息一张卡 */
  #queued = new CardQueue();
  /** 占用卡暂存的未发送文本（#12） */
  #pendingSends = new PendingSendStore({ ttlMs: BUSY_PREVIEW_TTL_MS, now: () => this.#now() });
  /** 断线/恢复通知状态机（#7） */
  #link = new LinkNoticeState({
    graceMs: LINK_NOTICE_GRACE_MS,
    sleepWakeWindowMs: LINK_NOTICE_SLEEP_WAKE_WINDOW_MS,
    intervalMs: LINK_NOTICE_TICK_MS,
    sleepFactor: LINK_NOTICE_SLEEP_FACTOR,
  });
  /** 上一次 sweeper tick 的时刻：给 LinkNoticeState 判「系统是不是刚睡过」 */
  #lastTickAt = 0;
  /** 队列被清空的延迟判定（区分「followUp 被消费」与「真的被清空」） */
  #queueClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #sweeper?: ReturnType<typeof setInterval>;
  #unsubscribe?: () => void;

  constructor(deps: RuntimeDeps) {
    this.#channel = deps.channel;
    this.#paths = deps.paths;
    this.#cfg = deps.config ?? loadConfig(join(deps.paths.configDir, "config.json"));
    this.#log = deps.log ?? ((m) => console.log(`[feishu] ${m}`));
    this.#now = deps.now ?? (() => Date.now());
  }

  get config(): FeishuConfig {
    return this.#cfg;
  }

  get host(): SessionHost {
    return this.#host;
  }

  /** 启动：装配 + 恢复绑定 + 建索引 + 接事件 */
  async start(): Promise<void> {
    // ⚠ 顺序要紧：先接住 channel 事件，再做重活（建索引实测秒级）。
    // SDK 在没有 handler 时仍然会把消息写进 SeenCache（lib/index.js pushMessage → finally），
    // 也就是「接得晚」= 那段时间的消息被静默吃掉且飞书不会再推。
    this.#unsubscribe = this.#channel.on({
      message: (msg) => this.#onMessage(msg),
      // 卡片回调必须立刻返回：SDK 是 await handler 之后才回响应帧（safety.pushAction），
      // 而我们这里的 handler 会等整轮 agent / 对话框，远超飞书 3s 的 ack 预算。
      cardAction: (evt) => {
        void this.#onCardAction(evt).catch((e) => this.#log(`card action error: ${(e as Error)?.message}`));
      },
      reject: (evt) => this.#log(`reject ${evt.reason} from ${evt.senderId}`),
      error: (err) => this.#log(`channel error: ${err.message}`),
      reconnecting: () => this.#onLinkDown(),
      reconnected: () => this.#onLinkUp(),
    });
    mkdirSync(this.#paths.configDir, { recursive: true });
    this.#ownerChatId = this.#cfg.ownerChatId;
    this.#bindings = new BindingStore(join(this.#paths.configDir, "bindings.json"), this.#now);
    this.#dedupe = new DedupeStore(join(this.#paths.configDir, "dedupe.log"));
    this.#policy = new Policy(this.#cfg, this.#loadBindState());
    this.#dialogs = new DialogManager({
      timeoutMs: this.#cfg.dialogTimeoutMs,
      onRequest: (req) => void this.#sendDialogCard(req),
      onSettled: (req) => void this.#settleDialogCard(req.dialogId),
    });
    const ui = createExtensionUIHost({ dialogs: this.#dialogs, ownerOpenId: () => this.#cfg.ownerOpenId, onNotify: (m) => this.#log(`notify: ${m}`) });
    const trust = defaultTrustLookup(this.#paths.agentDir);
    this.#host = new SessionHost({
      agentDir: this.#paths.agentDir,
      maxLiveSessions: this.#cfg.maxLiveSessions,
      idleDisposeMs: this.#cfg.idleDisposeMinutes * 60_000,
      ownership: new OwnershipRegistry(join(this.#paths.configDir, "ownership.json")),
      fingerprints: new SessionFingerprints(),
      daemonPid: process.pid,
      daemonApp: "pi-feishu",
      uiContext: ui,
      modelRuntimeSignal: this.#abort.signal,
      resolveProjectTrust: trust,
      onEvent: (info) => void this.#onSessionEvent(info.key, info.event),
      onError: (m) => this.#log(m),
      now: this.#now,
    });
    this.#rebuildIndex();
    this.#lastTickAt = this.#now();
    this.#sweeper = setInterval(() => {
      void this.#host.sweepIdle().then((keys) => keys.length && this.#log(`idle dispose: ${keys.join(",")}`));
      const swept = this.#pendingSends.sweep();
      if (swept) this.#log(`pending send swept: ${swept}`);
      // 断线通知：#7 的两个判断都在 tick 里——睡醒检测（实际间隔远超 60s）与
      // 「断线持续超过 graceMs 才值得打扰」。睡眠期的断线一律静默，
      // 否则合盖一夜会收到十几对「断开/恢复」卡（真实事故，见 link-notice.ts 注释）。
      const now = this.#now();
      const action = this.#link.tick(now, this.#lastTickAt);
      if (action === "notify-down") void this.#notifyLink(false);
      else if (action === "notify-up") void this.#notifyLink(true);
      this.#lastTickAt = now;
    }, LINK_NOTICE_TICK_MS);
    const { stale, total } = this.#bindings.validate();
    this.#log(`started: bindings=${total} stale=${stale.length} index=${this.#index.length} sessions, owner=${this.#cfg.ownerOpenId ? "bound" : "provisioning"}`);
  }

  async stop(): Promise<void> {
    this.#unsubscribe?.();
    if (this.#sweeper) clearInterval(this.#sweeper);
    for (const t of this.#queueClearTimers.values()) clearTimeout(t);
    this.#queueClearTimers.clear();
    await this.#host.shutdown();
    this.#abort.abort();
  }

  // ---------------- 入站消息 ----------------

  #onMessage(msg: NormalizedMessage): void {
    // 消息事件：SDK 在 chatQueue 关闭时是 fire-and-forget，这里本来就不阻塞 ack。
    // 注意**卡片回调不是**这个语义（safety.pushAction 会 await handler），见 start() 里的注释。
    void this.#handleMessage(msg).catch((e) => this.#log(`handle error: ${(e as Error)?.message}`));
  }

  async #handleMessage(msg: NormalizedMessage): Promise<void> {
    if (msg.chatType !== "p2p") return; // 群聊 P2：默认不响应
    if (this.#dedupe.has(msg.messageId)) return;
    this.#dedupe.mark(msg.messageId);

    const verdict = this.#policy.checkInbound({ senderOpenId: msg.senderId, text: msg.content });
    if (verdict.decision === "verify-bind") {
      // 绑定码可能在 daemon 启动之后才生成（向导/CLI 都是先起服务再发码），
      // 所以每次校验前从磁盘重读一次；否则启动后生成的码永远校验不过。
      this.#policy = new Policy(this.#cfg, this.#loadBindState());
      const r = this.#policy.verifyBindCode({ senderOpenId: msg.senderId, text: msg.content, now: this.#now() });
      this.#saveBindState();
      if (r.ok) {
        this.#cfg = { ...this.#cfg, ownerOpenId: msg.senderId, ownerChatId: msg.chatId };
        this.#ownerChatId = msg.chatId;
        saveConfig(this.#cfg, join(this.#paths.configDir, "config.json"));
        this.#policy = new Policy(this.#cfg);
        this.#rebuildIndex();
        await this.#channel.send(msg.chatId, { markdown: `✅ 绑定成功。owner：你（\`${msg.senderId.slice(0, 10)}…\`）。\n已启用会话索引：${this.#index.length} 个会话 · ${groupByProject(this.#index).size} 个项目。` });
      } else {
        await this.#channel.send(msg.chatId, { text: `❌ ${r.reason}` });
      }
      return;
    }
    if (verdict.decision === "reject") {
      // provisioning 期静默（只响应引导卡与码）；绑定后非名单私聊回一条提示卡（含其 open_id 便于加白）
      if (!this.#policy.provisioning) {
        await this.#channel.send(msg.chatId, { card: buildCard({ title: "未授权", tone: "red", markdown: `当前账号不在允许名单。你的 open_id：\n\`${msg.senderId}\`\n把这串发给 owner 加白即可。`, note: "Pi · 仅 owner/allowlist 可用" }) } as any);
      }
      return;
    }

    if (msg.senderId === this.#cfg.ownerOpenId && this.#ownerChatId !== msg.chatId) {
      this.#ownerChatId = msg.chatId;
      this.#cfg = { ...this.#cfg, ownerChatId: msg.chatId };
      saveConfig(this.#cfg, join(this.#paths.configDir, "config.json"));
    }
    // input 对话框挂起：owner 的下一条文本即作答
    const pendingInput = this.#dialogs.pendingInput(msg.senderId);
    if (pendingInput) {
      this.#dialogs.resolve(pendingInput.dialogId, { operatorOpenId: msg.senderId, value: msg.content });
      return;
    }

    const parsed = parseInbound(msg.content);
    if (parsed.kind === "command") await this.#runCommand(msg, parsed.command);
    else await this.#prompt(msg, parsed.text);
  }

  // ---------------- 命令 ----------------

  async #runCommand(msg: NormalizedMessage, cmd: Command): Promise<void> {
    const chatId = msg.chatId;
    const reply = (input: any) => this.#channel.send(chatId, input, { replyTo: msg.messageId });
    switch (cmd.name) {
      case "help":
        return void (await reply({ card: buildHelpCard() }));
      case "home":
        return void (await this.#showHomeCard(chatId, msg.messageId));
      case "new": {
        const cwd = cmd.path ? expandPath(cmd.path, this.#cfg.defaultCwd) : this.#cfg.defaultCwd;
        if (!cwd || !existsSync(cwd)) return void (await reply({ text: `❌ 目录不存在：${cwd ?? "(未配置 defaultCwd，请 /new <路径>)"}` }));
        const key = chatId;
        await this.#cancelQueued(key, "已新建会话，旧的排队消息不再执行");
        await this.#host.release(key);
        const hosted = await this.#host.bind(key, { cwd });
        this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd });
        return void (await reply({ card: buildCard({ title: "会话已创建", subtitle: "绑定到本单聊", markdown: `项目：\`${cwd}\`\n会话：\`${hosted.sessionPath.split("/").pop()}\`（新建）`, buttons: [{ text: "切换模型", action: "model" }, { text: "/help", action: "help" }], note: "默认一个飞书会话 = 一个 Pi 会话。直接发消息开始。" }) }));
      }
      case "sessions":
        return void (await this.#showSessionsList(msg, cmd.keyword, cmd.scope));
      case "switch":
        return void (await this.#switch(msg, cmd.target));
      case "name": {
        const b = this.#bindings.get(chatId);
        if (!b) return void (await reply({ text: "当前没有绑定会话" }));
        const name = cmd.value ?? "未命名";
        // 必须写进会话文件（session_info 条目）：会话列表的标题读的是它，
        // 只写 bindings.json 会导致「命名后列表标题永远不变」。
        const hosted = this.#host.get(chatId);
        try {
          if (hosted) hosted.session.setSessionName(name);
        } catch (e) {
          this.#log(`setSessionName failed: ${(e as Error).message}`);
        }
        this.#bindings.update(chatId, { name });
        // 只改索引里这一条：全量 #rebuildIndex 实测 5s（1149 个会话），会超出飞书回调 3s 的 ack 预算。
        // 索引是下次 /sessions 才读的，就地改名即可让标题立即生效。
        const target = this.#index.find((e) => e.path === b.sessionPath);
        if (target) target.name = name;
        return void (await reply({ text: hosted ? `✅ 已命名：${name}（已写入会话文件）` : `✅ 已命名：${name}（会话未激活，仅本地记录；下次打开会话后生效）` }));
      }
      case "model":
        return void (await this.#showModelCard(msg));
      case "replay":
        return void (await this.#replay(msg, { view: cmd.view ?? "chat", cursor: undefined }));
      case "stop":
        await this.#host.abort(chatId);
        return void (await reply({ text: "⏹ 已停止" }));
      case "unbind": {
        await this.#cancelQueued(chatId, "已解除绑定，排队消息不再执行");
        await this.#host.release(chatId);
        const ok = this.#bindings.delete(chatId);
        return void (await reply({ text: ok ? "✅ 已解除绑定（会话文件未动，/sessions 可再次打开）" : "当前没有绑定会话" }));
      }
      case "steer":
        this.#host.steer(chatId, cmd.text);
        return;
      case "unknown":
      default:
        return void (await reply({ text: `未知命令。/help 查看清单` }));
    }
  }

  // ---------------- 对话（流式） ----------------

  #activeStreams = new Map<string, StreamState>();

  /**
   * 卡片按钮带上来的用户文本（「重发这条」/「继续」）。
   * 必须和普通消息走同一套路由：以前直接 `#prompt()`，斜杠开头的文本会被 pi 当扩展命令执行
   * （daemon 的 uiContext 没有实现全部成员，走到 editor/custom 是 TypeError），
   * 而用户在飞书里敲同样的文本走的是 `parseInbound` → 命令分支。
   */
  async #dispatchUserText(msg: NormalizedMessage, text: string): Promise<void> {
    const parsed = parseInbound(text);
    if (parsed.kind === "command") await this.#runCommand(msg, parsed.command);
    else await this.#prompt(msg, parsed.text);
  }

  /**
   * 拿该会话的「活」host。绑定行在但池子空了（daemon 重启 / 空闲 dispose）时按绑定重新装配。
   * 首页卡、模型卡、回放等任何需要读会话状态的地方都必须先走这里 ——
   * 否则会出现「首页说已绑定、模型卡说没有绑定会话、下拉为空」的自相矛盾。
   */
  async #ensureHost(chatId: string): Promise<HostedSession | undefined> {
    const b = this.#bindings.get(chatId);
    const existing = this.#host.get(chatId);
    if (existing) return existing;
    // 会话文件已被删（validate 判 stale 的那种）→ 退化为新会话，绑定行同步到新文件
    const cwd = b?.cwd ?? this.#cfg.defaultCwd;
    if (!b && !cwd) return undefined;
    const sessionPath = b && existsSync(b.sessionPath) ? b.sessionPath : undefined;
    const hosted = await this.#host.bind(chatId, sessionPath ? { cwd, sessionPath } : { cwd });
    this.#bindings.update(chatId, { sessionPath: hosted.sessionPath, cwd });
    return hosted;
  }

  async #prompt(msg: NormalizedMessage, text: string): Promise<void> {
    const chatId = msg.chatId;
    const b = this.#bindings.get(chatId);
    if (!b && !this.#cfg.defaultCwd) {
      return void (await this.#channel.send(chatId, { text: "当前没有绑定会话。/new <路径> 新建，或 /sessions 选一个。" }, { replyTo: msg.messageId }));
    }
    await this.#ensureHost(chatId);
    // 前置检查（指纹/占用）在触发整轮之前——否则要先跑完才能知道被拒
    const pre = this.#host.precheck(chatId);
    if (pre.status === "busy") return void (await this.#sendBusyCard(chatId, pre.reason ?? "会话被占用", text, b ? this.#host.ownershipOf(b.sessionPath) : undefined));
    if (pre.status === "wait") {
      // 别人正在写这个会话文件：不 resync（会读到半截 JSONL），只提示稍后重发。
      return void (await this.#channel.send(chatId, { text: `⚠️ ${pre.reason}` }, { replyTo: msg.messageId }));
    }
    if (pre.status === "resynced") {
      // 别的运行时（终端 / pi-web）刚写过这个会话文件 → 按文件重开，然后**接着处理这条消息**。
      //
      // 以前这里直接 return「已同步，请重新发送」：用户得把同一句话打两遍。而这正是
      // 「电脑上跑到一半、人离开、手机上接着聊」这个核心场景的第一条消息——让它丢一次，
      // 等于手机接管根本不可用。
      await this.#host.resync(chatId);
      this.#log(`resynced ${chatId} from disk, continuing with inbound message`);
      // 不 return：往下走正常发流式卡 + prompt（此时上下文已是文件里的最新内容）
    }
    const streaming = this.#host.get(chatId)?.session.isStreaming ?? false;
    let state = this.#activeStreams.get(chatId);
    if (streaming) {
      // 排队（#5）：一条用户消息一张卡——发排队卡并记账，轮次到了再 patch 成处理中
      const sent = (await this.#channel.send(chatId, {
        card: buildQueuedCard({ text, position: this.#queued.list(chatId).length + 2, clearAction: "clear_queue", subtitle: this.#projectLabel(chatId) }),
      } as any)) as any;
      const position = this.#queued.enqueue(chatId, { messageId: sent.messageId, text });
      this.#log(`queued card #${position} for ${chatId}`);
      if (!state) {
        // 续跑中但状态丢失（daemon 重启等）：最小状态兜底，不重复发卡
        state = { messageId: "", text: "", toolLines: [], lastPush: 0, startedAt: this.#now(), stopped: false };
        this.#activeStreams.set(chatId, state);
      }
    } else if (!state) {
      // 新一轮：发处理中卡并注册状态——必须在 host.prompt() 之前，
      // 因为 session.prompt() await 整轮（_startRun → await agent.prompt），事件都在 await 期间派发
      const sent = (await this.#channel.send(chatId, { card: buildProcessingCard({ text: "…", stopAction: "stop" }) } as any)) as any;
      state = { messageId: sent.messageId, text: "", toolLines: [], lastPush: 0, startedAt: this.#now(), stopped: false };
      this.#activeStreams.set(chatId, state);
    }
    // 触发整轮（await 到 agent_settled 之后）；流式推进在 #onSessionEvent 里进行。
    // force: 用户发消息 = 明确要求接管这个会话（「电脑上跑着，人走了，手机接着聊」）。
    // 被动检查（列表/状态）不带 force，所以仍能看到「被谁占着」。
    await this.#host.prompt(chatId, text, undefined, { force: true });
  }

  #onSessionEvent(key: string, event: any): void {
    const s = this.#activeStreams.get(key);
    if (!s) return;
    switch (event.type) {
      case "message_update": {
        // SDK 形状（复核 pi-ai types.d.ts:615-660）：assistantMessageEvent 本身是事件对象，
        // {type:"text_delta", delta:string} / {type:"toolcall_end", toolCall:{name…}}——delta 是字符串不是对象
        const ev = event.assistantMessageEvent;
        if (ev?.type === "text_delta" && ev.delta) {
          s.text += ev.delta;
          if (s.settleTimer) { clearTimeout(s.settleTimer); s.settleTimer = undefined; } // followUp 续跑：撤回收尾
        } else if (ev?.type === "toolcall_end" && ev.toolCall?.name) {
          // 只存名字，不加 emoji：emoji 在飞书里尺寸不一，卡片正文也不靠它扫读
          s.toolLines.push(String(ev.toolCall.name));
        }
        this.#schedulePush(key, s);
        return;
      }
      case "message_start": {
        // 排队消息真正开始跑的那一刻：pi 会 append 一条 user 消息（followUp 落地）
        if (event.message?.role === "user") this.#onUserMessageStart(key, event.message);
        return;
      }
      case "queue_update": {
        this.#onQueueUpdate(key, event);
        return;
      }
      case "agent_settled": {
        if (s.pushTimer) clearTimeout(s.pushTimer);
        // 延迟收尾：若有 followUp 续跑，1.2s 内会出现新的 message_update → 撤回收尾
        if (s.settleTimer) clearTimeout(s.settleTimer);
        s.settleTimer = setTimeout(() => {
          s.settleTimer = undefined;
          // 兜底：settle 了但排队卡还在（followUp 没被消费）→ 标记取消，别留一张永远「排队中」的卡
          void this.#cancelQueued(key, "本轮已结束，排队未执行");
          if (!s.stopped && this.#activeStreams.get(key) === s) {
            s.stopped = true;
            void this.#finishStream(key, s, event.aborted);
          }
        }, 1200);
        return;
      }
      default:
    }
  }

  /**
   * 排队消息落地（#5）：pi 把 followUp 作为一条 user 消息 append 时，
   * 把对应的排队卡提升为「处理中」，并把上一轮的卡收尾成「已完成」。
   * ⚠ 不能用 turn_start/turn_end：一次提问会跨多个 turn（工具调用），
   *   在 turn 边界收尾会把一个回答拆成好几张卡。按 user 消息内容匹配才准。
   */
  #onUserMessageStart(key: string, message: any): void {
    const text = messageText(message).trim();
    if (!text) return;
    if (this.#queued.list(key).length === 0) return;
    const { next, skipped } = this.#queued.promoteByText(key, text);
    if (!next) return; // 不是排队里的消息（首条 / 终端侧消息）→ 不动
    for (const stale of skipped) void this.#cancelOne(key, stale, "前面的排队消息已被跳过");
    const prev = this.#activeStreams.get(key);
    if (prev && prev.messageId && prev.messageId !== next.messageId && !prev.stopped) {
      prev.stopped = true;
      void this.#finishStream(key, prev, false);
    }
    const fresh: StreamState = { messageId: next.messageId, text: "", toolLines: [], lastPush: 0, startedAt: this.#now(), stopped: false };
    this.#activeStreams.set(key, fresh);
    void this.#channel
      .updateCard(next.messageId, buildProcessingCard({ text: "…", stopAction: "stop", subtitle: this.#streamSubtitle(key, fresh) }))
      .catch((e) => this.#log(`promote card failed: ${(e as Error)?.message}`));
    // 剩余排队卡的序号往前挪
    this.#queued.list(key).forEach((q, i) => {
      void this.#channel.updateCard(q.messageId, buildQueuedCard({ text: q.text, position: i + 2, clearAction: "clear_queue", subtitle: this.#projectLabel(key) })).catch(() => {});
    });
  }

  /**
   * 队列变化：followUp 被消费（队列变短）与「被 clearQueue 清空」在事件上长得一样，
   * 所以延迟 1.5s 再判定：期间如果 message_start 把它提升成处理中，长度会变，就不再取消；
   * 只有「队列没动 + 已经不在跑」才真的标成已取消。
   */
  #onQueueUpdate(key: string, event: any): void {
    if (this.#queued.list(key).length === 0) return;
    const followUp: readonly string[] = event?.followUp ?? [];
    if (followUp.length > 0) return;
    const snapshot = this.#queued.list(key).length;
    const pending = this.#queueClearTimers.get(key);
    if (pending) clearTimeout(pending);
    this.#queueClearTimers.set(
      key,
      setTimeout(() => {
        this.#queueClearTimers.delete(key);
        if (this.#queued.list(key).length !== snapshot) return; // 期间被提升或新增
        if (this.#host.get(key)?.session.isStreaming) return; // 还在跑：是 followUp 被消费，不是清空
        void this.#cancelQueued(key, "排队已被清空");
      }, 1500),
    );
  }

  /** 把排队卡全部改成「已取消」 */
  async #cancelQueued(key: string, reason: string): Promise<void> {
    for (const q of this.#queued.clear(key)) await this.#cancelOne(key, q, reason);
  }

  async #cancelOne(key: string, q: QueuedCard, reason: string): Promise<void> {
    await this.#channel
      .updateCard(q.messageId, buildCard({ title: "排队已取消", tone: "grey", tags: [{ text: "已取消", color: "neutral" }], markdown: `「${esc(q.text)}」不再发送。${esc(reason)}` }))
      .catch((e) => this.#log(`cancel queued card failed: ${(e as Error)?.message}`));
  }

  /** 首页/副标题里的项目名 */
  #projectLabel(chatId: string): string {
    const cwd = this.#bindings.get(chatId)?.cwd ?? this.#cfg.defaultCwd;
    return cwd ? basename(cwd) : "pi";
  }

  // ---------------- 断线 / 恢复通知（#7） ----------------

  #onLinkDown(): void {
    this.#log("ws reconnecting…");
    if (this.#link.onDown(this.#now()) === "notify-down") void this.#notifyLink(false);
  }

  #onLinkUp(): void {
    this.#log("ws reconnected");
    // 注意：`onUp` 现在只记录「待确认的恢复」，不直接发卡。
    // DarkWake 里的 reconnected 往往跟着一次睡眠，当场发「已恢复」是谎报，
    // 确认放在下一次 sweeper tick（见 link-notice.ts 的 #pendingUpAt）。
    this.#link.onUp(this.#now());
  }

  async #notifyLink(up: boolean): Promise<void> {
    const chatId = this.#ownerChat();
    if (!chatId) return;
    // 发卡前先看通道：断线时 ws 本身就是断的，这时硬发一张「已恢复/已断开」
    // 只会变成一条 `link notice failed: getaddrinfo ENOTFOUND` 日志。
    // 恢复卡例外——`onUp` 只会在真的连上后触发，此时通道可用。
    if (!up) {
      const st = this.#channel.getConnectionStatus?.();
      if (st?.state === "failed") {
        this.#log("skip link notice: ws 已放弃重连（state=failed）");
        return;
      }
    }
    const card = up
      ? buildCard({
          title: "已恢复连接",
          tone: "green",
          tags: [{ text: "在线", color: "green" }],
          markdown: "与飞书的长连接已恢复，直接发消息即可。",
          note: "断线期间飞书会重推事件，dedupe 已覆盖 6 小时窗口。",
        })
      : buildCard({
          title: "与飞书断开，正在重连",
          tone: "red",
          tags: [{ text: "重连中", color: "red" }],
          markdown: "长连接断开，正在自动重连。期间发的消息会留在飞书侧，恢复后重推。",
          note: "超过 5 分钟仍未恢复：检查网络，或看 `pi-feishu status` 的日志。",
        });
    await this.#channel.send(chatId, { card } as any).catch((e) => this.#log(`link notice failed: ${(e as Error)?.message}`));
  }

  #schedulePush(key: string, s: StreamState): void {
    if (s.pushTimer || s.stopped) return;
    const since = this.#now() - s.lastPush;
    // im.v1.message.patch 单条消息 5 QPS（官方），200ms 是下限；见 constants.ts
    const wait = Math.max(0, CARD_PATCH_MIN_INTERVAL_MS - since);
    s.pushTimer = setTimeout(() => {
      s.pushTimer = undefined;
      if (s.stopped || !s.messageId) return;
      s.lastPush = this.#now();
      // 字节预算：飞书 patch 的 content 限制是 30KB（**字节**），而 .length 是 UTF-16 码元。
      // 28K 个中文字符 ≈ 84KB，用 slice 截看着没超、实际每次都 230025。见 core/text.ts。
      const body = truncateBytes(s.text, STREAM_BODY_BUDGET_BYTES).text;
      // patch 是整卡替换（im.v1.message.patch → content 全量）——必须发完整卡，否则 header/停止按钮会被冲掉
      const card = buildProcessingCard({ text: body, stopAction: "stop", subtitle: this.#streamSubtitle(key, s) });
      void this.#channel.updateCard(s.messageId, card).catch((e) => {
        s.patchFailures = (s.patchFailures ?? 0) + 1;
        // 首次失败必须可见：以前是 .catch(()=>{})，卡片静默卡在中途没人知道
        if (s.patchFailures === 1) this.#log(`stream patch failed (${s.patchFailures}): ${(e as Error)?.message}`);
      });
    }, wait);
  }

  /**
   * 卡片还挂着「停止生成」但其实已经跑完了：就地把它改成已完成。
   *
   * 为什么会走到这：`agent_settled` 是收尾的唯一触发点，但它可能丢（daemon 重启、
   * 事件在订阅前就派发完、followUp 窗口里被 clearTimeout 后没有新事件）。一旦丢了，
   * 卡片就永远停在「处理中」，用户点「停止生成」什么也不会发生——看起来像按钮坏了。
   * 用户点停止 = 明确的「我认为它在跑」信号；此时如果 SDK 说没在跑，就以 SDK 为准收尾。
   */
  async #healStuckCard(chatId: string, messageId: string): Promise<void> {
    this.#log(`stop on non-streaming card: healing ${messageId}`);
    const b = this.#bindings.get(chatId);
    const title = b ? displayName(this.#index.find((e) => e.path === b.sessionPath), b.sessionPath) : undefined;
    try {
      await this.#channel.updateCard(
        messageId,
        buildCompletedCard({
          subtitle: title ? `${basename(b!.cwd)} · 已结束` : "已结束",
          markdown: "（这一轮已经结束了，卡片状态没跟上，已修正）\n\n如果还要继续，直接发消息就行。",
          sessionId: b?.sessionPath ?? "",
          overflow: COMPLETED_OVERFLOW,
        }),
      );
    } catch (e) {
      this.#log(`heal card failed: ${(e as Error)?.message}`);
    }
  }

  /** 处理中/已完成卡的副标题：项目 · 耗时 · 工具次数（设计稿 ④） */
  #streamSubtitle(key: string, s: StreamState): string {
    const cwd = this.#bindings.get(key)?.cwd;
    const project = cwd ? basename(cwd) : "pi";
    const secs = Math.max(0, (this.#now() - s.startedAt) / 1000).toFixed(1);
    return `${project} · ${secs}s · ${s.toolLines.length} 次工具`;
  }

  async #finishStream(key: string, s: StreamState, aborted: boolean): Promise<void> {
    if (this.#activeStreams.get(key) !== s) return; // 已被兜底/新轮次取代
    this.#activeStreams.delete(key);
    this.#bindings.update(key, { hadConversation: true });
    const b = this.#bindings.get(key);
    const cut = truncateBytes(s.text, STREAM_BODY_BUDGET_BYTES);
    const truncated = cut.truncated;
    const body = truncated ? cut.text : s.text || (aborted ? "（已停止）" : "（无文本输出）");
    try {
      await this.#channel.updateCard(
        s.messageId,
        buildCompletedCard({
          subtitle: this.#streamSubtitle(key, s),
          markdown: body,
          toolLines: s.toolLines,
          sessionId: b?.sessionPath ?? "",
          truncated,
          overflow: COMPLETED_OVERFLOW,
        }),
      );
    } catch (e) {
      this.#log(`finalize card failed: ${(e as Error).message}`);
      await this.#channel.send(key, { text: body.slice(0, 4000) });
    }
  }

  // ---------------- 卡片回调 ----------------
  async #onCardAction(evt: CardActionEvent): Promise<void> {
    const op = evt.operator.openId;
    // 回传形状不一致（2.0）：button 的值在 action.value（object），overflow / select_static
    // 的选中值在 action.option（string）。必须按 action.tag 分支，否则后两者点了静默无响应。
    const tag = String(evt.action.tag ?? "button");
    const rawValue = (evt.action.value ?? {}) as Record<string, string>;
    const option = evt.action.option === undefined ? undefined : String(evt.action.option);
    const value: Record<string, string> = { ...rawValue, ...(option !== undefined ? { option } : {}) };
    const a = tag === "overflow" ? "overflow_menu" : String(rawValue.a ?? "");
    const isOwner = this.#policy.checkOwnerOnly(op);
    if (a.startsWith("dialog_")) {
      if (!isOwner) return void (await this.#channel.send(evt.chatId, { text: "仅 owner 可操作" }));
      const id = String(value.id);
      const req = this.#dialogs.active(id);
      if (a === "dialog_ok") {
        // 二次确认走「卡内第二段」：官方写明 button.confirm 只在表单内提交按钮上生效，
        // 普通回调按钮配了不弹，所以先 patch 成确认页，再点一次才真的 resolve。
        if (req?.kind === "confirm") {
          await this.#channel.updateCard(evt.messageId, buildDialogCard({ dialogId: id, kind: "confirm", title: req.title, markdown: req.markdown, stage: "confirm" }));
          return;
        }
        this.#dialogs.resolve(id, { operatorOpenId: op, value: true });
      } else if (a === "dialog_ok2") this.#dialogs.resolve(id, { operatorOpenId: op, value: true });
      else if (a === "dialog_back") {
        if (req?.kind === "confirm") await this.#channel.updateCard(evt.messageId, buildDialogCard({ dialogId: id, kind: "confirm", title: req.title, markdown: req.markdown, stage: "ask" }));
      } else if (a === "dialog_cancel") this.#dialogs.cancel(id);
      else if (a === "dialog_select") this.#dialogs.resolve(id, { operatorOpenId: op, value: Number(value.idx) });
      else if (a === "dialog_page") {
        const req = this.#dialogs.active(id);
        if (req) await this.#channel.send(evt.chatId, { card: buildDialogCard({ dialogId: id, kind: "select", title: req.title, options: req.options, page: Number(value.page) }) });
      }
      return;
    }
    if (!this.#policy.checkCardCallback(op)) return;
    const chatId = evt.chatId;
    switch (a) {
      case "overflow_menu": {
        // 折叠按钮组的选项值形如 "cmd:name"
        const picked = String(value.option ?? "");
        const [kind, name] = picked.split(":");
        if (kind !== "cmd" || !name) return;
        await this.#runMenuCommand(chatId, evt.messageId, op, name);
        return;
      }
      case "cmd":
        await this.#runMenuCommand(chatId, evt.messageId, op, String(value.name ?? ""));
        return;
      case "stop": {
        const st = this.#activeStreams.get(chatId);
        const streaming = this.#host.get(chatId)?.session.isStreaming ?? false;
        if (st && st.stopped) return; // 连点：已经在收尾了
        if (!st && !streaming) {
          // 已经跑完了但卡片还挂着「停止生成」——这不是用户的问题，是我们的状态没跟上。
          // 直接把那张卡就地改成已完成（拿 messageId 就是刚点的这张），别让用户以为点了没反应。
          await this.#healStuckCard(chatId, evt.messageId);
          return;
        }
        if (st) {
          st.stopped = true;
          if (st.settleTimer) clearTimeout(st.settleTimer);
          if (st.pushTimer) clearTimeout(st.pushTimer);
        }
        await this.#host.abort(chatId);
        // 立刻收尾，**不等** agent_settled：它可能压根不会再来（run 还没真正开始就 abort）。
        // 以前靠 5s 定时器兜底，用户点完要盯着一张「处理中」卡等 5 秒，像按钮坏了。
        // #finishStream 自带 `get(key) !== s` 守卫，重复调用是安全的。
        if (st) void this.#finishStream(chatId, st, true);
        return;
      }
      case "help":
        await this.#channel.send(chatId, { card: buildHelpCard() });
        return;
      case "model":
        await this.#showModelCardTo(chatId);
        return;
      case "text":
        await this.#channel.send(chatId, { text: `> ${value.text}` });
        await this.#dispatchUserText({ chatId, messageId: evt.messageId, senderId: op, content: String(value.text ?? ""), chatType: "p2p" } as NormalizedMessage, String(value.text ?? ""));
        return;
      case "replay":
        await this.#replayTo(chatId, { view: (value.view as ReplayView) ?? "chat", cursor: value.cur, sid: value.sid, last: value.last === "1" });
        return;
      case "sessions_page": {
        // 第 2 级翻页：cwd 形如 p:<cwd> | p:__all__（__all__ = 「最近」跨项目视图）
        const picked = String(value.cwd ?? "");
        await this.#showSessions(chatId, value.kw || undefined, picked || "p:__all__", Number(value.page ?? 0));
        return;
      }
      case "sessions_projects": {
        // 第 1 级：项目列表（翻页 / 从第 2 级返回）
        await this.#showProjects(chatId, value.kw || undefined, Number(value.page ?? 0));
        return;
      }
      case "sessions_project": {
        // 项目行点击 / 行内「进入」：值形如 p:<cwd> 或 p:__all__
        const picked = String(value.cwd ?? "");
        if (!picked.startsWith("p:")) return;
        await this.#showSessions(chatId, value.kw || undefined, picked, 0);
        return;
      }
      case "model_pick": {
        const picked = String(value.option ?? "");
        if (!picked.startsWith("m:")) return;
        await this.#setModel(chatId, picked.slice(2), evt.messageId);
        return;
      }
      case "clear_queue": {
        const cleared = this.#host.clearQueue(chatId);
        await this.#cancelQueued(chatId, "你点了「清空排队」");
        const n = cleared ? cleared.followUp.length + cleared.steering.length : 0;
        await this.#channel.send(chatId, { text: n ? `已清空 ${n} 条排队消息（含插话）。` : "没有排队消息。" });
        return;
      }
      case "takeover": {
        // 用户明确点「接管并发送」：强制拿到会话（不管 pi-web / 终端是否还活着），然后发暂存文本
        const pending = this.#pendingSends.take(chatId);
        // 绑定行可能还没落盘（新一轮刚起），以 host 池里的活会话为准
        const b = this.#bindings.get(chatId);
        const live = this.#host.get(chatId);
        const target = b ?? (live ? { sessionPath: live.sessionPath, cwd: live.cwd, updatedAt: "" } : undefined);
        if (!target) return void (await this.#channel.send(chatId, { text: "当前没有绑定会话，先 /sessions 选一个。" }));
        this.#log(`takeover requested for ${target.sessionPath}`);
        // 释放本地池里那份（可能已失效的）会话，按文件强制重开
        await this.#host.release(chatId);
        try {
          const hosted = await this.#host.bind(chatId, { cwd: target.cwd, sessionPath: target.sessionPath, force: true });
          this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd: target.cwd, hadConversation: true });
        } catch (e) {
          return void (await this.#channel.send(chatId, { text: `❌ 接管失败：${(e as Error).message}` }));
        }
        if (!pending) {
          return void (await this.#channel.send(chatId, { text: "✅ 已接管这个会话，直接发消息即可继续。" }));
        }
        if (pending.expired) {
          return void (await this.#channel.send(chatId, { text: "✅ 已接管。但暂存的那条已过期（30 分钟），请重新发送。" }));
        }
        return void (await this.#dispatchUserText(
          { chatId, messageId: evt.messageId, senderId: op, content: pending.text, chatType: "p2p" } as NormalizedMessage,
          pending.text,
        ));
      }
      case "resend": {
        const pending = this.#pendingSends.take(chatId);
        if (!pending) return void (await this.#channel.send(chatId, { text: "没有可重发的暂存文本。" }));
        if (pending.expired) return void (await this.#channel.send(chatId, { text: "暂存文本已过期（30 分钟），请重新发送。" }));
        await this.#dispatchUserText({ chatId, messageId: evt.messageId, senderId: op, content: pending.text, chatType: "p2p" } as NormalizedMessage, pending.text);
        return;
      }
      case "open":
        await this.#openSession(chatId, String(value.path), undefined, value.force === "1");
        return;
      case "fork": {
        const hosted = this.#host.get(chatId);
        if (hosted) await this.#fork(chatId, hosted.sessionPath, String(value.entry));
        return;
      }
      case "fork_last": {
        // 「从这里重试」：回退到最后一条 user 消息之前（等价于终端里选中那条重发）。
        // 入口只在回放页的「从本页最后一条 user 消息继续」——完成卡上已不放这个按钮。
        const hosted = this.#host.get(chatId);
        if (!hosted) return void (await this.#channel.send(chatId, { text: "当前没有绑定会话" }));
        if (hosted.session.isStreaming) return void (await this.#channel.send(chatId, { text: "还在生成中，先 /stop 再重试" }));
        try {
          const lastUser = [...hosted.session.sessionManager.getEntries()]
            .reverse()
            .find((e: any) => e.type === "message" && e.message?.role === "user");
          if (!lastUser) return void (await this.#channel.send(chatId, { text: "找不到可重试的 user 消息" }));
          await this.#fork(chatId, hosted.sessionPath, lastUser.id);
        } catch (e) {
          await this.#channel.send(chatId, { text: `❌ 重试失败：${(e as Error).message}` });
        }
        return;
      }
      case "model_set":
        await this.#setModel(chatId, String(value.model ?? ""));
        return;
      case "trust_yes":
      case "trust_no":
        return; // P0-D trust 卡：M4 接 trust.json 写入
      default:
        return;
    }
  }

  // ---------------- 列表 / 回放 / 模型 ----------------

  /** 卡片按钮共用：带参命令先开 input 对话框，其余直走 /runCommand */
  async #runMenuCommand(chatId: string, messageId: string, op: string, name: string): Promise<void> {
    if (name === "name" || name === "steer") {
      const { promise } = this.#dialogs.open({
        kind: "input",
        title: name === "name" ? "给当前会话命名" : "插话内容（作为一条消息发给 Pi）",
        ownerOpenId: op,
      });
      const v = await promise;
      if (typeof v === "string" && v.trim()) {
        const cmd: Command = name === "name" ? { name: "name", value: v.trim() } : { name: "steer", text: v.trim() };
        await this.#runCommand({ chatId, messageId, senderId: op, content: "", chatType: "p2p" } as NormalizedMessage, cmd);
      }
      return;
    }
    await this.#runCommand({ chatId, messageId, senderId: op, content: "/" + name, chatType: "p2p" } as NormalizedMessage, { name } as Command);
  }

  /**
   * 首页卡（/home）：当前会话状态 + 快捷入口 + 最近 5 个项目。
   * 把项目直接铺在下面：一步进项目，不用先点「会话列表」。
   * 项目多时只放前 5 个（卡片组件预算），其余走「会话列表」分页。
   */
  async #showHomeCard(chatId: string, replyTo?: string): Promise<void> {
    this.#refreshIndex();
    const projects = groupByProject(this.#index);
    const ordered = [...projects.entries()].sort((a, b) => (b[1][0]?.modified ?? "").localeCompare(a[1][0]?.modified ?? ""));
    const boundProject = this.#bindings.get(chatId)?.cwd;
    const current = this.#bindings.get(chatId)?.sessionPath;
    const rows: ProjectRow[] = ordered.slice(0, 5).map(([dir, list]) => ({
      value: `p:${dir}`,
      name: basename(dir) || dir,
      meta: [`${list.length} 个会话`, list[0] ? `最近 ${this.#dayLabel(list[0].modified)}` : "", list.some((e) => e.path === current) ? "绑定中" : ""]
        .filter(Boolean)
        .join(" · "),
      bound: dir === boundProject,
    }));
    await this.#channel.send(
      chatId,
      { card: buildHomeCard(this.#homeState(chatId), { rows, total: projects.size }) },
      replyTo ? { replyTo } : undefined,
    );
  }

  /** 首页卡的 header/状态块数据：当前会话 / 模型 / 绑定 */
  #homeState(chatId: string): HomeState {
    // 会话名是 pi-web/终端会话文件里的 session_info，可能刚被「生成标题」改过：
    // 先刷一次索引（带缓存 + 2s 节流，成本≈stat 一遍），保证首页与侧栏标题一致。
    this.#refreshIndex();
    const b = this.#bindings.get(chatId);
    const hosted = this.#host.get(chatId);
    const model = hosted?.session.model ? `${hosted.session.model.provider}/${hosted.session.model.id}` : undefined;
    return {
      project: b?.cwd ? basename(b.cwd) : undefined,
      // 会话名走 displayName：文件名是 <时间戳>_<uuid>，直接显示就是一串 id
      sessionName: b ? displayName(this.#index.find((e) => e.path === b.sessionPath), b.sessionPath) : undefined,
      model,
      bound: Boolean(b),
      streaming: hosted?.session.isStreaming ?? false,
    };
  }

  /**
   * 会话列表入口（/sessions）：默认先出「项目列表」。
   * 带关键词时：**直接进跨项目的会话命中列表**（以前是把关键词丢给项目列表、项目却不过滤，
   * 用户看到「关键词 部署」却什么也没搜出来——真 bug）。
   */
  async #showSessionsList(msg: NormalizedMessage, keyword?: string, scope?: "all"): Promise<void> {
    this.#refreshIndex();
    if (scope === "all" || keyword) return void (await this.#showSessions(msg.chatId, keyword, "p:__all__", 0, msg.messageId));
    await this.#showProjects(msg.chatId, undefined, 0, msg.messageId);
  }

  /** 「今天 14:06」/「12-05」——列表行的日期部分 */
  #dayLabel(iso?: string): string {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date(this.#now());
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return `今天 ${hm}`;
    if (d.getFullYear() !== now.getFullYear()) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
  }

  #bindingLabel(chatId: string): string | undefined {
    const b = this.#bindings.get(chatId);
    return b ? displayName(this.#index.find((e) => e.path === b.sessionPath), b.sessionPath) : undefined;
  }

  /** pi-web 的置顶状态（只读桥）；路径由 agentDir 推导，缺失/损坏一律降级为无置顶 */
  #loadPinned(): Map<string, number> {
    return loadPinned(join(this.#paths.agentDir, PI_WEB_STATE_FILE)).pinned;
  }

  /**
   * 第 1 级：项目列表（每页行数按飞书 200 组件预算算，见 listPageSize）。
   * 排序 = 「有活跃会话的项目优先」：按该项目内最新会话的 mtime 倒序（groupByProject 已按此排好每组内部）。
   * 「最近」虚拟项目恒置顶：跨项目按 mtime 取前 N，覆盖「接上刚才那条」的高频场景。
   * 不用 select_static 装项目：本机实测 46 个项目，第三方实现约 50 个选项即失败。
   */
  async #showProjects(chatId: string, kw: string | undefined, page: number, replyTo?: string): Promise<void> {
    // 页大小按飞书 200 组件上限算（实测一行项目 10 个组件，20 行 = 206 → 超限被拒）
    const pageSize = listPageSize(PROJECT_ROW_COMPONENTS);
    const projects = groupByProject(this.#index);
    const pinned = this.#loadPinned();
    // 有活跃会话的项目优先：每组 list 已按 mtime 倒序，取首条比较
    const ordered = [...projects.entries()].sort((a, b) => (b[1][0]?.modified ?? "").localeCompare(a[1][0]?.modified ?? ""));
    const binding = this.#bindings.get(chatId);
    const current = binding?.sessionPath;
    const boundProject = binding?.cwd;

    // 关键词过滤项目：项目名 / 项目路径 / 组内会话名与首条消息命中任一即保留。
    // （`/sessions 关键词` 现在直接走跨项目会话列表，这里保留是因为项目卡翻页/返回也会带 kw。）
    const k = kw?.trim().toLowerCase();
    const matched = k
      ? ordered.filter(([dir, list]) => {
          if (dir.toLowerCase().includes(k)) return true;
          return list.some((e) => e.name?.toLowerCase().includes(k) || e.firstMessage?.toLowerCase().includes(k));
        })
      : ordered;

    const allRows: ProjectRow[] = matched.map(([dir, list]) => {
      const last = list[0];
      const pinCount = list.filter((e) => pinned.has(e.id)).length;
      return {
        value: `p:${dir}`,
        name: basename(dir) || dir,
        meta: [pinCount ? `📌${pinCount}` : "", `${list.length} 个会话`, last ? `最近 ${this.#dayLabel(last.modified)}` : "", list.some((e) => e.path === current) ? "绑定中" : ""].filter(Boolean).join(" · "),
        bound: dir === boundProject,
      };
    });
    const recentRow: ProjectRow = {
      value: "p:__all__",
      name: "最近（全部项目）",
      meta: `${this.#index.length} 个会话 · 跨项目按最近活跃排序`,
      bound: false,
    };
    // 有搜索词时不给「最近」行（它不参与过滤，留着会让用户以为命中很多）
    const rows = k ? allRows : [recentRow, ...allRows];
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    const slice = rows.slice(page * pageSize, page * pageSize + pageSize);

    await this.#channel.send(
      chatId,
      {
        card: trimToComponentBudget(buildProjectListCard({
          rows: slice,
          page,
          pages,
          totalProjects: allRows.length,
          totalSessions: this.#index.length,
          keyword: kw,
          bindingName: this.#bindingLabel(chatId),
        })),
      },
      replyTo ? { replyTo } : undefined,
    );
  }

  /** 第 2 级：某项目（或「最近」）的会话列表，页大小按组件预算算；lastList 存整页供 /switch #序号 */
  async #showSessions(chatId: string, kw: string | undefined, projectValue: string, page: number, replyTo?: string): Promise<void> {
    const isAll = projectValue === "p:__all__";
    const cwd = isAll ? undefined : projectValue.replace(/^p:/, "");
    const all = isAll ? this.#index : cwd ? listByCwd(this.#index, cwd) : this.#index;
    const pinned = this.#loadPinned();
    const q = kw ? parseSearchQuery(kw) : undefined;
    let base = q ? searchIndex(all, q).map((h) => h.entry) : all;
    // is:pinned → 只看置顶（置顶集来自 pi-web 的只读桥）
    if (q?.pinnedOnly) base = base.filter((e) => pinned.has(e.id));
    const hits = orderByPinned(base, pinned);
    if (kw && hits.length === 0) {
      // 命中 0 条时不要给一张空卡：直接说清搜了哪些字段、去哪看全部。
      return void (await this.#channel.send(
        chatId,
        { text: `没搜到「${kw}」。\n\n搜索只查索引字段（会话名 / 首条消息 / 项目路径），不含对话全文。\n可用语法：\n\`@name 风险\` 只搜会话名 · \`@path pi-plugins\` 只搜项目路径 · \`@first 白名单\` 只搜首条消息 · \`is:pinned 部署\` 只看置顶\n多个词是 AND（\`部署 回归\` = 两个词都要命中）。` },
        replyTo ? { replyTo } : undefined,
      ));
    }
    // 页大小按飞书 200 组件上限算（实测一行会话 10 个组件，20 行 = 213 → 超限被拒）
    const pageSize = listPageSize(SESSION_ROW_COMPONENTS);
    const slice = hits.slice(page * pageSize, page * pageSize + pageSize);
    const binding = this.#bindings.get(chatId);
    const current = binding?.sessionPath;
    const projectLabel = isAll ? "最近（全部项目）" : basename(cwd ?? "") || "当前项目";

    // 单行紧凑模式：只留「标题 + 时间」。条数/分支/压缩数不进列表——
    // 一屏从 17 行涨到 24 行，手机上好扫；要细节点进回放看。
    // 分页要按「分段后」的行来算，否则分段头会把卡片顶超组件上限。
    // 分组本身不改变条目顺序（modified 倒序），所以分页边界与分组前一致。
    const groupOf = new Map<string, string>();
    for (const g of groupByTime(hits, this.#now())) for (const e of g.entries) groupOf.set(e.path, g.label);

    const rows: ResumeRow[] = slice.map((e) => ({
      id: e.id,
      path: e.path,
      group: groupOf.get(e.path),
      // || 而不是 ??：firstMessage 为空串时也要兜底（否则列表出现空白标题）
      title: e.name || (e.firstMessage ? e.firstMessage.slice(0, 30) : "（未命名）"),
      meta: [
        pinned.has(e.id) ? "📌" : "",
        this.#dayLabel(e.modified),
        e.path === current ? "绑定中" : "",
        isAll ? basename(e.cwd) : "",
      ]
        .filter(Boolean)
        .join(" · "),
      bound: e.path === current,
    }));
    const pages = Math.max(1, Math.ceil(hits.length / pageSize));
    this.#bindings.update(chatId, { lastList: slice.map((e) => e.path) });

    await this.#channel.send(
      chatId,
      {
        card: trimToComponentBudget(buildResumeCard({
          projectLabel: kw ? `${projectLabel} · 关键词 ${kw}` : projectLabel,
          projectValue,
          total: hits.length,
          rows,
          page,
          pages,
          keyword: kw,
          bindingName: this.#bindingLabel(chatId),
        })),
      },
      replyTo ? { replyTo } : undefined,
    );
  }

  async #switch(msg: NormalizedMessage, target: string): Promise<void> {
    const b = this.#bindings.get(msg.chatId);
    if (!target) return void (await this.#channel.send(msg.chatId, { text: "用法：/switch 名称 或 /switch #序号（序号来自最近一次 /sessions 列表）" }, { replyTo: msg.messageId }));
    const list = b?.lastList ?? [];
    let path: string | undefined;
    const m = /^#(\d+)$/.exec(target);
    if (m) path = list[Number(m[1]) - 1];
    else {
      const hit = this.#index.find((e) => e.name === target) ?? this.#index.find((e) => (e.name ?? e.firstMessage).includes(target));
      path = hit?.path;
    }
    if (!path) return void (await this.#channel.send(msg.chatId, { text: `没找到「${target}」。先 /sessions 看列表，或 /switch #序号` }, { replyTo: msg.messageId }));
    await this.#openSession(msg.chatId, path, msg.messageId);
  }

  async #openSession(chatId: string, path: string, replyTo?: string, force = false): Promise<void> {
    const entry = this.#index.find((e) => e.path === path);
    if (!entry) return void (await this.#channel.send(chatId, { text: "会话不在索引中（可能刚被删除）" }, replyTo ? { replyTo } : undefined));
    await this.#cancelQueued(chatId, "已切换会话，排队消息不再执行");
    await this.#host.release(chatId);
    try {
      const hosted = await this.#host.bind(chatId, { cwd: entry.cwd, sessionPath: entry.path, force });
      this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd: entry.cwd, name: entry.name, hadConversation: true });
      await this.#channel.send(chatId, { card: buildCard({ title: "已切换", tone: "green", markdown: `**${entry.name || entry.firstMessage.slice(0, 40) || "（未命名）"}**\n\`${entry.path.split("/").pop()}\`\n项目：\`${entry.cwd}\`\n\n直接发消息即可继续。`, buttons: [{ text: "回放这个会话", action: "replay", args: { sid: entry.id } }] }) }, replyTo ? { replyTo } : undefined);
    } catch (e) {
      const msg = (e as Error).message;
      // 被占用不是错误，是「这一刻不能写」——回放是只读的，必须给一条出路，
      // 否则用户只看到一行红字，连历史对话都翻不了（实际反馈过）。
      const owned = this.#host.ownershipOf(entry.path);
      if (owned) {
        return void (await this.#channel.send(
          chatId,
          {
            card: buildCard({
              title: "这个会话正在别处使用",
              tone: "orange",
              markdown: `**${entry.name || entry.firstMessage.slice(0, 40) || "（未命名）"}**\n${msg}\n\n${OwnershipRegistry.releaseHint(owned)}`,
              buttons: [
                { text: "只读查看", action: "replay", args: { sid: entry.id } },
                // 「电脑上跑着、人走了、手机接着聊」——必须有主动接管的入口
                { text: "接管这个会话", action: "open", args: { path: entry.path, force: "1" }, type: "primary" },
              ],
              note: "回放是只读的，不会和那边抢写入；接管会把会话拿到飞书这边继续。",
            }),
          },
          replyTo ? { replyTo } : undefined,
        ));
      }
      await this.#channel.send(chatId, { text: `❌ ${msg}` }, replyTo ? { replyTo } : undefined);
    }
  }

  async #replay(msg: NormalizedMessage, opts: { view: ReplayView; cursor?: string; sid?: string }): Promise<void> {
    const path = opts.sid ? (this.#index.find((e) => e.id === opts.sid)?.path ?? this.#bindings.get(msg.chatId)?.sessionPath) : this.#bindings.get(msg.chatId)?.sessionPath;
    if (!path || !existsSync(path)) {
      const bound = this.#bindings.get(msg.chatId);
      const why = bound
        ? "这个会话还没有产生内容（pi 要等第一次对话后才把会话写盘），先发一条消息再回放"
        : "当前没有绑定会话：/new 新建，或 /sessions 从列表里选一个";
      return void (await this.#channel.send(msg.chatId, { text: why }, { replyTo: msg.messageId }));
    }
    await this.#replayTo(msg.chatId, { ...opts, path }, msg.messageId);
  }

  async #replayTo(chatId: string, opts: { view: ReplayView; cursor?: string; sid?: string; path?: string; last?: boolean }, replyTo?: string): Promise<void> {
    const path = opts.path ?? (opts.sid ? this.#index.find((e) => e.id === opts.sid)?.path : this.#bindings.get(chatId)?.sessionPath);
    if (!path || !existsSync(path)) return void (await this.#channel.send(chatId, { text: "会话不存在或尚未落盘" }, replyTo ? { replyTo } : undefined));
    const entries = readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const projection = this.#projectBranch(entries);
    const items = buildReplayDoc({ branchEntries: projection.branch, allEntries: entries, hiddenIds: projection.hidden });
    const po = { budgetBytes: REPLAY_PAGE_BUDGET_BYTES, view: opts.view };
    const total = countPages(items, po);
    let cursor = opts.last ? this.#cursorOfLastPage(items, po) : opts.cursor;
    if (total === 0) return void (await this.#channel.send(chatId, { text: "（空会话）" }, replyTo ? { replyTo } : undefined));
    const page = getPage(items, cursor, po);
    const pageNo = this.#pageNoOf(items, cursor, po);
    const title = (this.#index.find((e) => e.path === path)?.name ?? path.split("/").pop()?.replace(".jsonl", "")) ?? "回放";
    const forkEntry = this.#lastUserOnPage(items, cursor, po);
    const buttons: Button[] = [];
    const prev = this.#cursorOfPage(items, pageNo - 2, po);
    if (prev !== undefined && pageNo > 1) buttons.push({ text: "上一页", action: "replay", args: { sid: opts.sid ?? "", path, cur: prev, view: opts.view } });
    if (page.hasNext) buttons.push({ text: "下一页", action: "replay", args: { sid: opts.sid ?? "", path, cur: page.nextCursor ?? "", view: opts.view }, type: "primary" });
    for (const v of ["chat", "full"] as ReplayView[]) {
      if (v !== opts.view) buttons.push({ text: v === "chat" ? "对话" : "完整", action: "replay", args: { path, view: v, cur: cursor ?? "" } });
    }
    if (forkEntry) buttons.push({ text: "➕ 从本页最后一条 user 消息继续", action: "fork", args: { entry: forkEntry } });
    const shown = buttons;
    await this.#channel.send(chatId, { card: buildCard({ title: `回放 · ${title}`, subtitle: `只读 · ${opts.view} 视图`, markdown: page.text, buttons: shown, note: `第 ${pageNo} / ${total} 页 · 游标分页 · 回放不改文件` }) }, replyTo ? { replyTo } : undefined);
  }

  /** 当前分支 root→leaf：按 leaf 回溯（leaf = 最后一个 message/非装饰条目，与 SDK 加载规则一致 session-manager.js:133） */
  #projectBranch(entries: any[]): { branch: any[]; hidden: Set<string> } {
    const byId = new Map(entries.filter((e) => e.type !== "session").map((e) => [e.id, e]));
    let leaf: any;
    for (const e of entries) if (e.type !== "session") leaf = e;
    const chain: any[] = [];
    const seen = new Set<string>();
    let cur = leaf;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    // context_edit：replacement null 表示目标从模型上下文移除（回放默认也隐藏，提供「原始」开关为 P1）
    const hidden = new Set<string>();
    for (const e of entries) {
      if (e.type === "context_edit" && e.replacement === null && e.targetId) hidden.add(e.targetId);
    }
    return { branch: chain, hidden };
  }

  #cursorOfPage(items: ReplayItem[], pageNoZeroBased: number, po: any): string | undefined {
    if (pageNoZeroBased < 0) return undefined;
    let cursor: string | undefined;
    for (let i = 0; i < pageNoZeroBased; i++) cursor = getPage(items, cursor, po).nextCursor;
    return cursor === undefined && pageNoZeroBased === 0 ? undefined : cursor ? encodeCursor(decodeCursor(cursor)) : undefined;
  }

  #cursorOfLastPage(items: ReplayItem[], po: any): string | undefined {
    let cursor: string | undefined;
    let prev: string | undefined;
    for (;;) {
      const p = getPage(items, cursor, po);
      if (!p.hasNext) break;
      prev = cursor;
      cursor = p.nextCursor;
    }
    return prev ?? undefined;
  }

  #pageNoOf(items: ReplayItem[], cursor: string | undefined, po: any): number {
    let c: string | undefined;
    let n = 1;
    while (c !== cursor) {
      const p = getPage(items, c, po);
      if (!p.hasNext) break;
      c = p.nextCursor;
      n++;
      if (c === undefined) break;
    }
    return n;
  }

  #lastUserOnPage(items: ReplayItem[], cursor: string | undefined, po: any): string | undefined {
    const start = decodeCursor(cursor);
    const page = getPage(items, cursor, po);
    const end = start + (page.nextCursor ? decodeCursor(page.nextCursor) - start : items.length - start);
    for (let i = end - 1; i >= start; i--) if (items[i].kind === "user") return items[i].id;
    return undefined;
  }

  async #fork(chatId: string, sessionPath: string, entryId: string): Promise<void> {
    const hosted = this.#host.get(chatId);
    if (!hosted) return;
    try {
      const r = await hosted.session.navigateTree(entryId, { label: "feishu-fork" });
      await this.#channel.send(chatId, { card: buildCard({ title: "已切换到新分支", tone: "turq", markdown: `leaf：\`${hosted.session.sessionManager.getLeafId() ?? ""}\`\n你的下一条消息将取代所选的那条。直接发消息即可继续。` }) });
      void r;
    } catch (e) {
      await this.#channel.send(chatId, { text: `❌ 分叉失败：${(e as Error).message}` });
    }
  }

  async #showModelCard(msg: NormalizedMessage): Promise<void> {
    await this.#showModelCardTo(msg.chatId, msg.messageId);
  }

  async #showModelCardTo(chatId: string, replyTo?: string): Promise<void> {
    await this.#channel.send(chatId, { card: await this.#modelCard(chatId) }, replyTo ? { replyTo } : undefined);
  }

  /** 模型卡状态（发卡与选后 patch 共用，保证副标题/initial_option 一致） */
  async #modelCard(chatId: string): Promise<object> {
    // 先确保会话是活的：daemon 重启后池子为空，直接读会得到「无模型 / 未绑定」的空卡
    let hosted: HostedSession | undefined;
    try {
      hosted = await this.#ensureHost(chatId);
    } catch (e) {
      this.#log(`model card bind failed: ${(e as Error)?.message}`);
    }
    const available = hosted ? await hosted.services.modelRuntime.getAvailable() : [];
    const models: string[] = available.map((m: any) => `${m.provider}/${m.id}`);
    const currentModel = hosted?.session.model ? `${hosted.session.model.provider}/${hosted.session.model.id}` : undefined;
    return buildModelCard({
      models,
      currentModel,
      bound: Boolean(hosted),
    });
  }

  /** 选择即生效（无「应用」）：写入会话后 patch 同一张卡刷新副标题与下拉初始值 */
  async #setModel(chatId: string, model: string, messageId?: string): Promise<void> {
    const hosted = this.#host.get(chatId);
    if (!hosted) return void (await this.#channel.send(chatId, { text: "当前没有绑定会话" }));
    try {
      if (model) {
        const [provider, ...rest] = model.split("/");
        const m = hosted.services.modelRuntime.getAvailableSnapshot().find((x: any) => x.provider === provider && x.id === rest.join("/"));
        if (!m) throw new Error(`模型不可用：${model}`);
        await hosted.session.setModel(m);
      }
      if (messageId) {
        await this.#channel.updateCard(messageId, await this.#modelCard(chatId));
      } else {
        await this.#channel.send(chatId, { text: `✅ 已切换模型：${model}` });
      }
    } catch (e) {
      await this.#channel.send(chatId, { text: `❌ ${(e as Error).message}` });
    }
  }

  // ---------------- 对话框 ↔ 卡片 ----------------

  async #sendDialogCard(req: any): Promise<void> {
    const chatId = this.#ownerChat();
    if (!chatId) return; // provisioning 期无 owner 单聊：对话框将超时
    await this.#channel.send(chatId, { card: buildDialogCard({ dialogId: req.dialogId, kind: req.kind, title: req.title, markdown: req.markdown, options: req.options }) });
  }

  async #settleDialogCard(dialogId: string): Promise<void> {
    // 卡片终态由 DialogManager 的 promise 结算驱动；这里留空（SDK 不提供按 dialogId 找消息 id 的反向映射，M4 用 sent.messageId 记录）
    void dialogId;
  }

  #ownerChat(): string | undefined {
    return this.#ownerChatId; // owner 发过消息后才有；之前触发的对话框只能走超时
  }

  // ---------------- 占用卡 ----------------

  async #sendBusyCard(chatId: string, reason: string, preview?: string, owned?: OwnershipEntry): Promise<void> {
    // 用户刚打的文本服务端暂存（#12）：不放按钮 value（长文本撑爆 30KB），点「接管」再取
    if (preview) this.#pendingSends.set(chatId, preview);
    await this.#channel.send(chatId, {
      card: buildBusyCard({
        reason,
        preview,
        resendAction: preview ? "takeover" : undefined,
        hint: OwnershipRegistry.releaseHint(owned),
        canTakeover: Boolean(owned),
      }),
    });
  }

  /** setup 在终端生成的绑定码（bind-code.json，0600）→ 恢复到 Policy；provisioning 期每次校验后写回计数 */
  #loadBindState(): BindState {
    return loadBindState(this.#paths.configDir, this.#cfg.bindCode, this.#now);
  }

  #saveBindState(): void {
    saveBindState(this.#paths.configDir, this.#policy.bindState.toJSON());
  }

  // ---------------- 索引 ----------------

  #rebuildIndex(force = false): void {
    // 带缓存：未变动的文件只 stat 不解析。force=false 时还受 INDEX_DEBOUNCE_MS 节流，
    // 避免翻页连点时反复扫盘。
    if (!force && this.#now() - this.#indexAt < INDEX_DEBOUNCE_MS) return;
    const t0 = this.#now();
    this.#index = scanSessions(this.#paths.sessionsDir, this.#indexCache).sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? ""));
    this.#indexAt = this.#now();
    this.#log(`index rebuilt: ${this.#index.length} sessions in ${this.#indexAt - t0}ms`);
  }

  /**
   * 列表类入口用：把索引刷新到「此刻」。
   * 以前索引只在启动/绑定 owner 时建一次，daemon 长跑期间终端或 pi-web 新建的会话
   * 永远不出现在 /sessions 里。带缓存后这里最坏也只重解析变动的那几个文件。
   */
  #refreshIndex(): void {
    this.#rebuildIndex(false);
  }
}

export function createRuntime(deps: RuntimeDeps): FeishuRuntime {
  return new FeishuRuntime(deps);
}

export { createTransport, dirname };
