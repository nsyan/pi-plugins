/**
 * 绑定码磁盘状态的读写（bind-code.json）。
 *
 * 为什么单独成模块：这是 daemon 与向导/CLI 之间的**唯一契约**，而且有一个
 * 真实踩过的坑——daemon 只在启动时读一次码，导致「先起服务再生成码」这条
 * 最常见的路径永远校验失败（向导第 ② 步起服务、第 ③ 步才发码）。
 * 所以读取必须发生在**每次校验之前**，且两边写同一份格式。
 *
 * 与 Policy/BindState 的分工：本模块只管「磁盘上现在是什么」，
 * 校验/计数/过期判定全在 core/policy.ts（纯状态机，不碰文件）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BindCodeConfig } from "./config.js";
import { BindState } from "./policy.js";

export interface BindCodeFile {
  code: string;
  expiresAt: number;
  failsByUser: Record<string, number>;
  /** 已被锁定的 open_id（错太多次）：以前只存在内存里，daemon 重启就忘 */
  lockedUsers?: string[];
  totalFails: number;
}

export function bindCodePath(configDir: string): string {
  return join(configDir, "bind-code.json");
}

/** 读磁盘上的码；缺失/损坏/字段不全返回 undefined（不抛错） */
export function readBindCodeFile(configDir: string): BindCodeFile | undefined {
  try {
    const raw = JSON.parse(readFileSync(bindCodePath(configDir), "utf8"));
    if (typeof raw?.code !== "string" || typeof raw?.expiresAt !== "number") return undefined;
    return {
      code: raw.code,
      expiresAt: raw.expiresAt,
      failsByUser: raw.failsByUser ?? {},
      lockedUsers: Array.isArray(raw.lockedUsers) ? raw.lockedUsers : [],
      totalFails: raw.totalFails ?? 0,
    };
  } catch {
    return undefined;
  }
}

/** 磁盘状态 → BindState（喂给 Policy）。没有码时返回空状态机（一切校验都会失败，符合预期） */
export function loadBindState(configDir: string, cfg: BindCodeConfig, now: () => number = () => Date.now()): BindState {
  const file = readBindCodeFile(configDir);
  if (!file) return new BindState(cfg, now);
  return BindState.fromJSON(
    {
      value: file.code,
      expiresAt: file.expiresAt,
      failsByUser: Object.entries(file.failsByUser),
      lockedUsers: file.lockedUsers ?? [],
      totalFails: file.totalFails,
    },
    cfg,
    now,
  );
}

/** 写回（0600，原子）。state 为 undefined 表示码已用掉/作废 → 删文件 */
export function saveBindState(configDir: string, state: ReturnType<BindState["toJSON"]>): void {
  const path = bindCodePath(configDir);
  if (!state) {
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch {}
    return;
  }
  const payload: BindCodeFile = {
    code: state.value,
    expiresAt: state.expiresAt,
    failsByUser: Object.fromEntries(state.failsByUser),
    lockedUsers: [...state.lockedUsers],
    totalFails: state.totalFails,
  };
  mkdirSync(configDir, { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/** 生成并落盘一个新码（向导/CLI 用）。返回码与过期时间 */
export function issueAndSave(configDir: string, cfg: BindCodeConfig, now = Date.now()): { code: string; expiresAt: number } {
  const bind = new BindState(cfg, () => now);
  const { code, expiresAt } = bind.issue(now);
  saveBindState(configDir, bind.toJSON());
  return { code, expiresAt };
}
