// dialects/kv-dialect.ts —— KV 家族基类（命令切分、白名单 verdict、sendCommand 执行）
import type { ConnConfig, DbConnection, ExecOpts, ParsedTarget,
  QueryResult } from "../core/types.js";
import { matchCommand } from "../core/whitelist.js";
import type { Dialect, Verdict } from "./dialect.js";

// ── 命令切分（空白 + 双引号）───
// 注：Redis 无分号语句概念，sql 整体视为一条命令
export function splitCommand(input: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuote) {
      if (ch === '"') {
        inQuote = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"') { inQuote = true; continue; }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (cur) { parts.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}

// ── 只读命令白名单（Spec §4.2；KEYS 已移除，生产库一律 SCAN）───
const READ_CMDS = [
  "GET", "MGET", "HGETALL", "HGET", "HMGET", "HKEYS", "HVALS", "HLEN",
  "LRANGE", "LLEN", "LINDEX", "SMEMBERS", "SCARD", "SISMEMBER",
  "ZRANGE", "ZSCORE", "ZCARD", "SCAN", "SSCAN", "HSCAN", "ZSCAN",
  "TYPE", "TTL", "PTTL", "EXISTS",
  "STRLEN", "GETRANGE", "INFO", "DBSIZE", "RANDOMKEY", "OBJECT", "MEMORY",
  "PING", "TIME", "ECHO", "LOLWUT", "LASTSAVE",
];

/**
 * 会话命令：只影响本次连接，不改数据。
 * SELECT n 是切库（会话级），既不是写、也不该被只读模式拦——但它后面可以跟真正的写命令
 * （`SELECT 15 FLUSHALL`），所以必须**先剥前缀再按剩余命令判定**，不能整体放行。
 */
const SESSION_CMDS = ["SELECT"];

/** Redis 默认 16 个库；库号越界在建连阶段报错太晦涩，这里提前挡 */
const REDIS_MAX_DB = 15;

// ── 恒拒命令（与只读开关无关；CONFIG 一刀切含 CONFIG GET，有意从紧）───
const DENY_ALWAYS = ["FLUSHALL", "FLUSHDB", "CONFIG", "SHUTDOWN", "SLAVEOF", "REPLICAOF", "DEBUG"];

/** 高风险写（不可回滚/影响面不可预估）：confirm_before_exec=never 不豁免 */
const HIGH_RISK_CMDS = [
  "EVAL", "EVALSHA", "EVAL_RO", "FCALL", "FCALL_RO", "SCRIPT", "FUNCTION",
  "RESTORE", "MIGRATE", "SWAPDB", "MOVE", "CLUSTER", "ACL", "MODULE", "FAILOVER",
  "SETEX", "PSETEX", "MSET", "MSETNX", "DEL", "UNLINK", "RENAME", "RENAMENX",
];

export abstract class KvDialect implements Dialect {
  abstract id: Dialect["id"];
  abstract label: string;
  abstract family: Dialect["family"];
  abstract defaultPort: number;
  abstract parseUrl(url: string): ParsedTarget | null;
  abstract displayUrl(config: ConnConfig): string;
  abstract versionQuery(conn: DbConnection): Promise<string>;
  protected abstract doConnect(config: ConnConfig, timeoutMs: number): Promise<DbConnection>;
  // 注：doSendCommand 直接收驱动 client（unknown），各方言内部收窄为私有连接类型
  protected abstract doSendCommand(client: unknown, args: string[]): Promise<unknown>;

  isAllowed(sql: string, readonly: boolean): Verdict {
    const parsed = parseSessionPrefix(splitCommand(sql));
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    const { dbIndex, args } = parsed;
    if (args.length === 0) {
      if (dbIndex === undefined) return { ok: false, reason: "命令为空" };
      return { ok: true, isWrite: false, summary: `SELECT ${dbIndex}（切库，只影响本次查询）` };
    }
    const cmd = args[0].toUpperCase();
    const rest = args.slice(1).join(" ");
    const body = `${cmd}${rest ? " " + rest.slice(0, 40) : ""}`;
    const summary = dbIndex === undefined ? body : `SELECT ${dbIndex} ${body}`;
    if (matchCommand(cmd, DENY_ALWAYS)) {
      return { ok: false, reason: `禁止执行危险命令：${cmd}`, isWrite: true, summary: `${cmd}（硬限制）` };
    }
    if (matchCommand(cmd, READ_CMDS)) {
      return { ok: true, isWrite: false, summary };
    }
    if (matchCommand(cmd, SESSION_CMDS)) {
      return { ok: false, reason: `SELECT 切库请写在命令开头（如 "SELECT 15 SCAN 0 COUNT 10"）`, isWrite: false, summary };
    }
    if (readonly) {
      return { ok: false, reason: `只读模式下不允许执行写命令：${cmd}`, isWrite: true, summary };
    }
    return { ok: true, isWrite: true, highRisk: matchCommand(cmd, HIGH_RISK_CMDS), summary };
  }

  async executeOn(config: ConnConfig, sql: string, opts: ExecOpts): Promise<QueryResult> {
    const start = Date.now();
    const parsed = parseSessionPrefix(splitCommand(sql));
    if (!parsed.ok) {
      return { success: false, error: parsed.reason };
    }
    const { dbIndex, args } = parsed;
    if (args.length === 0 && dbIndex === undefined) {
      return { success: false, error: "命令为空" };
    }
    // 切库是会话级动作，而插件每次查询都新建连接：SELECT 前缀必须落到本次建连的 dbIndex 上才真正生效
    const target: ConnConfig = dbIndex === undefined ? config : { ...config, dbIndex };
    const timeoutMs = opts.timeoutSec * 1000;
    try {
      // 纯切库：连带回报该库 key 数，省掉一次往返
      if (args.length === 0 && dbIndex !== undefined) {
        const size = await this.withConnection(target, (conn) => this.doSendCommand(conn.client, ["DBSIZE"]), timeoutMs);
        return { success: true, columns: ["db", "dbsize"], rows: [[dbIndex, size]], rowCount: 1, duration: `${Date.now() - start}ms` };
      }
      const raw = await this.withConnection(target, (conn) => this.doSendCommand(conn.client, args), timeoutMs);
      const shaped = shapeResult(args, raw);
      const rows = shaped.rows.slice(0, opts.maxRows);
      return {
        success: true, columns: shaped.columns, rows, rowCount: rows.length,
        truncated: shaped.rows.length > rows.length || undefined,
        duration: `${Date.now() - start}ms`,
      };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err), duration: `${Date.now() - start}ms` };
    }
  }

  async withConnection<T>(config: ConnConfig, fn: (conn: DbConnection) => Promise<T>, timeoutMs = 10_000): Promise<T> {
    const conn = await this.doConnect(config, timeoutMs);
    try { return await fn(conn); }
    finally { await conn.close(); }
  }

  async testConnection(config: ConnConfig): Promise<import("../core/types.js").TestConnectionResult> {
    const start = Date.now();
    try {
      const version = await this.withConnection(config, (conn) => this.versionQuery(conn));
      return { success: true, version, latency: `${Date.now() - start}ms` };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err), latency: `${Date.now() - start}ms` };
    }
  }
  abstract listTables(config: ConnConfig, pattern?: string): Promise<import("../core/types.js").ListTablesResult>;
  abstract describeTable(config: ConnConfig, target: string): Promise<import("../core/types.js").DescribeTableResult>;
}

// ── SELECT 前缀解析（isAllowed 与 executeOn 共用同一套语义，避免判定与执行不一致）───
type SessionPrefix =
  | { ok: true; dbIndex?: number; args: string[] }
  | { ok: false; reason: string };

function parseSessionPrefix(parts: string[]): SessionPrefix {
  if (parts.length === 0) return { ok: true, args: [] };
  if (parts[0].toUpperCase() !== "SELECT") {
    // 中段夹带 `... SELECT 15`：服务端只会回一句语法错，这里给明确指路。
    // 只认「SELECT + 数字」形态，避免把名叫 SELECT 的 key（如 GET SELECT）误伤。
    const at = parts.findIndex((p, i) => i > 0 && p.toUpperCase() === "SELECT" && /^\d+$/.test(parts[i + 1] ?? ""));
    if (at > 0) {
      return { ok: false, reason: `SELECT 切库请写在命令开头（如 "SELECT 15 ${parts[0].toUpperCase()} ..."），不支持放在中间` };
    }
    return { ok: true, args: parts };
  }
  const n = parts[1];
  if (n === undefined || !/^\d+$/.test(n)) {
    return { ok: false, reason: `SELECT 需要库号（0-${REDIS_MAX_DB}），如 "SELECT 15"` };
  }
  const dbIndex = parseInt(n, 10);
  if (dbIndex > REDIS_MAX_DB) {
    return { ok: false, reason: `库号超出范围: ${dbIndex}（Redis 默认 0-${REDIS_MAX_DB}）` };
  }
  return { ok: true, dbIndex, args: parts.slice(2) };
}

// ── 命令结果转列/行 ───
// 展示层不再是「1 行 1 列 result」的万能壳：按命令给真实列名，数组元素逐行展开。
// ioredis sendCommand 对字符串响应可能返回 Buffer，先递归解码为 UTF-8
// （否则 INFO/SCAN/GET 等会按字节逐行渲染成乱码数字）
function decodeValue(v: unknown): unknown {
  if (Buffer.isBuffer(v)) return v.toString("utf8");
  if (Array.isArray(v)) return v.map(decodeValue);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, decodeValue(x)]));
  }
  return v;
}

/** 扁平数组两两配对（HGETALL / WITHSCORES / HSCAN 的 field-value 形态） */
function pairs(items: unknown[]): unknown[][] {
  const out: unknown[][] = [];
  for (let i = 0; i + 1 < items.length; i += 2) out.push([items[i], items[i + 1]]);
  return out;
}

const SCAN_CMDS = new Set(["SCAN", "SSCAN", "HSCAN", "ZSCAN"]);

/** 命令 + 原始响应 → 列名与行（Redis 侧唯一的展示形状出口，测试直接锁这里） */
export function shapeResult(args: string[], raw: unknown): { columns: string[]; rows: unknown[][] } {
  const cmd = (args[0] ?? "").toUpperCase();
  const upperArgs = args.map((a) => a.toUpperCase());
  const value = decodeValue(raw);
  if (value === null || value === undefined) return { columns: ["value"], rows: [] };

  // SCAN 家族：游标单独一列、元素逐行展开（原来游标与 key 数组挤在一格 JSON 里）
  if (SCAN_CMDS.has(cmd) && Array.isArray(value) && value.length === 2) {
    const cursor = String(value[0]);
    const items = Array.isArray(value[1]) ? (value[1] as unknown[]) : [];
    if (cmd === "HSCAN" || cmd === "ZSCAN") {
      const [a, b] = cmd === "HSCAN" ? ["field", "value"] : ["member", "score"];
      const rows = pairs(items).map(([x, y]) => [cursor, x, y]);
      return { columns: ["cursor", a, b], rows: rows.length > 0 ? rows : [[cursor, "(空)", ""]] };
    }
    const rows = items.map((v) => [cursor, v]);
    return { columns: ["cursor", cmd === "SSCAN" ? "member" : "key"], rows: rows.length > 0 ? rows : [[cursor, "(空)"]] };
  }

  // HGETALL：field / value 两列（原来强行套单列表头 result，列数与表头不符）
  if (cmd === "HGETALL" && Array.isArray(value)) {
    return { columns: ["field", "value"], rows: pairs(value) };
  }

  // ZRANGE ... WITHSCORES：扁平 member,score 配对
  if ((cmd === "ZRANGE" || cmd === "ZREVRANGE") && upperArgs.includes("WITHSCORES") && Array.isArray(value)) {
    return { columns: ["member", "score"], rows: pairs(value) };
  }

  // INFO 等多行文本按行展开，避免一整块带换行的字符串塞进单元格
  if (typeof value === "string" && value.includes("\n")) {
    return {
      columns: ["value"],
      rows: value.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l !== "").map((l) => [l]),
    };
  }

  if (Array.isArray(value)) {
    return { columns: ["value"], rows: value.map((v) => [Array.isArray(v) ? JSON.stringify(v) : v]) };
  }
  if (typeof value === "object") {
    return { columns: ["field", "value"], rows: Object.entries(value as Record<string, unknown>) };
  }
  return { columns: ["value"], rows: [[value]] };
}
