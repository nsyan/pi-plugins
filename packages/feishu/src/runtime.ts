/**
 * runtime：daemon 装配与编排（AGENTS.md：index.ts 只做注册，执行逻辑在这里）。
 * 分层：transport(SDK Channel) → inbound(parse) → policy → bindings → sessionHost → cards → outbound。
 * 本文件只做编排与 I/O 边界；所有可测逻辑都在 core/ 与 pi/ 的纯模块里。
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { expandPath } from "./core/paths.js";
import type { LarkChannel, CardActionEvent, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { BindingStore } from "./core/bindings.js";
import {
  BUSY_PREVIEW_TTL_MS,
  CARD_CLICK_DEDUPE_MS,
  CARD_PATCH_MIN_INTERVAL_MS,
  INDEX_DEBOUNCE_MS,
  LINK_NOTICE_GRACE_MS,
  LINK_NOTICE_SLEEP_FACTOR,
  LINK_NOTICE_SLEEP_WAKE_WINDOW_MS,
  LINK_NOTICE_TICK_MS,
  LIST_PAGE_SIZE,
  MIRROR_TICK_MS,
  REPLAY_PAGE_BUDGET_BYTES,
  REPLAY_PAGE_MAX_ITEMS,
  REPLAY_PAGE_MAX_ROWS,
  STREAM_BODY_BUDGET_BYTES,
} from "./core/constants.js";
import { CardQueue, type QueuedCard } from "./core/card-queue.js";
import { MirrorCardStore } from "./core/mirror-cards.js";
import { LinkNoticeState } from "./core/link-notice.js";
import { PendingSendStore } from "./core/pending-send.js";
import { loadConfig, saveConfig, type FeishuConfig } from "./core/config.js";
import { DedupeStore } from "./core/dedupe.js";
import { DialogManager } from "./core/dialogs.js";
import { countPages, encodeCursor, decodeCursor, getPage, splitOversizedItems } from "./core/paging.js";
import { BindState, Policy } from "./core/policy.js";
import { loadBindState, saveBindState } from "./core/bind-code.js";
import { buildReplayDoc, findImageTokens, type ReplayItem } from "./core/replay.js";
import { decodeScope, displayName, filterProjects, listByCwd, orderedProjects, parseSearchQuery, parseSessionFile, scanSessions, searchIndex, type IndexEntry, type ScanCache } from "./core/session-index.js";
import { SessionMirror } from "./core/session-mirror.js";
import { truncateBytes } from "./core/text.js";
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
  buildReplayBlocks,
  buildReplayCard,
  buildResumeCard,
  esc,
  trimToComponentBudget,
  type Button,
  type HomeState,
  type ProjectRow,
  type ReplayPiece,
  type ResumeRow,
} from "./cards/build.js";
import { SessionHost, type HostedSession } from "./pi/session-host.js";
import { generateSessionTitle } from "./pi/session-title.js";
import { OwnershipRegistry, type OwnershipEntry } from "./pi/ownership.js";
import { SessionFingerprints } from "./pi/fingerprint.js";
import { createExtensionUIHost } from "./pi/ui-context.js";
import { DEFAULT_AGENT_DIR, defaultTrustLookup } from "./pi/sdk.js";
import type { ImageUploader } from "./pi/images.js";

/**
 * 本轮没有任何输出时的兜底文案。
 * 优先级：已停止 > 模型错误（额度超限/限流/鉴权，来自 auto_retry_end 或 message_end）> 无文本输出。
 * 历史事故：一律显示「（无文本输出）」，模型 429 时用户完全看不出发生了什么。
 */
export function emptyAnswerText(aborted: boolean, lastError?: string): string {
  if (aborted) return "（已停止）";
  if (lastError) return `⚠️ 模型没有返回内容：${esc(lastError)}`;
  return "（无文本输出）";
}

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
  /**
   * 本轮最后一次模型错误（auto_retry_end 的 finalError / message_end 的 errorMessage）。
   * 没有它，模型 429/额度超限时用户只会看到「（无文本输出）」——完全不知道发生了什么。
   */
  lastError?: string;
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
  /** 回放图片上传（缺省 = 不上传，占位符降级成文字）。daemon 传真实实现。 */
  imageUploader?: ImageUploader;
}

export class FeishuRuntime {
  #channel: LarkChannel;
  #paths: RuntimePaths;
  #cfg: FeishuConfig;
  #log: (msg: string) => void;
  #now: () => number;
  #images: ImageUploader;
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
  #mirrorTimer?: ReturnType<typeof setInterval>;
  #fingerprints!: SessionFingerprints;
  #mirror!: SessionMirror;
  /** 直播卡登记（落盘）：重启后仍 patch 同一张卡，而不是另发一张（见 core/mirror-cards.ts） */
  #mirrorCards!: MirrorCardStore;
  /** 回放卡附带的旧字段占位已删：卡底现在只写页码 */
  /** 首页卡的 messageId：点「解除绑定」时要判断被点的是不是首页卡（首页就地刷新状态，其它卡改成终态卡） */
  #homeCards = new Set<string>();
  /** 同一条消息的 patch 时间表：飞书单条消息更新频控 5 QPS（见 constants.ts），
   *  连点翻页/镜像/回调 patch 共用一个预算，撞上限会回 230020 → patch 被静默丢弃，
   *  用户看到的就是「点了没反应」。所有 patch 走 #patchCard 排队。 */
  #patchAt = new Map<string, number>();
  /** 连点去重：同卡 + 同动作 + 同参数的点击在 CARD_CLICK_DEDUPE_MS 内只执行一次 */
  #recentClicks = new Map<string, number>();
  #unsubscribe?: () => void;

  constructor(deps: RuntimeDeps) {
    this.#channel = deps.channel;
    this.#paths = deps.paths;
    this.#cfg = deps.config ?? loadConfig(join(deps.paths.configDir, "config.json"));
    this.#log = deps.log ?? ((m) => console.log(`[feishu] ${m}`));
    this.#now = deps.now ?? (() => Date.now());
    // 图片上传：缺省 = 不上传（占位符降级成文字，回放不会因此发不出去）
    this.#images = deps.imageUploader ?? { upload: async () => undefined };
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
    this.#fingerprints = new SessionFingerprints();
    this.#mirror = new SessionMirror({ now: this.#now });
    this.#mirrorCards = new MirrorCardStore(join(this.#paths.configDir, "mirror-cards.json"));
    this.#host = new SessionHost({
      agentDir: this.#paths.agentDir,
      maxLiveSessions: this.#cfg.maxLiveSessions,
      idleDisposeMs: this.#cfg.idleDisposeMinutes * 60_000,
      ownership: new OwnershipRegistry(join(this.#paths.configDir, "ownership.json")),
      fingerprints: this.#fingerprints,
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
    // 实时镜像（方案 A）：外部写入绑定的会话 → 节流 patch 直播卡（详见 core/session-mirror.ts）
    // 先把磁盘上登记的直播卡装回去：否则 daemon 重启后旧卡永远停在旧页，
    // 下一次外部写入只能另发一张新卡（聊天里就会同时挂着两张回放卡）。
    this.#restoreLiveCards();
    this.#mirrorTimer = setInterval(() => this.#mirrorTick(), MIRROR_TICK_MS);
    const { stale, total } = this.#bindings.validate();
    this.#log(`started: bindings=${total} stale=${stale.length} index=${this.#index.length} sessions, owner=${this.#cfg.ownerOpenId ? "bound" : "provisioning"}`);
  }

  async stop(): Promise<void> {
    this.#unsubscribe?.();
    if (this.#sweeper) clearInterval(this.#sweeper);
    if (this.#mirrorTimer) clearInterval(this.#mirrorTimer);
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
        await this.#channel.send(msg.chatId, { markdown: `✅ 绑定成功。owner：你（\`${msg.senderId.slice(0, 10)}…\`）。\n已启用会话索引：${this.#index.length} 个会话 · ${orderedProjects(this.#index).length} 个项目。` });
      } else {
        await this.#channel.send(msg.chatId, { text: `❌ ${r.reason}` });
      }
      return;
    }
    if (verdict.decision === "reject") {
      // provisioning 期静默（只响应引导卡与码）；绑定后非名单私聊回一条提示卡（含其 open_id 便于加白）
      if (!this.#policy.provisioning) {
        await this.#channel.send(msg.chatId, { card: buildCard({ title: "未授权", tone: "red", markdown: `当前账号不在允许名单。你的 open_id：\n\`${msg.senderId}\`\n把这串发给 owner 加白即可。` }) } as any);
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

  async #runCommand(msg: NormalizedMessage, cmd: Command, opts: { patchTo?: string } = {}): Promise<void> {
    const chatId = msg.chatId;
    const reply = (input: any) => this.#channel.send(chatId, input, { replyTo: msg.messageId });
    // 卡片按钮触发时 opts.patchTo = 被点那张卡的 messageId：导航类命令就地渲染在它里面，
    // 不新发消息。**飞书不开放客户端滚动控制**（服务端只能发/改/撤，卡片 schema 也没有
    // scroll/anchor 字段），所以新消息一旦落在视口下方，用户只能自己往下滚；
    // 就地 patch 才是唯一「不用滚」的路径。
    const patchTo = opts.patchTo;
    switch (cmd.name) {
      case "help":
        return void (await reply({ card: buildHelpCard() }));
      case "home":
        return void (await this.#showHomeCard(chatId, msg.messageId, patchTo));
      case "new": {
        const cwd = cmd.path ? expandPath(cmd.path, this.#cfg.defaultCwd) : this.#cfg.defaultCwd;
        if (!cwd || !existsSync(cwd)) return void (await reply({ text: `❌ 目录不存在：${cwd ?? "(未配置 defaultCwd，请 /new <路径>)"}` }));
        const key = chatId;
        await this.#cancelQueued(key, "已新建会话，旧的排队消息不再执行");
        await this.#host.release(key);
        const hosted = await this.#host.bind(key, { cwd });
        this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd });
        return void (await reply({ card: buildCard({ title: "会话已创建", subtitle: "绑定到本单聊", markdown: `项目：\`${basename(cwd)}\`\n已新建会话并绑定到本单聊，直接发消息即可。`, buttons: [{ text: "切换模型", action: "model" }, { text: "/help", action: "help" }] }) }));
      }
      case "sessions":
        // 纯会话列表：跨项目、按会话时间倒序，卡上有搜索框（只搜会话名/首条消息）
        return void (await this.#showSessions(chatId, cmd.keyword, undefined, 0, { replyTo: msg.messageId, patchTo }));
      case "project":
        // 纯项目列表：按组内最新会话排序，卡上有搜索框（只搜项目名/路径）
        return void (await this.#showProjects(chatId, cmd.keyword, 0, { replyTo: msg.messageId, patchTo }));
      case "switch":
        return void (await this.#switch(msg, cmd.target));
      case "rename": {
        const b = this.#bindings.get(chatId);
        if (!b) return void (await reply({ text: "当前没有绑定会话" }));
        const manual = cmd.value?.trim();
        // 带名称 → 手动改名；不带 → 自动生成标题（pi-web「生成标题」同款，
        // 以前的 /name 不带参数会把会话改成「未命名」，是个坑，已改掉）
        if (manual) {
          const { liveSession } = this.#applySessionName(chatId, b.sessionPath, manual);
          return void (await reply({ text: liveSession ? `✅ 已命名：${manual}（已写入会话文件）` : `✅ 已命名：${manual}（会话未激活，仅本地记录；下次打开会话后生效）` }));
        }
        return void (await this.#autoNameSession(chatId));
      }
      case "model":
        return void (await this.#showModelCard(msg, patchTo));
      case "replay":
        return void (await this.#replay(msg, { cursor: undefined }, patchTo));
      case "stop":
        await this.#host.abort(chatId);
        return void (await reply({ text: "⏹ 已停止" }));
      case "unbind":
        return void (await this.#unbind(chatId, { reply }));
      case "unknown":
      default:
        return void (await reply({ text: `未知命令。/help 查看清单` }));
    }
  }

  // ---------------- 改名 / 自动命名 ----------------

  /** 同一单聊的自动命名请求去重（双击按钮/连发 /rename 不重复烧模型） */
  #autoNaming = new Set<string>();

  /**
   * 落盘改名（手动与自动共用）：setSessionName（会话文件 session_info 条目，
   * 会话列表标题读的是它，只写 bindings.json 会导致「命名后列表标题永远不变」）
   * + bindings + 索引就地改这一条。
   * 只改索引不 #rebuildIndex：全量重建实测 5s（1149 个会话），会超出飞书回调 3s 的 ack 预算。
   */
  #applySessionName(chatId: string, sessionPath: string, name: string): { liveSession: boolean } {
    const hosted = this.#host.get(chatId);
    try {
      if (hosted) hosted.session.setSessionName(name);
    } catch (e) {
      this.#log(`setSessionName failed: ${(e as Error).message}`);
    }
    this.#bindings.update(chatId, { name });
    const target = this.#index.find((e) => e.path === sessionPath);
    if (target) {
      target.name = name;
    } else {
      // 回归：/new 刚建的会话还没进索引（索引只在 /home 等命令时刷新），
      // 原地更新会静默空转 → 点「历史」回放标题永远「新会话（未命名）」（实际发生过）。
      // 单文件补录，不做全量重建（1149 个会话要 5s，会拖死回调）：
      // setSessionName 已把 session_info 写进文件，直接解析就能拿到改名后的真实状态。
      const parsed = parseSessionFile(sessionPath);
      if (parsed) {
        parsed.name = name; // 手动改名（会话未激活）时文件里还没有 session_info，直接补上
        this.#index.push(parsed);
        this.#index.sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? ""));
        this.#indexCache.set(sessionPath, { size: parsed.fingerprint.size, mtimeMs: parsed.fingerprint.mtimeMs, entry: parsed });
      }
    }
    return { liveSession: hosted !== undefined };
  }

  /**
   * 自动生成标题（pi-web「生成标题」同款）：读当前会话内容，让会话自己的模型
   * 一次性起标题，落盘后即时生效。会话不在池里时按绑定路径重开（生成标题需要
   * 活会话的模型与消息）。失败时给出可执行的出路（/rename 名称 手动改名）。
   */
  async #autoNameSession(chatId: string): Promise<void> {
    const b = this.#bindings.get(chatId);
    if (!b) return void (await this.#channel.send(chatId, { text: "当前没有绑定会话" }));
    if (this.#autoNaming.has(chatId)) {
      return void (await this.#channel.send(chatId, { text: "标题正在生成中，等这条完成再来" }));
    }
    let hosted = this.#host.get(chatId);
    if (!hosted) {
      try {
        hosted = await this.#host.bind(chatId, { cwd: b.cwd, sessionPath: b.sessionPath });
      } catch (e) {
        return void (await this.#channel.send(chatId, { text: `❌ 打开会话失败：${(e as Error).message}（/sessions 重新打开后再试）` }));
      }
    }
    this.#autoNaming.add(chatId);
    const progress = await this.#channel.send(chatId, {
      card: buildCard({ title: "生成标题", tone: "orange", markdown: "正在阅读会话内容，用当前模型起一个标题…" }),
    });
    const patchResult = async (markdown: string, tone: "green" | "red", note?: string) => {
      const card = buildCard({ title: "生成标题", tone, markdown, ...(note ? { note } : {}) });
      try {
        await this.#channel.updateCard(progress.messageId, card);
      } catch (e) {
        this.#log(`title card patch failed: ${(e as Error).message}`);
        await this.#channel.send(chatId, { card });
      }
    };
    try {
      const { title } = await generateSessionTitle(hosted.session);
      this.#applySessionName(chatId, b.sessionPath, title);
      await patchResult(`✅ **${esc(title)}**\n已写入会话文件，列表标题立即生效。`, "green");
    } catch (e) {
      const msg = (e as Error).message || String(e);
      // 会话还没内容（刚 /new 没对话）：给可执行的出路，不原样抛英文
      const friendly = /usable text/i.test(msg)
        ? "这个会话还没有可用的对话内容。先对话一轮再来，或 `/rename 名称` 手动改名。"
        : msg;
      await patchResult(`❌ 自动命名失败：${esc(friendly)}`, "red", "也可用 `/rename 名称` 手动改名");
    } finally {
      this.#autoNaming.delete(chatId);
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
      const sent = (await this.#channel.send(chatId, { card: buildProcessingCard({ text: "…", stopAction: "stop", title: this.#sessionTitle(chatId) }) } as any)) as any;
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
      case "auto_retry_end": {
        if (!event.success && event.finalError) s.lastError = String(event.finalError);
        return;
      }
      case "message_end": {
        const err = (event as any).message?.errorMessage;
        if (err) s.lastError = String(err);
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
      .updateCard(next.messageId, buildProcessingCard({ text: "…", stopAction: "stop", title: this.#sessionTitle(key), subtitle: this.#streamSubtitle(key, fresh) }))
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
          markdown: "与飞书的长连接已恢复。",
        })
      : buildCard({
          title: "与飞书断开，正在重连",
          tone: "red",
          tags: [{ text: "重连中", color: "red" }],
          markdown: "长连接断开，正在自动重连；期间发的消息会在恢复后重推。",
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
      const card = buildProcessingCard({ text: body, stopAction: "stop", title: this.#sessionTitle(key), subtitle: this.#streamSubtitle(key, s) });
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
    const title = this.#sessionTitle(chatId);
    try {
      await this.#channel.updateCard(
        messageId,
        buildCompletedCard({
          subtitle: title ? `${basename(b!.cwd)} · 已结束` : "已结束",
          markdown: "（这一轮已经结束了，卡片状态没跟上，已修正）\n\n如果还要继续，直接发消息就行。",
          sessionId: b?.sessionPath ?? "",
        }),
      );
    } catch (e) {
      this.#log(`heal card failed: ${(e as Error)?.message}`);
    }
  }

  /**
   * 处理中/已完成卡的副标题：`项目 · 耗时`。
   * 不再带「N 次工具调用」——统计行（消息数/工具数/耗时组成的那种）用户明确说整个都不要，
   * 「0 次工具调用」这种写法更是只剩噪音。
   */
  #streamSubtitle(key: string, s: StreamState): string {
    const cwd = this.#bindings.get(key)?.cwd;
    const project = cwd ? basename(cwd) : "pi";
    const secs = Math.max(0, (this.#now() - s.startedAt) / 1000).toFixed(1);
    return `${project} · ${secs}s`;
  }

  async #finishStream(key: string, s: StreamState, aborted: boolean): Promise<void> {
    if (this.#activeStreams.get(key) !== s) return; // 已被兜底/新轮次取代
    this.#activeStreams.delete(key);
    this.#bindings.update(key, { hadConversation: true });
    const b = this.#bindings.get(key);
    const cut = truncateBytes(s.text, STREAM_BODY_BUDGET_BYTES);
    const truncated = cut.truncated;
    // 没正文时优先把模型的真实错误抛给用户：额度超限/限流/鉴权失败都在这条路上，
    // 以前一律显示「（无文本输出）」，用户完全看不出发生了什么（实际反馈过）。
    const body = truncated ? cut.text : s.text || emptyAnswerText(aborted, s.lastError);
    const title = this.#sessionTitle(key);
    const subtitle = this.#streamSubtitle(key, s);
    // 回答以**原生消息**发出（SDK sendMarkdown = post + md 标签，完整 markdown 渲染，
    // 微信式靠左带头像）；处理中卡就地瘦身为操作卡，不再整卡重复一遍正文。
    try {
      await this.#channel.send(key, { markdown: body });
    } catch (e) {
      // 消息发不出去就退回旧行为：全文填回卡里
      this.#log(`answer message failed, fallback to card: ${(e as Error).message}`);
      try {
        await this.#channel.updateCard(
          s.messageId,
          buildCompletedCard({ title, subtitle, markdown: body, sessionId: b?.sessionPath ?? "", truncated }),
        );
      } catch (e2) {
        this.#log(`finalize card failed: ${(e2 as Error).message}`);
        await this.#channel.send(key, { text: body.slice(0, 4000) });
      }
      return;
    }
    try {
      await this.#channel.updateCard(
        s.messageId,
        buildCompletedCard({ title, subtitle, sessionId: b?.sessionPath ?? "", truncated }),
      );
    } catch (e) {
      this.#log(`finalize card failed: ${(e as Error).message}`);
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
    // 连点去重：同一张卡 + 同一动作 + 同一参数在 CARD_CLICK_DEDUPE_MS 内只做第一次。
    // 客户端对「连续点按同一张卡」自己会弹「操作太频繁了，请稍后再试」（它不等我们响应就拦了），
    // 而每一下到我们这里都是「重算整页回放 + patch 同一张卡」，白烧配额还容易撞 5 QPS 的 230020。
    // 翻到下一页后新卡带的是新的 nextCursor（参数不同），所以正常的连续翻页不会被误杀。
    if (a) {
      const key = `${evt.messageId}|${a}|${JSON.stringify({ ...value, n: undefined })}`;
      const now = this.#now();
      const prev = this.#recentClicks.get(key);
      if (prev !== undefined && now - prev < CARD_CLICK_DEDUPE_MS) return;
      this.#recentClicks.set(key, now);
      if (this.#recentClicks.size > 200) {
        for (const [k, t] of this.#recentClicks) if (now - t > 60_000) this.#recentClicks.delete(k);
      }
    }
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
    // 列表卡搜索框（form 提交）：用户输入只在 raw.action.form_value 里。
    // 走 behaviors 的 a 也会带上 cwd/pkw（翻页/范围），但值以 form_value 为准。
    const submit = this.#readSearchSubmit(evt);
    if (submit) {
      if (submit.kind === "projects") {
        await this.#showProjects(chatId, submit.text || undefined, 0, { patchTo: evt.messageId });
      } else {
        await this.#showSessions(chatId, submit.text || undefined, submit.cwd, 0, { patchTo: evt.messageId, pkw: value.pkw || undefined });
      }
      return;
    }
    switch (a) {
      case "overflow_menu": {
        // 折叠按钮组的选项值形如 "cmd:rename" 这种 cmd:<命令名>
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
        // 翻页/切视图：patch 原卡（不产生新消息，也就不需要滚到底部）
        // 历史/只读查看按钮传 last:1（JSON 往返后是 number，类型标注是 string，用 String 归一）；翻页按钮不带 last 只带 cursor（空串 = 第 1 页）
        await this.#replayTo(chatId, { cursor: value.cur || undefined, sid: value.sid, path: value.path || undefined, last: String(value.last ?? "") === "1" }, undefined, evt.messageId);
        return;
      case "sessions_page": {
        // 会话列表翻页：cwd 空串 = 跨项目视图（/sessions 默认），否则是单项目
        await this.#showSessions(chatId, value.kw || undefined, String(value.cwd ?? "") || undefined, Number(value.page ?? 0), {
          patchTo: evt.messageId,
          // 项目关键词跟着翻页走：否则翻一页再「返回项目」，过滤条件就丢了
          pkw: value.pkw || undefined,
        });
        return;
      }
      case "project_page": {
        // 项目列表翻页 / 搜索 / 清除搜索 / 从会话列表「返回项目」
        await this.#showProjects(chatId, value.kw || undefined, Number(value.page ?? 0), { patchTo: evt.messageId });
        return;
      }
      case "project_enter": {
        // 项目行点击 / 行内「进入」：值形如 p:<cwd>；项目搜索词只用于“返回项目”还原
        const picked = String(value.cwd ?? "");
        if (!picked.startsWith("p:")) return;
        await this.#showSessions(chatId, undefined, picked.slice(2), 0, { patchTo: evt.messageId, pkw: value.kw || undefined });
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
        await this.#channel.send(chatId, { text: n ? `已清空 ${n} 条排队消息。` : "没有排队消息。" });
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

  /** 卡片按钮共用：生成标题直接自动命名（不弹输入框）；带参命令先开 input 对话框，其余直走 /runCommand */
  async #runMenuCommand(chatId: string, messageId: string, op: string, name: string): Promise<void> {
    // 「生成标题」按钮：pi-web 同款自动命名，不再弹「请输入 · 给当前会话命名」对话框。
    // 手动改名走 /rename 名称（文本命令）。
    if (name === "rename") {
      await this.#autoNameSession(chatId);
      return;
    }
    // 「解除绑定」：不能只回一条新消息，被点的这张卡会一直写着「绑定中」（详见 #unbind）
    if (name === "unbind") {
      await this.#unbind(chatId, { cardMessageId: messageId });
      return;
    }
    // 导航类命令就地渲染在被点的那张卡里（用户不用往下滚）；
    // new/switch/stop/help 仍发新消息：它们要么改变会话本身（卡上写的东西会立刻过期），
    // 要么是纯参考信息（把用户正在看的卡替换成清单反而碍事）。
    const inPlace = new Set(["sessions", "project", "model", "replay", "home"]);
    await this.#runCommand(
      { chatId, messageId, senderId: op, content: "/" + name, chatType: "p2p" } as NormalizedMessage,
      { name } as Command,
      inPlace.has(name) ? { patchTo: messageId } : undefined,
    );
  }

  /**
   * 首页卡（/home）：当前会话状态 + 快捷入口 + 最近 5 个项目。
   * 把项目直接铺在下面：一步进项目，不用先点「项目列表」。
   * 项目多时只放前 5 个（卡片组件预算），其余走「项目列表」分页。
   */
  async #showHomeCard(chatId: string, replyTo?: string, patchTo?: string): Promise<void> {
    this.#refreshIndex();
    const projects = orderedProjects(this.#index);
    const boundProject = this.#bindings.get(chatId)?.cwd;
    const rows: ProjectRow[] = projects.slice(0, 5).map(([dir, list]) => ({
      value: `p:${dir}`,
      name: basename(dir) || dir,
      meta: list[0] ? this.#dayLabel(list[0].modified) : "",
      bound: dir === boundProject,
    }));
    const messageId = await this.#sendOrPatch(
      chatId,
      // ⚠ 这里传的是**卡片本体**，包 `{card}` 是 #sendOrPatch 的事。
      // 再套一层就会发成 `{card:{card:…}}`，飞书 400：200621 parse card json err（首页完全没反应）
      buildHomeCard(this.#homeState(chatId), { rows, total: projects.length }),
      { patchTo, replyTo },
    );
    if (messageId) this.#rememberHomeCard(messageId);
  }

  /** 只留最近 200 张首页卡：Set 按插入序迭代，超了就丢最早的那张 */
  #rememberHomeCard(messageId: string): void {
    this.#homeCards.add(messageId);
    if (this.#homeCards.size <= 200) return;
    const oldest = this.#homeCards.values().next().value;
    if (oldest) this.#homeCards.delete(oldest);
  }

  /**
   * 解除绑定：`/unbind` 文本命令与卡片上的「解除绑定 / 解除」按钮共用。
   *
   * 从卡片按钮触发时必须**收拾被点的那张卡**：以前只回一条新消息，卡上还写着「绑定中：xxx」
   * （首页卡）或「在线」（已完成卡）——用户看到的就是「点了解除，却还在绑定中」。
   *  - 首页卡：就地重新渲染首页（状态变「未绑定」、绑定中标签消失，导航按钮还在）；
   *  - 其它卡（已完成卡）：就地改成一张「已解除绑定」终态卡；
   *  - patch 失败（卡太旧/被撤回）退回发新消息，不能因为一个 patch 把结果丢掉。
   */
  async #unbind(chatId: string, target?: { reply?: (input: any) => Promise<unknown>; cardMessageId?: string }): Promise<void> {
    await this.#cancelQueued(chatId, "已解除绑定，排队消息不再执行");
    await this.#host.release(chatId);
    const ok = this.#bindings.delete(chatId);
    const cardMessageId = target?.cardMessageId;
    if (cardMessageId) {
      if (this.#homeCards.has(cardMessageId)) return void (await this.#showHomeCard(chatId, undefined, cardMessageId));
      const card = buildCard({
        title: ok ? "已解除绑定" : "当前没有绑定会话",
        tone: "grey",
        markdown: ok ? "这个会话已从本单聊解绑。" : "本单聊本来就没有绑定会话。",
        buttons: [{ text: "打开首页", action: "cmd", args: { name: "home" } }],
      });
      try {
        await this.#channel.updateCard(cardMessageId, card);
        return;
      } catch (e) {
        this.#log(`unbind card patch failed: ${(e as Error)?.message}`);
        return void (await this.#channel.send(chatId, { card }));
      }
    }
    return void (await target?.reply?.({ text: ok ? "✅ 已解除绑定" : "当前没有绑定会话" }));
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
   * 搜索框提交取词。
   *
   * 为什么不能只看 action.value：form 提交的 `form_value`（用户真正输入的字）被 SDK 的
   * normalizeCardAction 丢了，只能读 `evt.raw.action.form_value`（transport 里开了 includeRawEvent）。
   * input.name 形如 `q:<kind>:<scope>:<nonce>`，kind/scope 让客户端忽略 behaviors 时也能路由。
   */
  #readSearchSubmit(evt: CardActionEvent): { kind: "projects" | "sessions"; cwd?: string; text: string } | undefined {
    const formValue = (evt as any).raw?.action?.form_value as Record<string, unknown> | undefined;
    if (!formValue) return undefined;
    for (const [name, v] of Object.entries(formValue)) {
      const m = /^q:(projects|sessions):([^:]*)/.exec(String(name));
      if (!m) continue;
      const kind = m[1] as "projects" | "sessions";
      return { kind, cwd: kind === "sessions" ? decodeScope(m[2]) : undefined, text: String(v ?? "").trim() };
    }
    return undefined;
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

  /**
   * 会话标题（处理中/完成卡、回答消息不再写死「Pi」）：改名后的绑定名 → 索引名 → 首条消息摘要。
   * 未绑定时返回 undefined，构建器自己兜底。
   */
  #sessionTitle(chatId: string): string | undefined {
    const b = this.#bindings.get(chatId);
    if (!b) return undefined;
    return b.name || displayName(this.#index.find((e) => e.path === b.sessionPath), b.sessionPath);
  }

  /**
   * 发卡或**就地刷新**：翻页/进入/返回这类“同一张卡换个内容”的动作都用 patch 原卡。
   *
   * 为什么不用发新消息：飞书客户端**没有“滚到底部”的 API**，新消息落在一屏之外时
   * 用户得手动往下滚才能看到结果（实际吐槽过）。而 patch 是幂等的替换，内容在用户
   * 当前看的那张卡里直接变——根本不需要滚动，也省得单聊被一串列表卡刷满。
   * patch 失败（卡太旧/被删）时退回发新消息，不能因为一个 patch 丢掉结果。
   */
  /**
   * 所有整卡 patch 的唯一入口：同一条消息距上次 patch < CARD_PATCH_MIN_INTERVAL_MS 时**等**（不是丢）。
   * 飞书单条消息 5 QPS，超限回 230020、卡片静默不更新——用户视角就是「点了没反应」，然后更用力点。
   * 等一等只多花最多 200ms，比静默丢弃强。
   */
  async #patchCard(id: string, card: object): Promise<void> {
    const now = this.#now();
    const since = now - (this.#patchAt.get(id) ?? 0);
    const wait = Math.max(0, CARD_PATCH_MIN_INTERVAL_MS - since);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.#patchAt.set(id, this.#now());
    if (this.#patchAt.size > 200) {
      for (const [k, t] of this.#patchAt) if (now - t > 60_000) this.#patchAt.delete(k);
    }
    await this.#channel.updateCard(id, card);
  }

  async #sendOrPatch(chatId: string, card: object, opts: { patchTo?: string; replyTo?: string }): Promise<string | undefined> {
    // 护栏：卡被多套了一层 `{card}` 时飞书直接 400（200621 parse card json err），
    // 命令看上去就“没任何反应”。别静默失败，也别把请求打出去。
    if ((card as any)?.card && !(card as any).schema) {
      this.#log("card payload nested twice ({card:{card}}): 已自动拆一层，请查调用方");
      card = (card as any).card;
    }
    if (opts.patchTo) {
      try {
        await this.#patchCard(opts.patchTo, card);
        // 这张卡已经不是首页了（被导航卡覆盖）：从首页卡登记表里抹掉。
        // 不抹的话，用户在这张卡上点「解除绑定」时会被当成首页卡重渲染成首页（#unbind 按这个集合分支）。
        // #showHomeCard 自己也是走这个方法，它随后会 #rememberHomeCard 重新登记，顺序安全。
        this.#homeCards.delete(opts.patchTo);
        return opts.patchTo;
      } catch (e) {
        // 回落发新消息可以，但必须留痕：新消息落在视口下方，用户看到的就是「点了没反应 + 内容跑到下面」。
        // 带 card 标题与 messageId，出问题时能对上是哪张卡、为什么 patch 不了（超 14 天 / 被撤回 / 无权限）。
        const title = (card as any)?.header?.title?.content ?? "(无标题)";
        this.#log(`patch card failed, fallback to send new message: messageId=${opts.patchTo} title=${title} err=${(e as Error)?.message}`);
      }
    }
    const sent = await this.#channel.send(chatId, { card } as any, opts.replyTo ? { replyTo: opts.replyTo } : undefined);
    return (sent as any)?.messageId;
  }

  /**
   * 项目列表（/project）：**独立的一层**，不再挂在一级会话列表下面。
   * 排序 = 项目内最新会话的 mtime 倒序（orderedProjects 已排好）。
   * 搜索只搜项目名/路径（filterProjects）——组内会话名不参与命中，那是 /sessions 的字段。
   * 不用 select_static 装项目：本机实测 46 个项目，第三方实现约 50 个选项即失败。
   */
  async #showProjects(chatId: string, kw: string | undefined, page: number, opts: { replyTo?: string; patchTo?: string } = {}): Promise<void> {
    // 进入列表先刷新索引：项目卡/会话卡都是就地 patch，拿的是旧索引就会一直显示旧名字
    // （pi-web 改名后“从项目进到会话列表还是旧名”就是这么来的）
    this.#refreshIndex();
    const boundProject = this.#bindings.get(chatId)?.cwd;
    const matched = filterProjects(orderedProjects(this.#index), kw);
    const rows: ProjectRow[] = matched.map(([dir, list]) => ({
      value: `p:${dir}`,
      name: basename(dir) || dir,
      meta: list[0] ? this.#dayLabel(list[0].modified) : "",
      bound: dir === boundProject,
    }));
    const pages = Math.max(1, Math.ceil(rows.length / LIST_PAGE_SIZE));
    const slice = rows.slice(page * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE + LIST_PAGE_SIZE);
    await this.#sendOrPatch(
      chatId,
      trimToComponentBudget(buildProjectListCard({
        rows: slice,
        page,
        pages,
        totalProjects: rows.length,
        keyword: kw,
        bindingName: this.#bindingLabel(chatId),
      })),
      opts,
    );
  }

  /**
   * 会话列表：`/sessions` 默认是**跨项目**视图（按会话时间倒序）；从 /project 进来则框在单项目内。
   * 搜索只搜会话名 / 首条消息（searchIndex），作用域 = 当前列表范围：
   * 单项目里搜就在这个项目里搜，跨项目视图里搜就是全项目搜。
   * 命中 0 条不再发一条文本（那样会把搜索框弄丢）：卡里换成一行说明 + 输入框保位。
   */
  async #showSessions(
    chatId: string,
    kw: string | undefined,
    cwd: string | undefined,
    page: number,
    opts: { replyTo?: string; patchTo?: string; pkw?: string } = {},
  ): Promise<void> {
    // 会话名/时间都来自索引：点「进入」是就地 patch，不刷新就会把改名前的旧标题留在卡上
    this.#refreshIndex();
    const all = cwd ? listByCwd(this.#index, cwd) : this.#index;
    const q = kw ? parseSearchQuery(kw) : undefined;
    const hits = q ? searchIndex(all, q).map((h) => h.entry) : all;
    // 会话列表固定 LIST_PAGE_SIZE 行/页：一屏看完，剩下的翻页
    const slice = hits.slice(page * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE + LIST_PAGE_SIZE);
    const current = this.#bindings.get(chatId)?.sessionPath;

    // 单行紧凑模式：只留「标题 + 时间」。条数/分支/压缩数不进列表——
    // 要细节点进历史看。不做时间分段（今天/昨天/本周），时间已经在每行 meta 里。
    const rows: ResumeRow[] = slice.map((e) => ({
      id: e.id,
      path: e.path,
      // || 而不是 ??：firstMessage 为空串时也要兜底（否则列表出现空白标题）
      title: e.name || (e.firstMessage ? e.firstMessage.slice(0, 30) : "（未命名）"),
      meta: [
        this.#dayLabel(e.modified),
        // 不再写「绑定中」：行右侧已经有这个标签，meta 里再写一遍就是同一句话说两遍
        // 项目名只在跨项目视图里显示（单项目列表里每行都一样，纯噪音）
        cwd ? "" : basename(e.cwd),
      ]
        .filter(Boolean)
        .join(" · "),
      bound: e.path === current,
    }));
    const pages = Math.max(1, Math.ceil(hits.length / LIST_PAGE_SIZE));
    // 跨项目视图没有项目名可写：留空让卡片省掉副标题（不写「全部项目的最新会话」这类同义反复）
    const projectLabel = cwd ? basename(cwd) || "当前项目" : "";

    await this.#sendOrPatch(
      chatId,
      trimToComponentBudget(buildResumeCard({
        projectLabel,
        cwd,
        rows,
        page,
        pages,
        keyword: kw,
        pkw: opts.pkw,
        bindingName: this.#bindingLabel(chatId),
      })),
      { patchTo: opts.patchTo, replyTo: opts.replyTo },
    );
  }

  /**
   * 按名字切会话（支持部分匹配）。
   * 号型 `#3` 已删除：它指的是「最近一次渲染的那一页列表里的第 3 条」——页内序号，
   * 翻页就换一组、换项目又从 1 开始，与用户心里的「第 3 个会话」根本不是一回事。
   * 列表行本来就能直接点，文字切换只留名字这一种写法。
   */
  async #switch(msg: NormalizedMessage, target: string): Promise<void> {
    if (!target) {
      return void (await this.#channel.send(msg.chatId, { text: "用法：`/switch 名称`（支持部分匹配，也可以直接在 /sessions 列表里点）" }, { replyTo: msg.messageId }));
    }
    const hit = this.#index.find((e) => e.name === target) ?? this.#index.find((e) => (e.name ?? e.firstMessage).includes(target));
    if (!hit) return void (await this.#channel.send(msg.chatId, { text: `没找到「${target}」。发 /sessions 从列表里点，或 /switch 换一个关键词` }, { replyTo: msg.messageId }));
    await this.#openSession(msg.chatId, hit.path, msg.messageId);
  }

  async #openSession(chatId: string, path: string, replyTo?: string, force = false, opts: { autoReplay?: boolean } = {}): Promise<void> {
    const entry = this.#index.find((e) => e.path === path);
    if (!entry) return void (await this.#channel.send(chatId, { text: "会话不在索引中（可能刚被删除）" }, replyTo ? { replyTo } : undefined));
    await this.#cancelQueued(chatId, "已切换会话，排队消息不再执行");
    await this.#host.release(chatId);
    try {
      const hosted = await this.#host.bind(chatId, { cwd: entry.cwd, sessionPath: entry.path, force });
      this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd: entry.cwd, name: entry.name, hadConversation: true });
      // 「继续」直接看最新对话：回放最后一页（微信式气泡），不再发「已切换」中间卡。
      // fork 流程传 autoReplay:false —— 它有自己的「已定位」结果卡。
      if (opts.autoReplay !== false) {
        // 这张回放卡升级为直播卡的起点：外部写入时镜像直接 patch 它
        const messageId = await this.#replayTo(chatId, { sid: entry.id, path: entry.path, last: true }, replyTo);
        if (messageId) this.#markLiveCard(chatId, messageId, entry.path);
      }
    } catch (e) {
      const msg = (e as Error).message;
      // 被占用也不再给中间占用卡（用户明确说过：点「继续」就该直接看到最新对话）——
      // 直接只读展示最新一页，接管入口挂在同一张卡上。
      // 发消息路径的占用卡保留：那是写尝试，需要暂存/重发 UI。
      const owned = this.#host.ownershipOf(entry.path);
      if (owned) {
        // 占用不再是「冲突」：切换绑定天然带强制接管（会话文件单写者，绑上去 = 换写者，
        // 那边下次写入前会走同一套指纹 resync）。
        // 卡底不再写「当前只读展示：正被 xxx(pid) 使用…」——用户明说那是废话：
        // 卡上已经有「切换绑定」按钮，谁在占用不影响他要做的事。
        return void (await this.#replayTo(chatId, { sid: entry.id, path: entry.path, last: true }, replyTo, undefined));
      }
      await this.#channel.send(chatId, { text: `❌ ${msg}` }, replyTo ? { replyTo } : undefined);
    }
  }

  /**
   * 把卡片回传的 `sid` 解析成会话文件路径。
   * `sid` 有两种来源：列表行/占用卡传的是**索引 id**，而完成卡/截断卡历史上塞的是**文件路径**。
   * 以前的代码一律按 id 查索引，路径自然查不到 → 点「历史」永远回「会话不存在或尚未落盘」。
   * 现在两种都认（含 "/" 就当日志路径），再退回当前绑定。
   */
  #resolveSid(chatId: string, sid?: string): string | undefined {
    if (sid) {
      if (sid.includes("/")) return sid;
      const hit = this.#index.find((e) => e.id === sid)?.path;
      if (hit) return hit;
    }
    return this.#bindings.get(chatId)?.sessionPath;
  }

  async #replay(msg: NormalizedMessage, opts: { cursor?: string; sid?: string }, patchTo?: string): Promise<void> {
    const path = this.#resolveSid(msg.chatId, opts.sid);
    if (!path || !existsSync(path)) {
      const bound = this.#bindings.get(msg.chatId);
      const why = bound
        ? "这个会话还没有产生内容（pi 要等第一次对话后才把会话写盘），先发一条消息再回放"
        : "当前没有绑定会话：/new 新建，或 /sessions 从列表里选一个";
      return void (await this.#channel.send(msg.chatId, { text: why }, { replyTo: msg.messageId }));
    }
    // /replay 也默认看最新一页：老内容用顶部「上一页」往回翻（用户定案：进去就该是最新的）
    await this.#replayTo(msg.chatId, { ...opts, path, last: true }, msg.messageId, patchTo);
  }

  async #replayTo(chatId: string, opts: { cursor?: string; sid?: string; path?: string; last?: boolean; live?: boolean }, replyTo?: string, patchTo?: string): Promise<string | undefined> {
    // 列表/回放都用索引：先刷一遍（带缓存+节流），避免刚建的会话查不到标题/项目（实际踩过）
    this.#refreshIndex();
    const path = opts.path ?? this.#resolveSid(chatId, opts.sid);
    if (!path || !existsSync(path)) {
      await this.#channel.send(chatId, { text: "会话不存在或尚未落盘" }, replyTo ? { replyTo } : undefined);
      return undefined;
    }
    const entries = readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const projection = this.#projectBranch(entries);
    const items = buildReplayDoc({ branchEntries: projection.branch, allEntries: entries, hiddenIds: projection.hidden });
    // 图片：会话里是内联 base64，卡片 markdown 只认本应用上传过的 image_key，
    // 所以先把每张图换成 image_key（同图只传一次，磁盘缓存跨重启）。
    const imagesByHash = new Map<string, { data: string; mimeType: string }>();
    for (const it of items) if (it.image) imagesByHash.set(it.image.hash, { data: it.image.data, mimeType: it.image.mimeType });
    const po = { budgetBytes: REPLAY_PAGE_BUDGET_BYTES, maxItems: REPLAY_PAGE_MAX_ITEMS, maxRows: REPLAY_PAGE_MAX_ROWS };
    // 单条超一页的长回答先拆成多段（带「续」）：不拆就只能截断丢内容，
    // 拆了之后「最后一页」才是真正的最新一小段（一页一屏，飞书不折叠）
    const paged = splitOversizedItems(items, po.budgetBytes, po.maxRows);
    const total = countPages(paged, po);
    let cursor = opts.last ? this.#cursorOfLastPage(paged, po) : opts.cursor;
    if (total === 0) {
      await this.#channel.send(chatId, { text: "（空会话）" }, replyTo ? { replyTo } : undefined);
      return undefined;
    }
    const page = getPage(paged, cursor, po);
    const pageNo = this.#pageNoOf(paged, cursor, po);
    // 只上传本页用到的图（整页都传会白烧配额）
    let pageText = page.text;
    const tokens = findImageTokens(pageText);
    if (tokens.length) pageText = await this.#resolveImages(pageText, tokens, imagesByHash);
    const entry = this.#index.find((e) => e.path === path);
    // 标题就是会话标题：不写「回放」也不露文件名（`2026-12-10T01-06-15-142Z_01a25d7c-…` 是 pi 的存储名，
    // 对用户零信息量）；没有命名时用 displayName 的首条消息摘要兼底
    const title = displayName(entry, path);
    // 微信式气泡：user 右侧蓝底，Pi 左侧通栏。超长页装不下时退回平铺 markdown。
    // 气泡里的图片占位符逐条替换（ImageKeyCache 按 hash 缓存，不会重复上传）。
    const start = decodeCursor(cursor);
    const end = page.nextCursor ? decodeCursor(page.nextCursor) : paged.length;
    const pieces: ReplayPiece[] = paged.slice(start, end).map((it, i) => ({ kind: it.kind, markdown: page.pieces[i] }));
    if (tokens.length) {
      for (const p of pieces) p.markdown = await this.#resolveImages(p.markdown, findImageTokens(p.markdown), imagesByHash);
    }
    const { blocks: bubbleBlocks, overflow } = buildReplayBlocks(pieces);
    // 翻页动线（用户定案）：「上一页」在顶部（往回翻老内容），「下一页」在底部（读完一屏往下看更新内容）；
    // 底部同时放返回列表与额外动作（接管等）。
    const nav: Button[] = [];
    // 第 2 页的上一页 cursor 是 undefined（第 1 页从 0 开始）：不能用 prev!==undefined 判断，否则第 2 页回不去第 1 页
    const prev = this.#cursorOfPage(paged, pageNo - 2, po);
    if (pageNo > 1) nav.push({ text: "上一页", action: "replay", args: { sid: opts.sid ?? "", path, cur: prev ?? "" } });
    // 回上一级（该项目的会话列表）；没有 cwd 时退回项目列表
    const cwd = entry?.cwd;
    const bottom: Button[] = [];
    if (page.hasNext) bottom.push({ text: "下一页", action: "replay", args: { sid: opts.sid ?? "", path, cur: page.nextCursor ?? "" } });
    bottom.push(
      cwd
        ? { text: "返回列表", action: "sessions_page", args: { cwd, page: 0, kw: "" } }
        : { text: "返回项目", action: "project_page", args: { page: 0, kw: "" } },
    );
    // 翻页走 patch：「切换绑定」这类按钮随每一页重新算（看的是哪个会话、绑定的是哪个）
    // 「切换绑定」：看的是 A 会话、绑定的是 B → 一键切过去。**所有会话都能切**：
    // 目标被别的运行时占用时自动强制接管（force 对空闲会话无副作用），不在按钮层区分占用/空闲；
    // 已在看当前绑定会话 → 不重复给。
    const isBound = path === this.#bindings.get(chatId)?.sessionPath;
    if (!isBound) bottom.push({ text: "切换绑定", action: "open", args: { path, force: "1" } });
    // 卡底只留页码：以前还跟一行「占用/已切换」说明（「已切换到这个会话，直接发消息即可继续」
    // 「当前只读展示：正被 pi-web(pid) 使用」），用户明说那是废话——能做的事卡上都有按钮。
    const note = `第 ${pageNo} / ${total} 页`;
    // 直播状态：那边（终端 / pi-web）还在输出时挂「运行中」标签，静默后的终态渲染自动摘掉。
    // 用 header 标签而不是卡底小字：状态是「一眼看到的东西」，不是要读的一句话。
    const tags = opts.live ? [{ text: "运行中", color: "blue" as const }] : undefined;
    // 气泡装不下（组件/字节超预算）→ 平铺 markdown（保留 👤/🤖 标签，身份靠文字）
    const card = overflow
      ? buildReplayCard({ title, nav, markdown: pageText, buttons: bottom, note, tags })
      : buildReplayCard({ title, nav, blocks: bubbleBlocks, buttons: bottom, note, tags });
    // 翻页/切视图 patch 原卡；发卡失败不能只写日志（用户看到的就是「点了没反应」）。
    // 返回实际落地的 messageId：实时镜像靠它持续 patch 同一张直播卡。
    try {
      return await this.#sendOrPatch(chatId, card, { patchTo, replyTo });
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      this.#log(`replay send failed: ${msg}`);
      await this.#channel.send(chatId, { text: `❌ 回放卡片发送失败：${msg}` }, replyTo ? { replyTo } : undefined);
      return undefined;
    }
  }

  /** 启动时把落盘的直播卡登记装回 SessionMirror（只装「登记的会话 == 当前绑定会话」那些） */
  #restoreLiveCards(): void {
    for (const [chatId, binding] of Object.entries(this.#bindings.all())) {
      const messageId = this.#mirrorCards.get(chatId, binding.sessionPath);
      if (messageId) this.#mirror.markCard(chatId, messageId, binding.sessionPath);
    }
  }

  /** 登记直播卡：内存（SessionMirror）+ 磁盘（重启后仍 patch 同一张卡） */
  #markLiveCard(chatId: string, messageId: string, path: string): void {
    this.#mirror.markCard(chatId, messageId, path);
    this.#mirrorCards.set(chatId, path, messageId);
  }

  // ---------------- 外部会话实时镜像（方案 A） ----------------

  /**
   * 每 MIRROR_TICK_MS 扫一遍「有绑定单聊」的会话文件：外部（终端 pi / pi-web）写入 →
   * 节流 patch 一张直播卡（最新一页，微信式气泡，只读）。
   * 决策在 SessionMirror（纯函数可测）；排除自激：自己流式时让位、指纹 match 吸收。
   */
  #mirrorTick(): void {
    const bindings = this.#bindings.all();
    this.#mirror.prune(new Set(Object.keys(bindings)));
    for (const [chatId, binding] of Object.entries(bindings)) {
      try {
        const hosted = this.#host.get(chatId);
        const hostedStreaming = hosted?.session.isStreaming ?? false;
        const fpCheck = hosted ? this.#fingerprints.check(binding.sessionPath) : undefined;
        let stat: { size: number; mtimeMs: number } | undefined;
        try {
          const st = statSync(binding.sessionPath);
          stat = { size: st.size, mtimeMs: st.mtimeMs };
        } catch {}
        const decision = this.#mirror.reconcile(chatId, binding.sessionPath, { hostedStreaming, fpCheck, stat });
        if (decision.action !== "render") continue;
        // live = 那边还在输出（mtime 距今 < 3s）：卡上挂「运行中」标签，静默后的终态渲染自己摘掉。
        // 不写文字说明（用户定案：不要小字），状态用 header 标签表达。
        void this.#replayTo(chatId, { last: true, live: decision.live }, undefined, decision.cardMessageId)
          .then((messageId) => {
            if (messageId) this.#markLiveCard(chatId, messageId, binding.sessionPath);
          })
          .catch((e) => this.#log(`mirror render failed: ${(e as Error)?.message}`));
      } catch (e) {
        this.#log(`mirror tick error: ${(e as Error)?.message}`);
      }
    }
  }

  /** 把 markdown 里的图片占位符换成飞书 image_key；上传失败降级成文字 */
  async #resolveImages(text: string, tokens: string[], images: Map<string, { data: string; mimeType: string }>): Promise<string> {
    let out = text;
    for (const hash of tokens) {
      const img = images.get(hash);
      const key = img ? await this.#images.upload(img.data, img.mimeType).catch(() => undefined) : undefined;
      out = out.split(`__pi_img_${hash}__`).join(key ? `![图片](${key})` : "\\[图片上传失败\\]");
    }
    return out;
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
    // 回归：prev 指针在推进前记录，返回的是**倒数第二页**——「历史」按钮永远落在前一页（实际踩过）
    let cursor: string | undefined;
    for (;;) {
      const p = getPage(items, cursor, po);
      if (!p.hasNext) return cursor;
      cursor = p.nextCursor;
    }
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

  async #showModelCard(msg: NormalizedMessage, patchTo?: string): Promise<void> {
    await this.#showModelCardTo(msg.chatId, msg.messageId, patchTo);
  }

  async #showModelCardTo(chatId: string, replyTo?: string, patchTo?: string): Promise<void> {
    await this.#sendOrPatch(chatId, await this.#modelCard(chatId), { patchTo, replyTo });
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
