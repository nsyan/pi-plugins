/**
 * runtime：daemon 装配与编排（AGENTS.md：index.ts 只做注册，执行逻辑在这里）。
 * 分层：transport(SDK Channel) → inbound(parse) → policy → bindings → sessionHost → cards → outbound。
 * 本文件只做编排与 I/O 边界；所有可测逻辑都在 core/ 与 pi/ 的纯模块里。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expandPath } from "./core/paths.js";
import type { LarkChannel, CardActionEvent, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { BindingStore } from "./core/bindings.js";
import { FEISHU_ACK_BUDGET_MS, REPLAY_PAGE_BUDGET_BYTES, STREAM_BODY_BUDGET_BYTES } from "./core/constants.js";import { loadConfig, saveConfig, type FeishuConfig } from "./core/config.js";
import { DedupeStore } from "./core/dedupe.js";
import { DialogManager } from "./core/dialogs.js";
import { countPages, encodeCursor, decodeCursor, getPage } from "./core/paging.js";
import { BindState, Policy } from "./core/policy.js";
import { loadBindState, saveBindState } from "./core/bind-code.js";
import { buildReplayDoc, type ReplayItem, type ReplayView } from "./core/replay.js";
import { groupByProject, listByCwd, scanSessions, searchIndex, type IndexEntry } from "./core/session-index.js";
import { createTransport } from "./feishu/transport.js";
import { parseInbound, type Command } from "./feishu/inbound.js";
import { buildCard, buildDialogCard, buildFinalCard, buildStreamCard, buildMenuCard, type Button } from "./cards/build.js";
import { SessionHost } from "./pi/session-host.js";
import { OwnershipRegistry } from "./pi/ownership.js";
import { SessionFingerprints } from "./pi/fingerprint.js";
import { createExtensionUIHost } from "./pi/ui-context.js";
import { DEFAULT_AGENT_DIR, defaultTrustLookup } from "./pi/sdk.js";import { exportSessionToHtml } from "./pi/export.js";

interface StreamState {
  messageId: string;
  text: string;
  toolLines: string[];
  lastPush: number;
  pushTimer?: ReturnType<typeof setTimeout>;
  /** agent_settled 后延迟收尾：给 followUp 续跑留窗口（续跑会有新 message_update） */
  settleTimer?: ReturnType<typeof setTimeout>;
  stopped: boolean;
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
export function pathsFromConfigDir(configDir: string): RuntimePaths {
  const agentDir = dirname(dirname(configDir));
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
  /** owner 最近一次私聊的 chat_id：对话框卡（P0-A）只能发到这里 */
  #ownerChatId?: string;
  #abort = new AbortController();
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
      now: this.#now,
    });
    this.#rebuildIndex();
    this.#sweeper = setInterval(() => void this.#host.sweepIdle().then((keys) => keys.length && this.#log(`idle dispose: ${keys.join(",")}`)), 60_000);
    this.#unsubscribe = this.#channel.on({
      message: (msg) => this.#onMessage(msg),
      cardAction: (evt) => this.#onCardAction(evt),
      reject: (evt) => this.#log(`reject ${evt.reason} from ${evt.senderId}`),
      error: (err) => this.#log(`channel error: ${err.message}`),
      reconnecting: () => this.#log("ws reconnecting…"),
      reconnected: () => this.#log("ws reconnected"),
    });
    const { stale, total } = this.#bindings.validate();
    this.#log(`started: bindings=${total} stale=${stale.length} index=${this.#index.length} sessions, owner=${this.#cfg.ownerOpenId ? "bound" : "provisioning"}`);
  }

  async stop(): Promise<void> {
    this.#unsubscribe?.();
    if (this.#sweeper) clearInterval(this.#sweeper);
    await this.#host.shutdown();
    this.#abort.abort();
  }

  // ---------------- 入站消息 ----------------

  #onMessage(msg: NormalizedMessage): void {
    // 3s ack：transport 层已即时 ack；这里全部异步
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

    // 「菜单 / menu / 帮助」：唤出按钮菜单（不打斜杠）
    if (/^(菜单|menu|帮助)$/i.test(msg.content.trim())) {
      await this.#channel.send(msg.chatId, { card: buildMenuCard() }, { replyTo: msg.messageId });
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
        return void (await reply({ card: buildMenuCard() }));
      case "new": {
        const cwd = cmd.path ? expandPath(cmd.path, this.#cfg.defaultCwd) : this.#cfg.defaultCwd;
        if (!cwd || !existsSync(cwd)) return void (await reply({ text: `❌ 目录不存在：${cwd ?? "(未配置 defaultCwd，请 /new <路径>)"}` }));
        const key = chatId;
        await this.#host.release(key);
        const hosted = await this.#host.bind(key, { cwd });
        this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd });
        return void (await reply({ card: buildCard({ title: "会话已创建", subtitle: "绑定到本单聊", markdown: `项目：\`${cwd}\`\n会话：\`${hosted.sessionPath.split("/").pop()}\`（新建）`, buttons: [{ text: "切换模型", action: "model" }, { text: "/help", action: "help" }], note: "默认一个飞书会话 = 一个 Pi 会话。直接发消息开始。" }) }));
      }
      case "resume":
        return void (await this.#showResumeList(msg, cmd.keyword, cmd.scope));
      case "switch":
        return void (await this.#switch(msg, cmd.target));
      case "name": {
        const b = this.#bindings.get(chatId);
        if (!b) return void (await reply({ text: "当前没有绑定会话" }));
        const name = cmd.value ?? "未命名";
        this.#bindings.update(chatId, { name });
        return void (await reply({ text: `✅ 已命名：${name}` }));
      }
      case "model":
        return void (await this.#showModelCard(msg));
      case "browse":
        return void (await this.#browse(msg, { view: cmd.view ?? "chat", cursor: undefined }));
      case "stop":
        await this.#host.abort(chatId);
        return void (await reply({ text: "⏹ 已停止" }));
      case "forget": {
        await this.#host.release(chatId);
        const ok = this.#bindings.delete(chatId);
        return void (await reply({ text: ok ? "✅ 已解除绑定（会话文件未动，/resume 可再次打开）" : "当前没有绑定会话" }));
      }
      case "steer":
        this.#host.steer(chatId, cmd.text);
        return;
      case "export": {
        const b = this.#bindings.get(chatId);
        if (!b || !existsSync(b.sessionPath)) return void (await reply({ text: "当前会话尚未落盘，无内容可导出" }));
        try {
          const html = await exportSessionToHtml(b.sessionPath);
          return void (await reply({ text: `📄 已导出：${html}` })); // 文件消息上传 P1 #11
        } catch (e) {
          return void (await reply({ text: `❌ 导出失败：${(e as Error).message}` }));
        }
      }
      case "unknown":
      default:
        return void (await reply({ text: `未知命令。/help 查看清单` }));
    }
  }

  // ---------------- 对话（流式） ----------------

  #activeStreams = new Map<string, StreamState>();

  async #prompt(msg: NormalizedMessage, text: string): Promise<void> {
    const chatId = msg.chatId;
    let b = this.#bindings.get(chatId);
    if (!b) {
      if (!this.#cfg.defaultCwd) return void (await this.#channel.send(chatId, { text: "当前没有绑定会话。/new <路径> 新建，或 /resume 恢复。" }, { replyTo: msg.messageId }));
      const hosted = await this.#host.bind(chatId, { cwd: this.#cfg.defaultCwd });
      b = this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd: this.#cfg.defaultCwd });
    }
    // 前置检查（指纹/占用）在触发整轮之前——否则要先跑完才能知道被拒
    const pre = this.#host.precheck(chatId);
    if (pre.status === "busy") return void (await this.#sendBusyCard(chatId, pre.reason ?? "会话被占用"));
    if (pre.status === "resynced") {
      await this.#host.resync(chatId);
      return void (await this.#channel.send(chatId, { text: `⚠️ ${pre.reason}` }, { replyTo: msg.messageId }));
    }
    const streaming = this.#host.get(chatId)?.session.isStreaming ?? false;
    let state = this.#activeStreams.get(chatId);
    if (!streaming) {
      // 新一轮：发流式卡并注册状态——必须在 host.prompt() 之前，
      // 因为 session.prompt() await 整轮（_startRun → await agent.prompt），事件都在 await 期间派发
      const sent = (await this.#channel.send(chatId, { card: buildStreamCard({ title: "Pi", initialText: "…", stopAction: "stop" }) } as any)) as any;
      state = { messageId: sent.messageId, text: "", toolLines: [], lastPush: 0, stopped: false };
      this.#activeStreams.set(chatId, state);
    } else if (!state) {
      // 续跑中但状态丢失（daemon 重启等）：最小状态兜底，不重复发卡
      state = { messageId: "", text: "", toolLines: [], lastPush: 0, stopped: false };
      this.#activeStreams.set(chatId, state);
    }
    // 触发整轮（await 到 agent_settled 之后）；流式推进在 #onSessionEvent 里进行
    await this.#host.prompt(chatId, text);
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
          s.toolLines.push(`🔧 ${ev.toolCall.name}`);
        }
        this.#schedulePush(key, s);
        return;
      }
      case "agent_settled": {
        if (s.pushTimer) clearTimeout(s.pushTimer);
        // 延迟收尾：若有 followUp 续跑，1.2s 内会出现新的 message_update → 撤回收尾
        if (s.settleTimer) clearTimeout(s.settleTimer);
        s.settleTimer = setTimeout(() => {
          s.settleTimer = undefined;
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

  #schedulePush(key: string, s: StreamState): void {
    if (s.pushTimer || s.stopped) return;
    const since = this.#now() - s.lastPush;
    const wait = Math.max(0, 150 - since);
    s.pushTimer = setTimeout(() => {
      s.pushTimer = undefined;
      if (s.stopped || !s.messageId) return;
      s.lastPush = this.#now();
      const body = s.text.length > STREAM_BODY_BUDGET_BYTES ? s.text.slice(0, STREAM_BODY_BUDGET_BYTES) : s.text;
      // patch 是整卡替换（im.v1.message.patch → content 全量）——必须发完整卡，否则 header/停止按钮会被冲掉
      const card = buildStreamCard({ title: "Pi", initialText: body, stopAction: "stop" });
      void this.#channel.updateCard(s.messageId, card).catch(() => {});
    }, wait);
  }

  async #finishStream(key: string, s: StreamState, aborted: boolean): Promise<void> {
    if (this.#activeStreams.get(key) !== s) return; // 已被兜底/新轮次取代
    this.#activeStreams.delete(key);
    this.#bindings.update(key, { hadConversation: true });
    const b = this.#bindings.get(key);
    const truncated = s.text.length > STREAM_BODY_BUDGET_BYTES;
    const body = truncated ? s.text.slice(0, STREAM_BODY_BUDGET_BYTES) : s.text || (aborted ? "（已停止）" : "（无文本输出）");
    try {
      await this.#channel.updateCard(s.messageId, buildFinalCard({ title: "Pi", markdown: body, toolLines: s.toolLines, sessionId: b?.sessionPath ?? "", truncated }));
    } catch (e) {
      this.#log(`finalize card failed: ${(e as Error).message}`);
      await this.#channel.send(key, { text: body.slice(0, 4000) });
    }
  }

  // ---------------- 卡片回调 ----------------

  async #onCardAction(evt: CardActionEvent): Promise<void> {
    const op = evt.operator.openId;
    const value = (evt.action.value ?? {}) as Record<string, string>;
    const a = String(value.a ?? "");
    const isOwner = this.#policy.checkOwnerOnly(op);
    if (a.startsWith("dialog_")) {
      if (!isOwner) return void (await this.#channel.send(evt.chatId, { text: "仅 owner 可操作" }));
      const id = String(value.id);
      if (a === "dialog_ok") this.#dialogs.resolve(id, { operatorOpenId: op, value: true });
      else if (a === "dialog_cancel") this.#dialogs.cancel(id);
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
      case "cmd": {
        // /help 卡上的命令按钮
        const name = String(value.name ?? "");
        if (name === "name" || name === "steer") {
          // 带参命令 → input 对话框（owner 直接回复文本即作答）
          const { promise } = this.#dialogs.open({
            kind: "input",
            title: name === "name" ? "给当前会话命名" : "插话内容（作为一条消息发给 Pi）",
            ownerOpenId: op,
          });
          const v = await promise;
          if (typeof v === "string" && v.trim()) {
            const cmd: Command = name === "name" ? { name: "name", value: v.trim() } : { name: "steer", text: v.trim() };
            await this.#runCommand({ chatId, messageId: evt.messageId, senderId: op, content: "", chatType: "p2p" } as NormalizedMessage, cmd);
          }
          return;
        }
        await this.#runCommand({ chatId, messageId: evt.messageId, senderId: op, content: "/" + name, chatType: "p2p" } as NormalizedMessage, { name } as Command);
        return;
      }
      case "stop": {
        const st = this.#activeStreams.get(chatId);
        if (st) {
          st.stopped = true;
          if (st.settleTimer) clearTimeout(st.settleTimer);
          // 兜底：abort 后若 SDK 不再发 agent_settled（如 run 尚未真正开始），5s 后强制收尾
          setTimeout(() => {
            if (this.#activeStreams.get(chatId) === st) void this.#finishStream(chatId, st, true);
          }, 5000);
        }
        await this.#host.abort(chatId);
        return;
      }
      case "help":
        await this.#channel.send(chatId, { card: buildMenuCard() });
        return;
      case "model":
        await this.#showModelCardTo(chatId);
        return;
      case "text":
        await this.#channel.send(chatId, { text: `> ${value.text}` });
        await this.#prompt({ chatId, messageId: value.text ?? "", senderId: op, content: String(value.text ?? ""), chatType: "p2p" } as NormalizedMessage, String(value.text ?? ""));
        return;
      case "browse":
        await this.#browseTo(chatId, { view: (value.view as ReplayView) ?? "chat", cursor: value.cur, sid: value.sid, last: value.last === "1" });
        return;
      case "resume_page":
        await this.#showResumeListTo(chatId, value.kw, value.scope as "current" | "all" | undefined, Number(value.page ?? 0));
        return;
      case "open":
        await this.#openSession(chatId, String(value.path));
        return;
      case "fork": {
        const hosted = this.#host.get(chatId);
        if (hosted) await this.#fork(chatId, hosted.sessionPath, String(value.entry));
        return;
      }
      case "fork_last":
        return;
      case "model_set":
        await this.#setModel(chatId, String(value.model ?? ""), value.level ? String(value.level) : undefined);
        return;
      case "trust_yes":
      case "trust_no":
        return; // P0-D trust 卡：M4 接 trust.json 写入
      default:
        return;
    }
  }

  // ---------------- 列表 / 回放 / 模型 ----------------

  async #showResumeList(msg: NormalizedMessage, keyword?: string, scope?: "current" | "all"): Promise<void> {
    const b = this.#bindings.get(msg.chatId);
    const cwd = b?.cwd ?? this.#cfg.defaultCwd;
    await this.#showResumeListTo(msg.chatId, keyword, scope, 0, cwd, msg.messageId);
  }

  async #showResumeListTo(chatId: string, kw: string | undefined, scope: "current" | "all" | undefined, page: number, cwd?: string, replyTo?: string): Promise<void> {
    cwd = cwd || this.#bindings.get(chatId)?.cwd || this.#cfg.defaultCwd;
    const all = scope === "all" ? this.#index : cwd ? listByCwd(this.#index, cwd) : this.#index;
    const hits = kw ? searchIndex(all, kw).map((h) => h.entry) : all;
    const pageSize = 8;
    const slice = hits.slice(page * pageSize, page * pageSize + pageSize);
    const projects = groupByProject(this.#index);
    const scopeLabel = scope === "all" ? `全部 · ${projects.size} 个项目` : `当前项目 ${cwd?.split("/").pop()} · ${all.length} 个`;
    const rows = slice
      .map((e, i) => `${page * pageSize + i + 1}. **${e.name ?? e.firstMessage.slice(0, 30) ?? "（未命名）"}**${e.path === current ? " · 绑定中" : ""}  \n   ${(e.modified ?? "").slice(5, 10)} · ${e.messageCount} 条${e.branchCount ? ` · ${e.branchCount} 个分支` : ""}${e.compactionCount ? ` · 已压缩 ${e.compactionCount} 次` : ""}`)
      .join("\n\n");
    const pages = Math.max(1, Math.ceil(hits.length / pageSize));
    const current = this.#bindings.get(chatId)?.sessionPath;
    const buttons: Button[] = [];
    for (let i = 0; i < slice.length; i++) {
      const e = slice[i];
      buttons.push({ text: `👁 查看第 ${page * pageSize + i + 1} 条`, action: "browse", args: { sid: e.id, path: e.path } });
      if (e.path !== current) buttons.push({ text: `▶ 绑定第 ${page * pageSize + i + 1} 条`, action: "open", args: { path: e.path }, type: "primary" });
    }
    if (page > 0) buttons.push({ text: "‹ 上一页", action: "resume_page", args: { page: page - 1, kw: kw ?? "", scope: scope ?? "" } });
    if (page < pages - 1) buttons.push({ text: "下一页 ›", action: "resume_page", args: { page: page + 1, kw: kw ?? "", scope: scope ?? "" } });
    if (scope !== "all") buttons.push({ text: "全部项目", action: "resume_page", args: { page: 0, scope: "all", kw: kw ?? "" } });
    this.#bindings.update(chatId, { lastList: slice.map((e) => e.path) });
    const list = rows || "（无匹配会话）";
    await this.#channel.send(chatId, { card: buildCard({ title: "恢复会话", subtitle: scopeLabel, markdown: `${kw ? `关键词：${kw} · ` : ""}${hits.length} 个结果\n\n${list}`, buttons: buttons.slice(0, 40), note: "回复 /resume 关键词 搜索名称/首条/项目路径；「继续」= 绑定并接着聊" }) }, replyTo ? { replyTo } : undefined);
  }

  async #switch(msg: NormalizedMessage, target: string): Promise<void> {
    const b = this.#bindings.get(msg.chatId);
    if (!target) return void (await this.#channel.send(msg.chatId, { text: "用法：/switch 名称 或 /switch #序号（序号来自最近一次 /resume 列表）" }, { replyTo: msg.messageId }));
    const list = b?.lastList ?? [];
    let path: string | undefined;
    const m = /^#(\d+)$/.exec(target);
    if (m) path = list[Number(m[1]) - 1];
    else {
      const hit = this.#index.find((e) => e.name === target) ?? this.#index.find((e) => (e.name ?? e.firstMessage).includes(target));
      path = hit?.path;
    }
    if (!path) return void (await this.#channel.send(msg.chatId, { text: `没找到「${target}」。先 /resume 看列表，或 /switch #序号` }, { replyTo: msg.messageId }));
    await this.#openSession(msg.chatId, path, msg.messageId);
  }

  async #openSession(chatId: string, path: string, replyTo?: string): Promise<void> {
    const entry = this.#index.find((e) => e.path === path);
    if (!entry) return void (await this.#channel.send(chatId, { text: "会话不在索引中（可能刚被删除）" }, replyTo ? { replyTo } : undefined));
    await this.#host.release(chatId);
    try {
      const hosted = await this.#host.bind(chatId, { cwd: entry.cwd, sessionPath: entry.path });
      this.#bindings.set(chatId, { sessionPath: hosted.sessionPath, cwd: entry.cwd, name: entry.name, hadConversation: true });
      await this.#channel.send(chatId, { card: buildCard({ title: "已切换", tone: "green", markdown: `**${entry.name ?? entry.firstMessage.slice(0, 40) ?? "（未命名）"}**\n\`${entry.path.split("/").pop()}\`\n项目：\`${entry.cwd}\`\n\n直接发消息即可继续。`, buttons: [{ text: "查看回放", action: "browse", args: { sid: entry.id } }] }) }, replyTo ? { replyTo } : undefined);
    } catch (e) {
      await this.#channel.send(chatId, { text: `❌ ${(e as Error).message}` }, replyTo ? { replyTo } : undefined);
    }
  }

  async #browse(msg: NormalizedMessage, opts: { view: ReplayView; cursor?: string; sid?: string }): Promise<void> {
    const path = opts.sid ? (this.#index.find((e) => e.id === opts.sid)?.path ?? this.#bindings.get(msg.chatId)?.sessionPath) : this.#bindings.get(msg.chatId)?.sessionPath;
    if (!path || !existsSync(path)) return void (await this.#channel.send(msg.chatId, { text: "当前会话尚未落盘，没有可回放的内容" }, { replyTo: msg.messageId }));
    await this.#browseTo(msg.chatId, { ...opts, path }, msg.messageId);
  }

  async #browseTo(chatId: string, opts: { view: ReplayView; cursor?: string; sid?: string; path?: string; last?: boolean }, replyTo?: string): Promise<void> {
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
    if (prev !== undefined && pageNo > 1) buttons.push({ text: "上一页", action: "browse", args: { sid: opts.sid ?? "", path, cur: prev, view: opts.view } });
    if (page.hasNext) buttons.push({ text: "下一页", action: "browse", args: { sid: opts.sid ?? "", path, cur: page.nextCursor ?? "", view: opts.view }, type: "primary" });
    for (const v of ["chat", "full", "thinking"] as ReplayView[]) {
      if (v !== opts.view) buttons.push({ text: v === "chat" ? "对话" : v === "full" ? "完整" : "思考", action: "browse", args: { path, view: v, cur: cursor ?? "" } });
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
    const hosted = this.#host.get(chatId);
    const available = hosted ? await hosted.services.modelRuntime.getAvailable() : [];
    const models: string[] = available.map((m: any) => `${m.provider}/${m.id}`);
    const cur = hosted?.session.model ? `${hosted.session.model.provider}/${hosted.session.model.id}` : "（未绑定会话）";
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh"];
    const pick = (arr: string[], curIdx: number) => arr.map((v, i) => ({ text: i === curIdx ? `${v} ✓` : v, action: "model_set", args: { model: v }, type: i === curIdx ? ("primary" as const) : ("default" as const) }));
    const buttons = [...pick(models.slice(0, 10), models.indexOf(cur)), ...levels.map((l) => ({ text: l === hosted?.session.thinkingLevel ? `${l} ✓` : l, action: "model_set", args: { level: l }, type: l === hosted?.session.thinkingLevel ? ("primary" as const) : ("default" as const) }))];
    await this.#channel.send(chatId, { card: buildCard({ title: "模型与思考强度", subtitle: `当前：${cur} / ${hosted?.session.thinkingLevel ?? "-"}`, markdown: "切换对下一轮生效；写入会话原生条目，回放显示横幅。", buttons: buttons.slice(0, 20) }) }, replyTo ? { replyTo } : undefined);
  }

  async #setModel(chatId: string, model: string, level?: string): Promise<void> {
    const hosted = this.#host.get(chatId);
    if (!hosted) return void (await this.#channel.send(chatId, { text: "当前没有绑定会话" }));
    try {
      if (model) {
        const [provider, ...rest] = model.split("/");
        const m = hosted.services.modelRuntime.getAvailableSnapshot().find((x: any) => x.provider === provider && x.id === rest.join("/"));
        if (!m) throw new Error(`模型不可用：${model}`);
        await hosted.session.setModel(m);
      }
      if (level) await hosted.session.setThinkingLevel(level as any);
      await this.#channel.send(chatId, { text: `✅ 已切换 ${model || "模型不变"} / ${level ?? hosted.session.thinkingLevel}` });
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

  async #sendBusyCard(chatId: string, reason: string): Promise<void> {
    await this.#channel.send(chatId, {
      card: buildCard({
        title: "会话被占用，未发送",
        tone: "red",
        markdown: `${reason}\n\n在终端 /exit 或切到别的会话；释放后下一条消息自动接管（不排队）。`,
        buttons: [{ text: "只读查看该会话", action: "browse" }],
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

  #rebuildIndex(): void {
    const t0 = this.#now();
    this.#index = scanSessions(this.#paths.sessionsDir).sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? ""));
    this.#log(`index rebuilt: ${this.#index.length} sessions in ${this.#now() - t0}ms`);
  }
}

export function createRuntime(deps: RuntimeDeps): FeishuRuntime {
  return new FeishuRuntime(deps);
}

export { createTransport, dirname };
