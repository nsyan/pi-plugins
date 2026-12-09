/**
 * daemon 配置：~/.pi/agent/feishu/config.json，原子写 + chmod 0600（照 ssh 包 config.ts 模式）。
 * 只收「策略/资源/体验」类参数；平台硬约束推导的常量在 constants.ts，不进配置。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface BindCodeConfig {
  /** 绑定码有效期（分钟） */
  ttlMinutes: number;
  /** 同一 open_id 错这么多次 → 拒绝该用户（防爆破单点） */
  maxAttemptsPerUser: number;
  /** 全局错这么多次 → 该码作废（防分布式爆破） */
  maxAttemptsGlobal: number;
}

export interface FeishuConfig {
  /** 恰一个 owner：trust 卡、模型卡、所有确认对话框只响应他；provisioning 例外以此字段判空 */
  ownerOpenId: string;
  /** owner 最近一次私聊的 chat_id（对话框卡只能发到 chat；daemon 重启后靠它恢复，P0-A Bug5） */
  ownerChatId?: string;
  /** 可手改追加，只获得「发消息/回放」权限 */
  allowedOpenIds: string[];
  /** /new 不带路径时的默认项目 */
  defaultCwd: string;
  /** 在 daemon 会话里排除的用户级扩展名（TUI 向扩展，见 P0-D） */
  excludeUserExtensions: string[];
  /** 活会话池上限（每会话一套 MCP/连接池） */
  maxLiveSessions: number;
  /** 空闲多少分钟 dispose()（触发 session_shutdown 释放 MCP） */
  idleDisposeMinutes: number;
  /** P0-A 对话框超时：confirm 超时按拒绝、select/input 超时按 undefined resolve */
  dialogTimeoutMs: number;
  bindCode: BindCodeConfig;
  /** pi 会话启动时若发现 daemon 没跑，自动拉起（默认 true；设 false 或 FEISHU_NO_AUTOSTART=1 关闭） */
  autoStartDaemon?: boolean;
}

export const DEFAULT_CONFIG: FeishuConfig = {
  ownerOpenId: "",
  allowedOpenIds: [],
  defaultCwd: "",
  excludeUserExtensions: [],
  maxLiveSessions: 5,
  idleDisposeMinutes: 30,
  dialogTimeoutMs: 10 * 60 * 1000,
  bindCode: {
    ttlMinutes: 10,
    maxAttemptsPerUser: 5,
    maxAttemptsGlobal: 20,
  },
};

export function defaultConfigPath(): string {
  return join(homedir(), ".pi", "agent", "feishu", "config.json");
}

/** 深合并用户配置到默认值之上；未知字段忽略（向前兼容），数组整体替换。 */
export function mergeConfig(raw: unknown): FeishuConfig {
  const r = (raw ?? {}) as Partial<FeishuConfig>;
  return {
    ...DEFAULT_CONFIG,
    ...pickDefined(r, ["ownerOpenId", "ownerChatId", "allowedOpenIds", "defaultCwd", "excludeUserExtensions", "maxLiveSessions", "idleDisposeMinutes", "dialogTimeoutMs"]),
    bindCode: { ...DEFAULT_CONFIG.bindCode, ...(r.bindCode ?? {}) },
  };
}

/** 校验并夹紧非法值；返回错误列表（空数组 = 通过）。 */
export function validateConfig(c: FeishuConfig): string[] {
  const errors: string[] = [];
  if (c.maxLiveSessions < 1) errors.push("maxLiveSessions 必须 >= 1");
  if (c.idleDisposeMinutes < 1) errors.push("idleDisposeMinutes 必须 >= 1");
  if (c.dialogTimeoutMs < 1000) errors.push("dialogTimeoutMs 必须 >= 1000ms");
  if (c.bindCode.ttlMinutes < 1) errors.push("bindCode.ttlMinutes 必须 >= 1");
  if (c.bindCode.maxAttemptsPerUser < 1) errors.push("bindCode.maxAttemptsPerUser 必须 >= 1");
  if (c.bindCode.maxAttemptsGlobal < c.bindCode.maxAttemptsPerUser) errors.push("bindCode.maxAttemptsGlobal 必须 >= maxAttemptsPerUser");
  if (!Array.isArray(c.allowedOpenIds)) errors.push("allowedOpenIds 必须是数组");
  if (!Array.isArray(c.excludeUserExtensions)) errors.push("excludeUserExtensions 必须是数组");
  return errors;
}

export function loadConfig(path = defaultConfigPath()): FeishuConfig {
  let raw: unknown = {};
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // 文件不存在/损坏 → 全默认（setup 向导会写入）；损坏时告警由 runtime 层做
  }
  return mergeConfig(raw);
}

export function saveConfig(config: FeishuConfig, path = defaultConfigPath()): void {
  const errors = validateConfig(config);
  if (errors.length > 0) throw new Error(`配置非法：${errors.join("；")}`);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function pickDefined<T extends object>(source: T, keys: Array<keyof T>): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) {
    if (source[k] !== undefined) out[k] = source[k];
  }
  return out;
}
