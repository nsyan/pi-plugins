/**
 * 凭据读写：~/.pi/agent/feishu/credentials.json，原子写 + chmod 0600（与 config.ts 同一套约定）。
 * 只放 App ID / Secret；owner 属于策略，在 config.ts。
 * 本模块只碰 node 内置模块，不 import 任何 pi 运行时（AGENTS.md core 边界）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Credentials {
  appId: string;
  appSecret: string;
  /** register-app 扫码人 open_id（仅记录候选；是否写进 ownerOpenId 由调用方决定） */
  ownerOpenIdCandidate?: string;
  createdAt?: string;
}

export function defaultConfigDir(): string {
  return join(homedir(), ".pi", "agent", "feishu");
}

export function credentialsPath(configDir = defaultConfigDir()): string {
  return join(configDir, "credentials.json");
}

/** 读凭据；文件缺失/损坏/字段不全一律返回 undefined（调用方按「未配置」处理） */
export function loadCredentials(configDir = defaultConfigDir()): Credentials | undefined {
  try {
    const raw = JSON.parse(readFileSync(credentialsPath(configDir), "utf8"));
    if (typeof raw?.appId !== "string" || typeof raw?.appSecret !== "string") return undefined;
    if (!raw.appId || !raw.appSecret) return undefined;
    return raw as Credentials;
  } catch {
    return undefined;
  }
}

export function saveCredentials(creds: Credentials, configDir = defaultConfigDir()): void {
  const path = credentialsPath(configDir);
  // createdAt 只在首次写入时定：重存（换 secret、补 candidate）不应该改“创建时间”
  const prevCreatedAt = creds.createdAt ?? loadCredentials(configDir)?.createdAt;
  const payload: Credentials = { ...creds, createdAt: prevCreatedAt ?? new Date().toISOString() };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function hasCredentials(configDir = defaultConfigDir()): boolean {
  return existsSync(credentialsPath(configDir));
}

/** App ID 形如 cli_a1b2c3…；只做形状校验，不联网 */
export function isValidAppId(value: string): boolean {
  return /^cli_[A-Za-z0-9]+$/.test(value.trim());
}

/** 展示用掩码：cli_aa8d7…cc6（永不回显完整 secret） */
export function maskId(value: string, keep = 6): string {
  const s = value.trim();
  if (s.length <= keep * 2) return `${s.slice(0, 2)}…`;
  return `${s.slice(0, keep)}…${s.slice(-3)}`;
}
