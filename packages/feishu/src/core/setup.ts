/**
 * 绑定/登录流程的状态机（纯逻辑，不碰 UI、不碰网络、不碰文件）。
 *
 * 一条流程 = 六步，任意一步失败都能停在原地重试，不需要从头开始：
 *   credentials → daemon → owner → connect → verify → done
 *
 * 关键约束（设计 §7.2.8 / P0 #1 #8）：
 * - owner 只能由「终端里打印的一次性 6 位码」产生，不存在「给 allowlist 首位发码」；
 * - owner 未绑定时 daemon 只认 6 位码，其余消息静默丢弃 —— 所以终端必须先把码给出来，
 *   用户在飞书里发码这一步没有任何视觉反馈可依赖，向导必须自己确认「收到绑定成功的回执」。
 * - 本模块只描述「当前该问什么」，实际 I/O 由 src/setup/* 完成。
 */
import type { Credentials } from "./credentials.js";
import type { DaemonState } from "./daemon-state.js";
import type { FeishuConfig } from "./config.js";

export type SetupStep = "credentials" | "daemon" | "owner" | "connect" | "verify" | "done";

export const STEP_TITLES: Record<SetupStep, string> = {
  credentials: "① 飞书应用凭据",
  daemon: "② 启动常驻服务",
  owner: "③ 绑定 owner（飞书里发 6 位码）",
  connect: "④ 在飞书里找到机器人",
  verify: "⑤ 验证连接",
  done: "⑥ 完成",
};

export interface SetupSnapshot {
  /** credentials.json 是否有效 */
  hasCredentials: boolean;
  appId?: string;
  daemon: DaemonState;
  /** config.json 的 ownerOpenId */
  ownerOpenId: string;
  /** 绑定码状态（终端生成的那一个） */
  bind?: { code: string; expiresAt: number };
  now?: number;
}

/** 当前应该做哪一步：第一个未满足的条件即当前步 */
export function currentStep(s: SetupSnapshot): SetupStep {
  if (!s.hasCredentials) return "credentials";
  if (s.ownerOpenId) {
    // owner 已绑定：只剩「daemon 在跑」这一件事
    return s.daemon.state === "running" ? "done" : "daemon";
  }
  if (s.daemon.state !== "running") return "daemon";
  if (!s.bind) return "owner";
  const now = s.now ?? Date.now();
  if (now > s.bind.expiresAt) return "owner";
  return "verify";
}

/** 绑定码是否还能用（过期/不存在都算不能用） */
export function bindCodeUsable(bind: SetupSnapshot["bind"], now = Date.now()): boolean {
  return Boolean(bind && now <= bind.expiresAt);
}

/** 绑定码剩余秒数（过期返回 0） */
export function bindCodeRemainingSec(bind: SetupSnapshot["bind"], now = Date.now()): number {
  if (!bind) return 0;
  return Math.max(0, Math.floor((bind.expiresAt - now) / 1000));
}

export interface ChecklistItem {
  label: string;
  ok: boolean;
  detail?: string;
}

/** 面板上那张「还差什么」的清单 */
export function checklist(s: SetupSnapshot): ChecklistItem[] {
  const now = s.now ?? Date.now();
  const items: ChecklistItem[] = [
    {
      label: "飞书应用凭据",
      ok: s.hasCredentials,
      detail: s.appId ? `App ID ${s.appId}` : "缺 credentials.json，需要扫码创建应用或手填 App ID/Secret",
    },
    {
      label: "常驻服务（daemon）",
      ok: s.daemon.state === "running",
      detail:
        s.daemon.state === "running"
          ? `pid=${s.daemon.pid}`
          : s.daemon.state === "stopped"
            ? s.daemon.reason
            : s.daemon.reason,
    },
    {
      label: "owner 绑定",
      ok: Boolean(s.ownerOpenId),
      detail: s.ownerOpenId ? `open_id ${s.ownerOpenId}` : "终端生成 6 位码 → 飞书私聊机器人发送",
    },
  ];
  if (!s.ownerOpenId) {
    items.push({
      label: "绑定码",
      ok: bindCodeUsable(s.bind, now),
      detail: s.bind
        ? now > s.bind.expiresAt
          ? "已过期，需重新生成"
          : `剩余 ${Math.floor((s.bind.expiresAt - now) / 1000)} 秒`
        : "尚未生成",
    });
  }
  return items;
}

/** 绑定码的终端展示（大字号 + 分组，方便照着念/输） */
export function formatBindCode(code: string): string {
  const c = code.replace(/\s/g, "");
  return c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c;
}

/**
 * 绑定成功后要写进 config 的字段（单一真相源，避免 setup 与 daemon 各写一份）。
 * ownerChatId 只有在已知时才覆盖，否则保留原值。
 */
export function ownerPatch(openId: string, chatId?: string): Partial<FeishuConfig> {
  return { ownerOpenId: openId, ...(chatId ? { ownerChatId: chatId } : {}) };
}

/** 凭据是否完整（形状校验，不联网） */
export function credentialsLookValid(c: Credentials | undefined): boolean {
  return Boolean(c && /^cli_[A-Za-z0-9]+$/.test(c.appId) && c.appSecret.length >= 8);
}
