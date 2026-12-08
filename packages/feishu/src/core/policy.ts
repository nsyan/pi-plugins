/**
 * 鉴权策略（zxsctxx 语义 + 2026-12-07 二次复核定案，见设计文档 P0 #1/#8、§7.2.8）：
 * - ownerOpenId 恰一个：owner-only 卡（trust/模型/确认框）只认他；provisioning 例外以此判空
 * - allowedOpenIds：发消息/回放权限，可手改追加
 * - 两者皆空 = 拒绝所有人（含卡片回调）；唯一例外是 provisioning 期的 6 位绑定码
 * 本模块纯数据，不碰文件/网络（AGENTS.md core 边界）；持久化由 runtime 层做。
 */
import { randomInt } from "node:crypto";
import type { BindCodeConfig, FeishuConfig } from "./config.js";

export type Decision = "allow" | "reject" | "verify-bind";

export interface InboundInput {
  senderOpenId: string;
  /** 文本消息内容（卡片回调无） */
  text?: string;
  isCardCallback?: boolean;
}

export interface InboundResult {
  decision: Decision;
  /** reject 时提示卡带上对方 open_id，方便 owner 手动加名单 */
  senderOpenId: string;
  reason?: string;
}

const CODE_RE = /^\d{6}$/;

export class Policy {
  #cfg: FeishuConfig;
  #bind: BindState;

  constructor(cfg: FeishuConfig, bind: BindState = new BindState(cfg.bindCode)) {
    this.#cfg = cfg;
    this.#bind = bind;
  }

  get ownerOpenId(): string {
    return this.#cfg.ownerOpenId;
  }

  get allowedOpenIds(): string[] {
    return this.#cfg.allowedOpenIds;
  }

  get bindState(): BindState {
    return this.#bind;
  }

  /** provisioning 阶段：owner 尚未绑定 */
  get provisioning(): boolean {
    return !this.#cfg.ownerOpenId;
  }

  /** setup CLI 侧生成新绑定码（终端打印，不进飞书） */
  issueBindCode(now = Date.now()): { code: string; expiresAt: number } {
    return this.#bind.issue(now);
  }

  /** provisioning：校验 6 位码；成功后调用方负责把 open_id 写入 ownerOpenId 并持久化 */
  verifyBindCode(input: { senderOpenId: string; text: string; now?: number }): { ok: boolean; reason?: string } {
    if (!this.provisioning) return { ok: false, reason: "owner 已绑定" };
    return this.#bind.verify(input.senderOpenId, input.text.trim(), input.now ?? Date.now());
  }

  checkInbound(input: InboundInput): InboundResult {
    const { senderOpenId } = input;
    if (this.provisioning) {
      if (!input.isCardCallback && input.text && CODE_RE.test(input.text.trim())) {
        return { decision: "verify-bind", senderOpenId };
      }
      return { decision: "reject", senderOpenId, reason: "provisioning: 只响应 6 位绑定码" };
    }
    if (senderOpenId === this.#cfg.ownerOpenId) return { decision: "allow", senderOpenId };
    if (this.#cfg.allowedOpenIds.includes(senderOpenId)) return { decision: "allow", senderOpenId };
    return { decision: "reject", senderOpenId, reason: "not in allowlist" };
  }

  /** owner-only 卡：trust、模型/思考、所有确认对话框（P0-A） */
  checkOwnerOnly(operatorOpenId: string): boolean {
    return !this.provisioning && operatorOpenId === this.ownerOpenId;
  }

  /** 普通卡片回调：owner 或 allowlist 成员 */
  checkCardCallback(operatorOpenId: string): boolean {
    if (this.provisioning) return false;
    return operatorOpenId === this.ownerOpenId || this.#cfg.allowedOpenIds.includes(operatorOpenId);
  }
}

export interface BindCodeState {
  value: string;
  expiresAt: number;
  failsByUser: [string, number][];
  lockedUsers: string[];
  totalFails: number;
}

/**
 * 绑定码状态机：ttl 分钟过期；按 open_id 错 N 次锁该用户；全局错 M 次作废该码（次数可配，见 config.bindCode）。
 * 一次只存在一个有效码（setup 重复生成即覆盖）。
 */
export class BindState {
  #cfg: BindCodeConfig;
  #now: () => number;
  #code?: {
    value: string;
    expiresAt: number;
    failsByUser: Map<string, number>;
    lockedUsers: Set<string>;
    totalFails: number;
  };

  constructor(cfg: BindCodeConfig, now: () => number = () => Date.now()) {
    this.#cfg = cfg;
    this.#now = now;
  }

  issue(now = this.#now()): { code: string; expiresAt: number } {
    // crypto 而不是 Math.random：6 位码是唯一的准入凭据，PRNG 可预测等于没有熵。
    const value = String(randomInt(100000, 1000000));
    const expiresAt = now + this.#cfg.ttlMinutes * 60_000;
    this.#code = { value, expiresAt, failsByUser: new Map(), lockedUsers: new Set(), totalFails: 0 };
    return { code: value, expiresAt };
  }

  /** 持久化（setup 生成 → daemon 读取；码在终端打印，飞书侧只校验） */
  toJSON(): BindCodeState | undefined {
    const c = this.#code;
    if (!c) return undefined;
    return { value: c.value, expiresAt: c.expiresAt, failsByUser: [...c.failsByUser.entries()], lockedUsers: [...c.lockedUsers], totalFails: c.totalFails };
  }

  static fromJSON(state: BindCodeState | undefined, cfg: BindCodeConfig, now: () => number = () => Date.now()): BindState {
    const b = new BindState(cfg, now);
    if (state && typeof state.value === "string" && typeof state.expiresAt === "number") {
      b.#code = {
        value: state.value,
        expiresAt: state.expiresAt,
        failsByUser: new Map(state.failsByUser ?? []),
        lockedUsers: new Set(state.lockedUsers ?? []),
        totalFails: state.totalFails ?? 0,
      };
    }
    return b;
  }

  verify(senderOpenId: string, code: string, now = this.#now()): { ok: boolean; reason?: string } {
    const c = this.#code;
    if (!c) return { ok: false, reason: "无进行中的绑定码（先在终端运行 pi-feishu setup 生成）" };
    if (now > c.expiresAt) {
      this.#code = undefined;
      return { ok: false, reason: "绑定码已过期，请在终端重新生成" };
    }
    if (c.lockedUsers.has(senderOpenId)) return { ok: false, reason: "该账号错误次数过多，已拒绝" };
    if (code !== c.value) {
      const fails = (c.failsByUser.get(senderOpenId) ?? 0) + 1;
      c.failsByUser.set(senderOpenId, fails);
      c.totalFails += 1;
      if (c.totalFails >= this.#cfg.maxAttemptsGlobal) {
        this.#code = undefined;
        return { ok: false, reason: "错误次数过多，绑定码已作废，请在终端重新生成" };
      }
      if (fails >= this.#cfg.maxAttemptsPerUser) c.lockedUsers.add(senderOpenId);
      return { ok: false, reason: "绑定码错误" };
    }
    this.#code = undefined;
    return { ok: true };
  }
}
