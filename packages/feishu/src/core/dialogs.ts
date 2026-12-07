/**
 * P0-A 对话框状态机（纯数据，可测）：confirm/select/input → 飞书卡片，点选后 resolve。
 * 定案（2026-12-07 二次复核）：
 * - 仅 ownerOpenId 可作答，他人点击拒绝且不影响挂起状态
 * - 超时：confirm → false（按拒绝），select/input → undefined
 * - 幂等：已终态的对话框再 resolve 返回失败，不重复结算
 * - select 校验下标合法；分页（>20 项）由渲染层处理，这里只认全局下标
 * - input 挂起期间，inbound 层可用 pendingInput 把下一条文本当答案
 */
import { randomUUID } from "node:crypto";

export type DialogKind = "confirm" | "select" | "input";

export interface DialogRequest {
  dialogId: string;
  kind: DialogKind;
  title: string;
  /** confirm 的正文 markdown */
  markdown?: string;
  /** select 的选项列表（全局顺序，下标即 value） */
  options?: string[];
  /** input 的提示占位 */
  placeholder?: string;
  ownerOpenId: string;
  createdAt: number;
}

export type DialogValue = boolean | number | string | undefined;

interface Pending {
  req: DialogRequest;
  resolve: (value: DialogValue) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
}

export interface ResolveInput {
  operatorOpenId: string;
  /** confirm: boolean；select: 全局下标；input: 文本 */
  value?: DialogValue;
}

export interface ResolveResult {
  ok: boolean;
  reason?: string;
}

export interface DialogManagerOptions {
  timeoutMs: number;
  /** 渲染层挂钩：新对话框产生时发卡片（发卡失败不影响状态机） */
  onRequest?: (req: DialogRequest) => void;
  /** 超时/结算时挂钩：把卡片置为终态（已超时/已选择） */
  onSettled?: (req: DialogRequest, value: DialogValue, reason: "timeout" | "answered" | "cancelled") => void;
  now?: () => number;
}

export class DialogManager {
  #pending = new Map<string, Pending>();
  #timeoutMs: number;
  #onRequest?: DialogManagerOptions["onRequest"];
  #onSettled?: DialogManagerOptions["onSettled"];
  #now: () => number;

  constructor(opts: DialogManagerOptions) {
    this.#timeoutMs = opts.timeoutMs;
    this.#onRequest = opts.onRequest;
    this.#onSettled = opts.onSettled;
    this.#now = opts.now ?? (() => Date.now());
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  active(dialogId: string): DialogRequest | undefined {
    return this.#pending.get(dialogId)?.req;
  }

  /** input 挂起期间：该 owner 的待输入对话框（inbound 用于「直接回复即作答」） */
  pendingInput(ownerOpenId: string): DialogRequest | undefined {
    for (const p of this.#pending.values()) {
      if (p.req.kind === "input" && p.req.ownerOpenId === ownerOpenId) return p.req;
    }
    return undefined;
  }

  /** 该 owner 最近打开的挂起对话框（任意类型；卡片回调按 dialogId 精确 resolve，这里供探针/轮询用） */
  pendingFor(ownerOpenId: string): DialogRequest | undefined {
    let found: DialogRequest | undefined;
    for (const p of this.#pending.values()) {
      if (p.req.ownerOpenId === ownerOpenId) found = p.req;
    }
    return found;
  }

  open(input: Omit<DialogRequest, "dialogId" | "createdAt"> & { dialogId?: string }): { dialogId: string; promise: Promise<DialogValue> } {
    const dialogId = input.dialogId ?? randomUUID();
    const req: DialogRequest = { ...input, dialogId, createdAt: this.#now() };
    const promise = new Promise<DialogValue>((resolve) => {
      const timer = setTimeout(() => {
        const p = this.#pending.get(dialogId);
        if (!p || p.settled) return;
        p.settled = true;
        this.#pending.delete(dialogId);
        const value = p.req.kind === "confirm" ? false : undefined;
        this.#onSettled?.(p.req, value, "timeout");
        resolve(value);
      }, this.#timeoutMs);
      const p: Pending = { req, resolve, timer, settled: false };
      this.#pending.set(dialogId, p);
    });
    this.#onRequest?.(req);
    return { dialogId, promise };
  }

  /** 点选/作答；非 owner 拒绝；已终态幂等拒绝 */
  resolve(dialogId: string, input: ResolveInput): ResolveResult {
    const p = this.#pending.get(dialogId);
    if (!p) return { ok: false, reason: "对话框不存在或已终态" };
    if (input.operatorOpenId !== p.req.ownerOpenId) return { ok: false, reason: "仅 owner 可操作" };
    const err = this.#validate(p.req, input.value);
    if (err) return { ok: false, reason: err };
    p.settled = true;
    clearTimeout(p.timer);
    this.#pending.delete(dialogId);
    this.#onSettled?.(p.req, input.value, "answered");
    p.resolve(input.value);
    return { ok: true };
  }

  /** 超时前取消（如 /stop、重复弹窗） */
  cancel(dialogId: string, reason = "cancelled"): boolean {
    const p = this.#pending.get(dialogId);
    if (!p) return false;
    p.settled = true;
    clearTimeout(p.timer);
    this.#pending.delete(dialogId);
    const value = p.req.kind === "confirm" ? false : undefined;
    this.#onSettled?.(p.req, value, reason as "cancelled");
    p.resolve(value);
    return true;
  }

  #validate(req: DialogRequest, value: DialogValue): string | undefined {
    if (req.kind === "confirm" && typeof value !== "boolean") return "confirm 需要布尔值";
    if (req.kind === "select") {
      if (typeof value !== "number" || !Number.isInteger(value)) return "select 需要选项下标";
      if (!req.options || value < 0 || value >= req.options.length) return "select 下标越界";
    }
    if (req.kind === "input" && typeof value !== "string") return "input 需要文本";
    return undefined;
  }
}
