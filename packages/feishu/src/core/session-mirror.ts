/**
 * 外部会话实时镜像（方案 A）——**纯决策模块**：每个有绑定单聊的会话文件被外部
 * （终端 pi / pi-web）写入时，决定「要不要把最新一页推到飞书」。
 * 文件读取与卡片渲染在 runtime（复用 #replayTo 气泡管线），本模块只管状态与节流。
 *
 * 为什么轮询 stat 而不是 fs.watch：绑定的会话文件只有个位数，每 tick 一次 stat 成本
 * 可忽略；watch 在文件被删重建 / 编辑器原子替换时有事件丢失问题，轮询用 mtime+size
 * 双校验没有这个坑。
 *
 * 排除自激的三道闸（ signals 由 runtime 提供）：
 *  ① daemon 正在流式输出该会话 → 原生处理中卡负责，镜像让位；
 *  ② daemon host 但指纹 match → 变化来自自己的写入（settle 已推进基线）→ 吸收不镜像；
 *  ③ 一个聊天只 patch 一张直播卡（cardMessageId），不刷屏。
 */
import { MIRROR_ACTIVE_MS, MIRROR_PATCH_MIN_MS } from "./constants.js";

export interface MirrorStat {
  size: number;
  mtimeMs: number;
}

export interface MirrorSignals {
  /** daemon 正在流式输出该会话（原生卡接管） */
  hostedStreaming: boolean;
  /** 仅 hosted 时提供：会话文件指纹相对基线的状态 */
  fpCheck?: "match" | "changed" | "unknown";
  /** 当前文件 stat；读不到（被删/正在替换）为 undefined */
  stat?: MirrorStat;
}

interface MirrorChatState {
  path: string;
  lastSize: number;
  lastMtimeMs: number;
  lastRenderAt?: number;
  /** 渲染被节流跳过：等节流窗口过了补一次（合并连续变更） */
  pending?: boolean;
  /** 最后一次渲染时 mtime 仍新鲜（提示是「输出中」）：静默后补一次「已更新」终态 */
  activeShown?: boolean;
  cardMessageId?: string;
}

export type MirrorDecision =
  | {
      action: "render";
      cardMessageId?: string;
      /** 那边还在输出（mtime 距今 < MIRROR_ACTIVE_MS）：卡上要挂「运行中」状态，
       *  静默后的那一次终态渲染是 false —— 状态自己消失 */
      live: boolean;
    }
  | { action: "none" };

export class SessionMirror {
  #chats = new Map<string, MirrorChatState>();
  #now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? (() => Date.now());
  }

  /** 绑定已解除的聊天停止镜像 */
  prune(keep: Set<string>): void {
    for (const chatId of this.#chats.keys()) if (!keep.has(chatId)) this.#chats.delete(chatId);
  }

  /** 记录直播卡；镜像状态还没建（绑定后还没 tick 过）时用 path 兜底建一个，外部写入时直接 patch 这张卡 */
  markCard(chatId: string, messageId: string, path?: string): void {
    let s = this.#chats.get(chatId);
    if (!s) {
      if (!path) return;
      s = { path, lastSize: -1, lastMtimeMs: -1 };
      this.#chats.set(chatId, s);
    }
    s.cardMessageId = messageId;
  }

  cardMessageId(chatId: string): string | undefined {
    return this.#chats.get(chatId)?.cardMessageId;
  }

  /**
   * 每 tick 对一个聊天判定一次。换绑/首见只建基线不渲染（daemon 启动不给每个绑定推卡）；
   * 文件变化 → 节流渲染；「输出中」静默后 → 补一次「已更新」终态。
   */
  reconcile(chatId: string, path: string, signals: MirrorSignals): MirrorDecision {
    let s = this.#chats.get(chatId);
    if (!s || s.path !== path) {
      const stat = signals.stat;
      s = stat
        ? { path, lastSize: stat.size, lastMtimeMs: stat.mtimeMs }
        : { path, lastSize: -1, lastMtimeMs: -1 };
      this.#chats.set(chatId, s);
      return { action: "none" };
    }
    if (signals.hostedStreaming) return { action: "none" }; // 原生流式接管，镜像让位
    const stat = signals.stat;
    if (!stat) return { action: "none" }; // 文件暂时读不到：保持现状，等下个 tick
    const changed = stat.size !== s.lastSize || stat.mtimeMs !== s.lastMtimeMs;
    const absorb = () => {
      s.lastSize = stat.size;
      s.lastMtimeMs = stat.mtimeMs;
    };
    if (signals.fpCheck === "match" || signals.fpCheck === "unknown") {
      // 变化来自 daemon 自己的写入（settle 已推进基线）或基线尚未建立：吸收，不镜像
      if (changed) absorb();
      return { action: "none" };
    }
    if (changed) {
      absorb();
      if (s.lastRenderAt !== undefined && this.#now() - s.lastRenderAt < MIRROR_PATCH_MIN_MS) {
        s.pending = true;
        return { action: "none" };
      }
      return this.#renderDecision(s, stat);
    }
    // 无变化：有被节流挂起的变更 → 补渲染；「输出中」静默后 → 补一次「已更新」终态
    if (s.pending && this.#now() - (s.lastRenderAt ?? 0) >= MIRROR_PATCH_MIN_MS) {
      s.pending = false;
      return this.#renderDecision(s, stat);
    }
    if (s.activeShown && this.#now() - stat.mtimeMs >= MIRROR_ACTIVE_MS) {
      return this.#renderDecision(s, stat);
    }
    return { action: "none" };
  }

  #renderDecision(s: MirrorChatState, stat: MirrorStat): MirrorDecision {
    s.lastRenderAt = this.#now();
    s.pending = false;
    s.activeShown = this.#now() - stat.mtimeMs < MIRROR_ACTIVE_MS;
    return { action: "render", cardMessageId: s.cardMessageId, live: s.activeShown };
  }
}
