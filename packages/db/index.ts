import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registry } from "./src/dialects/index.js";
import { decide, effectiveReadonly, writeRequiresReason, auditRequired } from "./src/core/policy.js";
import { appendAuditLog } from "./src/core/audit.js";
import { collectTree } from "./src/core/scan/tree.js";
import { MAX_DEPTH } from "./src/core/scan/walker.js";
import { validateCandidates } from "./src/core/scan/validate.js";
import { TRUST_GLYPH, TRUST_LABEL } from "./src/core/scan/trust.js";
import type { Candidate, ConnConfig, DbTypeId } from "./src/core/types.js";
import {
  loadConfigs, loadConfigsStrict, saveConfigs, loadPluginConfig, savePluginConfig, getConfigSummary,
  findConfig, toRuntimeConfig, shortTypeLabel, fullTypeLabel,
  parseConnectionString, getDefaultConfig, setDefaultConfig, writeQueryExport,
  recordLastUsed, recordTestResult, connSummaryLine, envTagLabel, formatRelativeTime,
} from "./src/config.js";
import type { PluginConfig } from "./src/config.js";
import { confirmSqlExecution } from "./src/ui/sql-confirm.js";

// ── URL 解析：遍历 registry 各方言 parseUrl，首个非 null 胜出 ────
// 关系型 JDBC + 原生 URI 双形态由各方言 parseUrl 兼收（Spec §7）

function parseDbUrl(url: string): { dialectId: DbTypeId; host: string; port: number; username?: string; password?: string; database?: string; dbIndex?: number; options?: Record<string, string> } | null {
  for (const d of registry.values()) {
    const p = d.parseUrl(url);
    if (p) return { dialectId: d.id, ...p };
  }
  return null;
}

function getDbNames(configs: ConnConfig[]): string {
  return configs
    .map((c) => {
      const desc = c.description ? `(${c.description})` : "";
      const typeLabel = shortTypeLabel(c.type);
      return `${c.name}[${typeLabel}]${desc}`;
    })
    .join(", ");
}

function buildDisplayList(configs: ConnConfig[]): { list: string[]; map: Map<string, ConnConfig> } {
  const map = new Map<string, ConnConfig>();
  const list: string[] = [];
  for (const c of configs) {
    const display = connSummaryLine(c);
    list.push(display);
    map.set(display, c);
  }
  return { list, map };
}

// ── 构建「可用数据库」提示（注入系统提示，让 AI 知道有哪些连接） ────
// 效率项（Spec §6）：每连接只注一行 `名称[家族] + 一行语义`，细节压进系统提示

// 各家族一行语义：让 AI 一眼知道该类型的 sql 参数填什么（覆盖全部十种类型）
function familyHint(c: ConnConfig): string {
  switch (c.type) {
    case "postgresql":
    case "mysql":
    case "oracle":
    case "dm":
      return "关系型，sql 参数填 SQL";
    case "redis":
      return "Redis 键值库，sql 参数填单条 Redis 命令（如 GET key / SCAN 0 MATCH user:* COUNT 100；KEYS 已禁用，扫描请用 SCAN）";
    case "elasticsearch":
      return "Elasticsearch 搜索库，sql 参数填 DSL JSON（如 {\"query\":{\"match_all\":{}}}；仅支持读端点 _search/_count/_mget）";
    case "hive":
    case "spark":
      return "大数据 SQL 引擎，sql 参数填 SQL（如 SELECT * FROM 库.表 LIMIT 10）";
    case "mongodb":
      return "MongoDB 文档库，sql 参数填 JSON 命令信封（如 {\"find\":\"users\",\"filter\":{}}；读命令 find/count/distinct/aggregate）";
    case "neo4j":
      return "Neo4j 图数据库，sql 参数填 Cypher（如 MATCH (n:Person) RETURN n LIMIT 10；list_tables 列出 label 与关系类型，describe_table 目标填 label 名或 rel:类型）";
    default:
      return `${fullTypeLabel(c.type)}，sql 参数填查询或命令`;
  }
}

// 系统提示触发词文案（Spec §8.5：AI 侧入口；建连写盘前必须经用户确认）
const SCAN_TRIGGER_HINT = [
  "[项目扫描建连]",
  "当用户说“连一下这个项目的数据库”“帮我把这项目的库配上”“/db scan”等时，走两步 AI 扫描流程：",
  "第 1 步：调用 scan_project_configs 获取项目文件树（path 相对会话工作目录 ctx.cwd 解析，按真实路径判定越界，越界拒绝）；",
  "第 2 步：从树中自行判断哪些文件可能包含数据库连接配置（任意语言：Spring/Py/Go/TS/Rust 的 yml/toml/env/ini/json 等都算），用自带读文件工具阅读它们，",
  "  从中提取连接候选（类型/host/端口/库名/账号/密码），用户说“只要 pg”这类话时只提取对应类型；",
  "第 3 步：调用 db_scan_save 提交候选——工具会弹确认框，用户逐个确认并补录密码后才写盘，绝不静默建连。",
  "注意：配置文件中的密码会随文件内容进入会话上下文（用户已接受）；候选提交后由工具校验（url 必须能被方言解析，否则被拒），被拒时根据原因修正后重提。",
].join("\n");

function buildDbListHint(configs: ConnConfig[], cfg: PluginConfig): string {
  const policy = cfg.ai_readonly
    ? "当前 AI 只读模式：是。query_database 只能执行查询语句，禁止 INSERT、UPDATE、DELETE 等写操作。"
    : "当前 AI 只读模式：否。query_database 允许执行查询和写操作，不要因为工具名称或通用描述而将其限制为 SELECT。";
  const confirmation =
    cfg.confirm_before_exec === "never"
      ? "当前执行确认：不确认。符合条件的 SQL 不会弹出确认框。"
      : cfg.confirm_before_exec === "write"
        ? "当前执行确认：写操作确认。写操作执行前会弹出确认框。"
        : "当前执行确认：每次都确认。每条 SQL 执行前都会弹出确认框。";
  const safety = "DROP TABLE / DATABASE / SCHEMA 始终禁止通过 query_database 执行，与 AI 只读模式设置无关；其余 DDL、授权、会话设置属于高风险写，即使确认策略设为「不确认」也会弹确认框。";
  if (configs.length === 0) {
    return [
      "[数据库工具执行策略]",
      policy,
      confirmation,
      safety,
      "[可用数据库]",
      "暂无数据库连接。请告知用户先通过 /db add 添加数据库连接，或用 /db scan 扫描项目配置建连，再执行查询。",
      SCAN_TRIGGER_HINT,
    ].join("\n");
  }
  const lines = configs.map((c) => {
    const desc = c.description ? ` - ${c.description}` : "";
    const tag = envTagLabel(c);
    return `- ${c.name}[${shortTypeLabel(c.type)}]${tag ? " " + tag : ""} - ${fullTypeLabel(c.type)}，${familyHint(c)}${desc}`;
  });
  return [
    "[数据库工具执行策略]",
    policy,
    confirmation,
    safety,
    "标注 [prod·强制只读] 的连接无论全局只读设置如何均只允许查询。",
    "关系型/大数据方言按**读白名单**判定：只有 SELECT/WITH…SELECT/SHOW/DESCRIBE/DESC/EXPLAIN(SELECT)/VALUES/TABLE 算读，白名单之外一律按写（写语句要确认+理由）。",
    "[可用数据库]",
    ...lines,
    "query_database / list_tables / describe_table 的 database 参数必须使用上述名称（不含中括号内容，名称区分大小写）。",
    SCAN_TRIGGER_HINT,
  ].join("\n");
}

// scan 候选状态图标（✅ 可直接建 / ✏️ 待补字段 / ⏭️ 同名已存在）
const SCAN_GLYPH: Record<Candidate["status"], string> = {
  ready: "✅", incomplete: "✏️", exists: "⏭️",
};

function candidateLine(c: Candidate): string {
  const p = c.partial;
  const miss = c.missing.length ? `，缺: ${c.missing.join("/")}` : "";
  const trust = `${TRUST_GLYPH[c.trust.level]}${TRUST_LABEL[c.trust.level]}(环境: ${c.trust.env ?? "未知"})`;
  return `${SCAN_GLYPH[c.status]} [${c.status}] ${p.name} (${c.dialectId}) ${p.host ?? ""}:${p.port ?? ""}${p.database ? "/" + p.database : ""}${miss} ${trust} <- ${c.source}`;
}

/** 会话工作目录（信任锚）——扫描与审计都用它，不用 `process.cwd()`。
 *  `process.cwd()` 是宿主进程的 OS cwd，pi-web 下是 pi-web 包目录、TUI 下是启动目录，
 *  都与会话 cwd 不同源（见 walker.resolveRoot 注释）。缺失时返回 null，由调用方 fail-closed。 */
function sessionCwdOf(ctx: any): string | null {
  const cwd = ctx?.cwd;
  return typeof cwd === "string" && cwd ? cwd : null;
}

/**
 * 写操作审计（fail-closed）：工具路径与 /db 菜单路径共用。
 * - 普通连接：`audit_enabled` 控制是否落盘，失败静默降级（不阻断查询）。
 * - 生产/强制只读连接：**恒写**，且落盘失败则拒绝执行——「可追溯」是这两类连接的前提。
 * @returns 错误信息（应拒绝执行时）或 undefined
 */
function auditWrite(input: {
  cfg: PluginConfig;
  config: ConnConfig;
  summary?: string;
  reason?: string;
  sql: string;
  readonly: boolean;
  ctx?: any;
}): string | undefined {
  const { cfg, config, summary, reason, sql, readonly, ctx } = input;
  const required = auditRequired(config);
  if (!required && !cfg.audit_enabled) return undefined;
  const ok = appendAuditLog({
    time: new Date().toISOString(),
    project: sessionCwdOf(ctx) ?? "(会话目录未知)",
    connection: config.name,
    type: config.type,
    summary: summary ?? "",
    reason: (reason ?? "").trim(),
    sql,
    readonly,
  });
  if (ok) return undefined;
  if (required) {
    return `审计日志写入失败，已拒绝执行。连接 ${config.name} 标记为${config.envTag === "prod" ? "生产环境" : "强制只读"}，其写操作必须可追溯。请检查 ~/.pi/agent/db-audit 的写权限后重试。`;
  }
  return undefined;
}

/** 写盘前的严格读取：配置文件损坏时提示并中止，绝不把「空列表」写回去覆盖原有连接。
 * 所有会改动 db-configs.json 的路径都必须过这里。
 */
function loadForWrite(ctx: any): ConnConfig[] | null {
  try {
    return loadConfigsStrict();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // ctx.ui 可能缺失（工具路径/宿主差异）——报错提示不能因为没 UI 而变成 TypeError，
    // 那会把「配置文件损坏」这个真正原因掩盖成「Cannot read properties of undefined」
    if (typeof ctx?.ui?.notify === "function") ctx.ui.notify(msg, "error");
    else console.error(`[db] ${msg}`);
    return null;
  }
}

// ── 导出扩展 ──────────────────────────────────────

// scan 向导核心（由 registerCommand 内的 scanWizard 调用；需要 ctx.ui）

export default function (pi: ExtensionAPI) {
  // ── AI 候选落地（v1.3.0：scan_project_configs 返回文件树 → 会话模型提取 → db_scan_save 提交）───
  // 硬性原则不变：绝不静默建连（每个候选写盘前 confirm）；绝不静默覆盖（同名三选一）；
  // 缺字段在确认框交互中补录；testConnection 通过才保存。
  const confirmAndSaveCandidate = async (ctx: any, cand: Candidate): Promise<"saved" | "skipped" | "failed"> => {
    const p = cand.partial;
    let name = p.name!;
    // 来源可信度必须出现在确认框里：testConnection 通过之后，唯一能拦住「连错环境」的就是用户这一眼
    const trustBlock = `\n${TRUST_GLYPH[cand.trust.level]} ${TRUST_LABEL[cand.trust.level]}（环境: ${cand.trust.env ?? "未知"}）\n`
      + cand.trust.reasons.map((r) => `  · ${r}`).join("\n");
    const ok = await ctx.ui.confirm(
      "AI 扫描建连",
      `添加 ${name} (${cand.dialectId})？\n${p.host ?? ""}:${p.port ?? ""}${p.database ? "/" + p.database : ""}\n来源: ${cand.source}${trustBlock}`,
    );
    if (!ok) return "skipped";

    if (loadConfigs().some((x) => x.name === name)) {
      const how = await ctx.ui.select(`同名配置已存在: ${name}`, ["覆盖", "改名", "跳过"]);
      if (!how || how === "跳过") return "skipped";
      if (how === "改名") {
        name = (await ctx.ui.input("新名称", name))?.trim() || name;
        while (loadConfigs().some((x) => x.name === name)) {
          const again = await ctx.ui.select(`新名称 ${name} 也已存在`, ["覆盖", "再改一次", "跳过"]);
          if (!again || again === "跳过") { name = ""; break; }
          if (again === "再改一次") {
            name = (await ctx.ui.input("新名称", name))?.trim() || name;
            continue;
          }
          break; // 覆盖
        }
        if (name === "") return "skipped";
      }
    }

    // 缺字段追问（TUI 通道补录）
    const bag: Partial<ConnConfig> = { ...p, name };
    for (const f of cand.missing) {
      const v = (await ctx.ui.input(`补充 ${f}（${name}）`, ""))?.trim();
      if (v !== undefined && v !== "") {
        (bag as Record<string, unknown>)[f] = f === "port" || f === "dbIndex" ? parseInt(v, 10) : v;
      }
    }

    const dialect = registry.get(cand.dialectId);
    if (!dialect) return "failed";
    const conn: ConnConfig = { id: randomUUID(), createdAt: new Date().toISOString(), type: cand.dialectId, ...bag } as ConnConfig;

    ctx.ui.notify(`正在测试 ${dialect.label} 连接...`, "info");
    const result = await dialect.testConnection(toRuntimeConfig(conn, dialect.defaultPort));
    if (!result.success) {
      ctx.ui.notify(`连接失败: ${result.error}\n未保存。请检查网络/账号后重试，或用 /db add 手动添加。`, "error");
      return "failed";
    }
    ctx.ui.notify(`连接成功 (${result.version ?? ""}${result.warning ? "，警告: " + result.warning : ""}, ${result.latency})`, "success");
    const all = loadForWrite(ctx);
    if (!all) return "failed";
    const idx = all.findIndex((x) => x.name === name);
    if (idx >= 0) all[idx] = conn; else all.push(conn);
    saveConfigs(all);
    recordTestResult(name, result);
    ctx.ui.notify(`配置已保存: ${name}`, "success");
    return "saved";
  };

  // ── 添加数据库连接（P0：一键连接串 / 家族分支逐步表单，Spec §7/§11.1）───
  const addDbConfig = async (ctx: any) => {
    const name = (await ctx.ui.input("连接名称", ""))?.trim();
    if (!name) { ctx.ui.notify("连接名称不能为空", "error"); return; }

    // 首问：一键连接串 / 逐步填写 / 从现有复制（v1.1 UX 共识 Q2）
    const mode = await ctx.ui.select("添加方式", [
      "⚡ 粘贴连接串（一键）",
      "📝 逐步填写",
      "📋 从现有复制",
    ]);
    if (!mode) return;

    if (mode === "📋 从现有复制") {
      const source = await selectDbConfig(ctx, loadConfigs(), "选择要复制的连接");
      if (!source) return;
      let newName = (await ctx.ui.input("新连接名称", `${source.name}-copy`))?.trim();
      while (newName && loadConfigs().some((c) => c.name === newName)) {
        newName = (await ctx.ui.input(`名称已存在: ${newName}，请换一个`, `${newName}-2`))?.trim();
      }
      if (!newName) { ctx.ui.notify("已取消复制", "info"); return; }
      const copy: ConnConfig = {
        ...source,
        id: randomUUID(),
        name: newName,
        isDefault: false,
        lastUsedAt: undefined,
        lastTest: undefined,
        createdAt: new Date().toISOString(),
      };
      const all = loadForWrite(ctx);
      if (!all) return;
      all.push(copy);
      saveConfigs(all);
      ctx.ui.notify(`已复制为 ${newName}（类型/账号/环境标签等设置一并带上）`, "success");
      if (await ctx.ui.confirm("从现有复制", "立即编辑副本（主机/端口/库/标签等）？")) {
        await editDbConfig(ctx, copy);
      }
      return;
    }

    let parsed: ReturnType<typeof parseDbUrl>;
    let username = "";
    let password = "";
    let dbIndex: number | undefined;

    if (mode === "⚡ 粘贴连接串（一键）") {
      const url = (await ctx.ui.input("连接串", "postgresql://user:pass@host:5432/db 或 jdbc:mysql://... 或 redis://:pass@host:6379/0 或 mongodb://user:pass@host:27017/db 或 neo4j://user:pass@host:7687"))?.trim();
      if (!url) { ctx.ui.notify("连接串不能为空", "error"); return; }
      const pcs = parseConnectionString(url);
      if (!pcs) {
        ctx.ui.notify("连接串无法识别。支持: postgresql/mysql/oracle/dm/hive JDBC、redis(s)://、mongodb(srv)://、neo4j/bolt(s)://、http(s)://host:9200", "error");
        return;
      }
      parsed = { dialectId: pcs.dialectId, host: pcs.host, port: pcs.port, database: pcs.database, options: pcs.options };
      username = pcs.username ?? "";
      password = pcs.password ?? "";
      dbIndex = pcs.dbIndex;
    } else {
      const url = (await ctx.ui.input("连接 URL", "jdbc:postgresql://host:port/database 或 mongodb://host:27017/db"))?.trim();
      if (!url) { ctx.ui.notify("连接 URL 不能为空", "error"); return; }
      const pcs = parseConnectionString(url);
      if (!pcs) {
        ctx.ui.notify("URL 格式无法识别。支持格式:\n" +
          "  PostgreSQL/MySQL/DM/Hive: jdbc:<dialect>://host:port/db\n" +
          "  Oracle:     jdbc:oracle:thin:@//host:port/service 或 @host:port:SID\n" +
          "  Redis:      redis://[:password@]host:port[/db]\n" +
          "  MongoDB:    mongodb://user:pass@host:27017/db 或 mongodb+srv://...\n" +
          "  Neo4j:      neo4j://user:pass@host:7687/db 或 bolt://host:7687（路径段为图数据库名）\n" +
          "  ES:         http://host:9200", "error");
        return;
      }
      parsed = { dialectId: pcs.dialectId, host: pcs.host, port: pcs.port, database: pcs.database, options: pcs.options };
      dbIndex = pcs.dbIndex;

      // 家族分支字段：Redis 无账号要求、需库号；MongoDB 账号可空；ES/其余 账号+密码
      if (parsed.dialectId === "redis") {
        password = (await ctx.ui.input("密码（可空）", ""))?.trim() ?? "";
        const idxInput = (await ctx.ui.input("库号 dbIndex（0-15，缺省 0）", String(dbIndex ?? 0)))?.trim();
        dbIndex = idxInput !== undefined && idxInput !== "" ? parseInt(idxInput, 10) : dbIndex;
      } else if (parsed.dialectId === "mongodb") {
        username = (await ctx.ui.input("账号（可空，本地无认证留空）", ""))?.trim() ?? "";
        password = (await ctx.ui.input("密码（可空）", ""))?.trim() ?? "";
      } else if (parsed.dialectId === "neo4j") {
        username = (await ctx.ui.input("账号", "neo4j"))?.trim() || "neo4j";
        password = (await ctx.ui.input("密码", ""))?.trim() ?? "";
        const dbInput = (await ctx.ui.input("图数据库名（缺省 neo4j）", parsed.database ?? "neo4j"))?.trim();
        parsed.database = dbInput || parsed.database || "neo4j";
      } else {
        username = (await ctx.ui.input("账号", "root"))?.trim() || "root";
        password = (await ctx.ui.input("密码", ""))?.trim() ?? "";
      }
    }

    const dialect = registry.get(parsed.dialectId)!;
    const description = (await ctx.ui.input("用途说明（可选）", ""))?.trim() || undefined;

    // 测试连接
    ctx.ui.notify(`正在测试 ${dialect.label} 连接...`, "info");
    const result = await dialect.testConnection(toRuntimeConfig({
      id: "", name, type: parsed.dialectId,
      host: parsed.host, port: parsed.port,
      username, password, database: parsed.database,
      dbIndex,
      createdAt: "",
    }, dialect.defaultPort));
    if (!result.success) {
      ctx.ui.notify(`连接失败: ${result.error}`, "error");
      return;
    }
    ctx.ui.notify(`连接成功 (${result.version}, ${result.latency})`, "success");

    // 环境标签（v1.1 UX 共识 Q3）：测试通过后再问，失败不浪费输入；prod 主动建议强制只读
    let envTag: ConnConfig["envTag"];
    let forceReadonly: boolean | undefined;
    const envChoice = await ctx.ui.select("环境标签（可跳过）", ["跳过", "dev", "test", "prod"]);
    if (envChoice && envChoice !== "跳过") {
      envTag = envChoice as ConnConfig["envTag"];
      if (envTag === "prod") {
        forceReadonly = await ctx.ui.confirm(
          "生产库安全建议",
          "将此连接设为强制只读？\n开启后该连接无视全局只读开关，永远只接受查询（生产库建议开启）。",
        );
      }
    }

    const configs = loadForWrite(ctx);
    if (!configs) return;
    if (configs.some((c) => c.name === name)) {
      ctx.ui.notify(`已存在同名配置: ${name}`, "error");
      return;
    }

    const config: ConnConfig = {
      id: randomUUID(),
      name,
      type: parsed.dialectId,
      description,
      host: parsed.host,
      port: parsed.port,
      username,
      password,
      database: parsed.database,
      dbIndex,
      options: parsed.options,
      envTag,
      forceReadonly,
      isDefault: configs.length === 0, // 首个连接自动设为默认（与提示文案一致）
      createdAt: new Date().toISOString(),
    };

    configs.push(config);
    saveConfigs(configs);
    recordTestResult(name, result);
    ctx.ui.notify(`配置已保存: ${name}${envTag ? ` [${envTag}${forceReadonly ? "·强制只读" : ""}]` : ""}${configs.length === 1 ? "（首个连接已设为默认）" : ""}`, "success");
  };

  // ── 编辑数据库连接 ──────────────────────────────
  const editDbConfig = async (ctx: any, original: ConnConfig) => {
    const currentUrl = registry.get(original.type)!.displayUrl(original);
    const prefill = [
      `名称: ${original.name}`,
      `URL: ${currentUrl}`,
      `账号: ${original.username}`,
      `密码: ${original.password || ""}`,
      `环境标签: ${original.envTag ?? ""}`,
      `强制只读: ${original.forceReadonly ? "是" : "否"}`,
      `说明: ${original.description || ""}`,
    ].join("\n");

    const result = await ctx.ui.editor("编辑数据库连接（修改后保存，留空则保持原值）", prefill);
    if (!result) return;

    // 解析编辑结果
    const lines = result.split("\n");

    function getValue(key: string): string | undefined {
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith(key + ":")) {
          return trimmed.slice(key.length + 1).trim();
        }
      }
      return undefined;
    }

    const name = getValue("名称") || original.name;
    const url = getValue("URL") || currentUrl;

    const parsed = parseDbUrl(url);
    if (!parsed) {
      ctx.ui.notify("JDBC URL 格式无法识别。", "error");
      return;
    }

    const username = getValue("账号") || original.username || "";
    const password = getValue("密码") ?? original.password ?? "";
    const descRaw = getValue("说明");
    const description = descRaw === "" ? undefined : (descRaw || original.description);

    // 环境标签/强制只读（行缺省=保持原值；标签仅接受 dev/test/prod，其余/清空=去除标签）
    const envRaw = getValue("环境标签")?.trim().toLowerCase();
    const envTag = envRaw === undefined || envRaw === ""
      ? (envRaw === "" ? undefined : original.envTag)
      : (["dev", "test", "prod"].includes(envRaw) ? envRaw as ConnConfig["envTag"] : original.envTag);
    const roRaw = getValue("强制只读")?.trim();
    const forceReadonly = roRaw === undefined ? original.forceReadonly : roRaw === "是";

    const updated: ConnConfig = {
      ...original,
      name,
      type: parsed.dialectId,
      host: parsed.host,
      port: parsed.port,
      username,
      password,
      database: parsed.database,
      options: parsed.options ?? original.options, // displayUrl 不带查询参数，保留原 options（authSource 等）
      envTag,
      forceReadonly,
      description,
    };

    const all = loadForWrite(ctx);
    if (!all) return;
    if (updated.name !== original.name && all.some((c) => c.id !== original.id && c.name === updated.name)) {
      ctx.ui.notify(`已存在同名配置: ${updated.name}`, "error");
      return;
    }

    const idx = all.findIndex((c) => c.id === original.id);
    if (idx < 0) {
      ctx.ui.notify("找不到原配置", "error");
      return;
    }
    all[idx] = updated;
    saveConfigs(all);
    ctx.ui.notify(`已更新: ${updated.name}`, "success");

    // 编辑后自动回测（v1.1 UX 共识 Q1）：结果回写 lastTest，不阻塞保存
    const testDialect = registry.get(updated.type)!;
    ctx.ui.notify(`正在测试 ${testDialect.label} 连接...`, "info");
    const test = await testDialect.testConnection(toRuntimeConfig(updated, testDialect.defaultPort));
    recordTestResult(updated.name, test);
    ctx.ui.notify(
      test.success
        ? `✓ 连接正常 (${test.version ?? "?"}, ${test.latency ?? "?"})`
        : `⚠ 已保存，但连接测试失败: ${test.error}`,
      test.success ? "success" : "error",
    );
  };

  // ── 选择数据库公共操作 ────────────────────────────

  const selectDbConfig = async (ctx: any, configs: ConnConfig[], title: string): Promise<ConnConfig | undefined> => {
    if (configs.length === 0) {
      ctx.ui.notify("尚无数据库连接", "info");
      return undefined;
    }
    const { list, map } = buildDisplayList(configs);
    const choice = await ctx.ui.select(title, list);
    return choice ? map.get(choice) : undefined;
  };

  const showDbList = (ctx: any, configs: ConnConfig[]) => {
    if (configs.length === 0) {
      ctx.ui.notify("尚无数据库连接", "info");
      return;
    }
    const lines = configs.map((c) => `  ${connSummaryLine(c)}`);
    ctx.ui.notify(`数据库连接 (${configs.length}):\n${lines.join("\n")}`, "info");
  };

  const deleteDbConfig = async (ctx: any, configs: ConnConfig[]) => {
    const target = await selectDbConfig(ctx, configs, "选择要删除的连接");
    if (!target) return;
    const ok = await ctx.ui.confirm("确认删除", `确定删除数据库连接 ${target.name}？`);
    if (!ok) return;
    const all = loadForWrite(ctx);
    if (!all) return;
    saveConfigs(all.filter((c) => c.id !== target.id));
    ctx.ui.notify(`已删除: ${target.name}`, "success");
  };

  // ── 选择数据库后操作菜单（循环，执行后留在当前界面）───
  // 菜单执行路径改走 registry + policy（deny 展示 reason；确认策略与工具一致——有意的行为变更）
  const showDbActions = async (ctx: any, config: ConnConfig) => {
    while (true) {
    const actions = [
      "📝 执行查询",
      "📋 列出表",
      "🔍 查看详情",
      "🧪 测试连接",
      config.isDefault ? "⭐ 取消默认" : "⭐ 设为默认",
      "✏️ 编辑",
      "🗑️ 删除",
      "← 返回",
    ];
    const choice = await ctx.ui.select(`选择操作 - ${config.name}${config.isDefault ? "（默认）" : ""}`, actions);
    if (!choice || choice === "← 返回") return;

    if (choice.startsWith("⭐")) {
      const all = loadForWrite(ctx);
      if (!all) return;
      saveConfigs(setDefaultConfig(all, config.isDefault ? "" : config.id));
      ctx.ui.notify(config.isDefault ? `已取消默认: ${config.name}` : `已设为默认: ${config.name}`, "success");
      return;
    } else if (choice === "📝 执行查询") {
      const sql = (await ctx.ui.input("输入 SQL 语句", ""))?.trim();
      if (!sql) return;
      const cfg = loadPluginConfig();
      const dialect = registry.get(config.type)!;
      const effRo = effectiveReadonly(cfg.ai_readonly, config); // 连接级强制只读生效（v1.2 Q3）
      const verdict = dialect.isAllowed(sql, effRo);
      const action = decide(verdict, effRo, cfg.confirm_before_exec, verdict.highRisk === true);
      if (action === "deny") {
        ctx.ui.notify(`不允许执行: ${verdict.reason}`, "error");
        continue;
      }
      if (action === "confirm") {
        const ok = await confirmSqlExecution(ctx, {
          summary: verdict.summary,
          sql,
          database: config.name,
          type: config.type,
        });
        if (!ok) continue;
      }
      // 菜单路径与工具路径共用同一份审计（此前菜单执行完全无审计）
      if (verdict.isWrite) {
        const denied = auditWrite({
          cfg, config, summary: verdict.summary, reason: "（/db 菜单执行，未填理由）",
          sql, readonly: effRo, ctx,
        });
        if (denied) { ctx.ui.notify(denied, "error"); continue; }
      }
      ctx.ui.notify("正在执行查询...", "info");
      const result = await dialect.executeOn(toRuntimeConfig(config, dialect.defaultPort), sql, {
        readonly: effRo, maxRows: cfg.max_rows, timeoutSec: cfg.query_timeout,
      });
      if (result.success) {
        recordLastUsed(config.name);
        const lines = [`查询完成 (${result.duration})`, `返回 ${result.rowCount} 行`];
        if (result.columns && result.columns.length > 0) {
          lines.push("列: " + result.columns.join(", "));
        }
        if (result.rows && result.rows.length > 0) {
          const preview = result.rows.slice(0, 10).map((r) => JSON.stringify(r)).join("\n");
          lines.push("数据预览:\n" + preview);
          if (result.rows.length > 10) {
            lines.push(`... 还有 ${result.rows.length - 10} 行`);
          }
          if (result.rows.length > 50 || result.truncated) {
            try {
              const exp = writeQueryExport(result.columns ?? [], result.rows, `db-menu-${config.name.replace(/[^\w.-]/g, "_")}`);
              lines.push(`已导出取回的结果 (${result.rows.length} 行): ${exp.csvPath} | ${exp.jsonPath}`);
            } catch { /* 导出失败不影响主结果 */ }
          }
        }
        if (result.truncated) {
          lines.push("（结果已达 maxRows 上限截断，服务端仍有更多数据未取回）");
        }
        ctx.ui.notify(lines.join("\n"), "info");
      } else {
        ctx.ui.notify(`查询失败: ${result.error}`, "error");
      }
    } else if (choice === "🧪 测试连接") {
      const dialect = registry.get(config.type)!;
      ctx.ui.notify(`正在测试 ${dialect.label} 连接...`, "info");
      const result = await dialect.testConnection(toRuntimeConfig(config, dialect.defaultPort));
      recordTestResult(config.name, result);
      ctx.ui.notify(
        result.success
          ? `✓ 连接正常 (${result.version ?? "?"}, ${result.latency ?? "?"})`
          : `✗ 连接失败: ${result.error}`,
        result.success ? "success" : "error",
      );
      continue;
    } else if (choice === "📋 列出表") {
      const dialect = registry.get(config.type)!;
      const result = await dialect.listTables(toRuntimeConfig(config, dialect.defaultPort));
      if (result.success && result.tables) {
        const lines = result.tables.map((t) => {
          const schema = t.schema ? `${t.schema}.` : "";
          const desc = t.description ? ` - ${t.description}` : "";
          return `${schema}${t.name} (${t.type})${desc}`;
        });
        ctx.ui.notify(`共 ${result.count} 张表:\n` + lines.join("\n"), "info");
      } else {
        ctx.ui.notify(`获取表列表失败: ${result.error}`, "error");
      }
    } else if (choice === "🔍 查看详情") {
      const dialect = registry.get(config.type)!;
      const url = dialect.displayUrl(config);
      const parts = [
        `【名称】 ${config.name}`,
        `【类型】 ${dialect.label}`,
        `【JDBC URL】 ${url}`,
        `【账号】 ${config.username}`,
      ];
      if (config.description) parts.push(`【说明】 ${config.description}`);
      parts.push(`【创建时间】 ${config.createdAt}`);
      ctx.ui.notify(parts.join("\n"), "info");
    } else if (choice === "✏️ 编辑") {
      await editDbConfig(ctx, config);
    } else if (choice === "🗑️ 删除") {
      const ok = await ctx.ui.confirm("确认删除", `确定删除数据库连接 ${config.name}？`);
      if (!ok) continue;
      const all = loadForWrite(ctx);
      if (!all) continue;
      saveConfigs(all.filter((c) => c.id !== config.id));
      ctx.ui.notify(`已删除: ${config.name}`, "success");
      return;
    }
    }
  };

  // ── 插件全局配置菜单 ────────────────────────────
  const showPluginConfigMenu = async (ctx: any) => {
    const cfg = loadPluginConfig();
    ctx.ui.notify(`当前设置:\n${getConfigSummary(cfg)}`, "info");
    await editPluginConfig(ctx, cfg);
  };

  const editPluginConfig = async (ctx: any, cfg: PluginConfig) => {
    const fields = [
      {
        key: "ai_readonly" as const,
        label: "AI 只读模式",
        current: cfg.ai_readonly ? "是" : "否",
        options: ["是", "否"],
      },
      {
        key: "confirm_before_exec" as const,
        label: "执行确认",
        current:
          cfg.confirm_before_exec === "never" ? "不确认" :
          cfg.confirm_before_exec === "write" ? "写操作确认" : "每次都确认",
        options: ["不确认", "写操作确认", "每次都确认"],
        valueMap: { "不确认": "never" as const, "写操作确认": "write" as const, "每次都确认": "always" as const },
      },
      {
        key: "max_rows" as const,
        label: "最大行数",
        current: String(cfg.max_rows),
      },
      {
        key: "query_timeout" as const,
        label: "查询超时(s)",
        current: String(cfg.query_timeout),
      },
      {
        key: "audit_enabled" as const,
        label: "审计日志",
        current: cfg.audit_enabled ? "是" : "否",
        options: ["是", "否"],
      },
    ];

    // 选择要修改的字段
    const fieldLabels = fields.map((f) => `${f.label}（当前: ${f.current}）`);
    fieldLabels.push("✅ 完成修改");

    const newCfg = { ...cfg };

    while (true) {
      const pick = await ctx.ui.select("选择要修改的设置项", fieldLabels);
      if (!pick || pick === "✅ 完成修改") break;

      const idx = fieldLabels.indexOf(pick);
      if (idx < 0) break;
      const field = fields[idx];

      if (field.options) {
        // 枚举型 -> 选择
        const val = await ctx.ui.select(`选择 ${field.label}`, field.options);
        if (!val) continue;
        if (field.valueMap) {
          (newCfg as any)[field.key] = (field.valueMap as Record<string, unknown>)[val];
        } else {
          (newCfg as any)[field.key] = val === "是";
        }
      } else {
        // 数字型 -> 输入
        const input = await ctx.ui.input(`${field.label}（当前: ${field.current}）`, field.current);
        if (!input) continue;
        const num = parseInt(input, 10);
        if (isNaN(num) || num <= 0) {
          ctx.ui.notify("请输入正整数", "error");
          continue;
        }
        (newCfg as any)[field.key] = num;
      }

      // 更新 fieldLabels 中的当前值
      const updatedFields = fields.map((f) => {
        const val = (newCfg as any)[f.key];
        const display =
          f.key === "ai_readonly" || f.key === "audit_enabled" ? (val ? "是" : "否") :
          f.key === "confirm_before_exec" ?
            (val === "never" ? "不确认" : val === "write" ? "写操作确认" : "每次都确认") :
            String(val);
        return `${f.label}（当前: ${display}）`;
      });
      updatedFields.push("✅ 完成修改");
      fieldLabels.length = 0;
      fieldLabels.push(...updatedFields);
    }

    savePluginConfig(newCfg);
    ctx.ui.notify(`设置已保存\n${getConfigSummary(newCfg)}`, "success");
  };

  // ── 系统提示注入：每轮告知 AI 可用数据库列表 ──────
  // 解决 AI 不知道有哪些数据库连接、database 参数只能靠猜的问题。

  pi.on("before_agent_start", async (event) => {
    return {
      systemPrompt: event.systemPrompt + "\n\n" + buildDbListHint(loadConfigs(), loadPluginConfig()),
    };
  });

  // ── 注册 6 个工具（给 LLM 调用） ──────────────────
  // 注：pi 的 AgentToolResult.details 为必填字段（registerTool 的 TDetails 默认 unknown）。
  // 本插件工具没有结构化详情，故在返回对象里统一显式写 details: undefined——与"完全不提供该字段"
  // 在运行时等价：宿主读取走可选链（result.details?.x）、合并判定用 `!== undefined`，
  // 且 JSON 序列化会跳过 undefined 值。

  // 解析工具 database 参数：缺省走默认连接（Spec §11.1）；无默认则报错指引
  function resolveTargetDb(name: string | undefined): { config?: ConnConfig; error?: string } {
    const configs = loadConfigs();
    let config: ConnConfig | undefined;
    if (name === undefined || name === "") {
      config = getDefaultConfig(configs);
      if (!config) {
        return { error: `未指定 database 且无默认连接。可用数据库: ${configs.map((c) => c.name).join(", ") || "无"}。可在 /db 菜单「设为默认」，或在调用时显式传 database 参数。` };
      }
      return { config };
    }
    config = findConfig(configs, name);
    if (!config) {
      return { error: `数据库 "${name}" 未找到。可用数据库: ${configs.map((c) => c.name).join(", ") || "无"}。database 参数应使用系统提示「可用数据库」列表中的名称。` };
    }
    return { config };
  }

  // 工具 1: query_database
  pi.registerTool({
    name: "query_database",
    label: "数据库查询",
    description: "执行语句，支持关系型（PostgreSQL/MySQL/Oracle/达梦）/ Redis / Elasticsearch / MongoDB / Neo4j / Hive / Spark 十种数据库，返回执行结果。支持读和写，写操作受确认策略约束且必须附 reason 执行理由（动机+影响范围），用户确认框将展示该理由；是否允许写以及是否需确认，以系统提示中的当前数据库工具执行策略为准。DROP TABLE/DATABASE/SCHEMA 始终禁止；其余 DDL、授权、会话设置属于高风险写，即使确认策略为「不确认」也会确认。MongoDB 的 sql 参数填 JSON 命令信封（db.runCommand 形态，如 {\"find\":\"users\",\"filter\":{}}）；Neo4j 填 Cypher（如 MATCH (n:Person) RETURN n LIMIT 10）。",
    promptSnippet: "执行 SQL 语句。先根据系统提示中的当前数据库工具执行策略判断是否允许写操作；写操作必须在 reason 参数说明动机与影响范围（如\"将status=2的历史订单归档，预计影响1.2万行\"），否则会被拒绝。database 参数取系统提示「可用数据库」列表中的名称（缺省走默认连接）。使用 list_tables 查看表结构后再编写 SQL。",
    parameters: Type.Object({
      database: Type.Optional(Type.String({ description: "数据库连接名称（取系统提示「可用数据库」列表中的名称；缺省走默认连接）" })),
      sql: Type.String({ description: "语句；关系型填 SQL，MongoDB 填 JSON 命令信封，Redis 填命令（切库把 SELECT <db> 写在命令开头，如 SELECT 15 SCAN 0 COUNT 10；单独 SELECT 15 只报该库 key 数，因为每次查询都是新连接），ES 填 DSL，Neo4j 填 Cypher" }),
      reason: Type.Optional(Type.String({ description: "执行理由，写操作必填：动机+影响范围（如\"将status=2的历史订单归档，预计影响1.2万行\"）。读操作无需填写" })),
    }),
    async execute(_toolCallId: string, params: { database?: string; sql: string; reason?: string }, _signal: any, _onUpdate?: any, ctx?: any) {
      const cfg = loadPluginConfig();

      const target = resolveTargetDb(params.database);
      if (target.error || !target.config) {
        return { details: undefined,
          content: [{ type: "text" as const, text: target.error ?? "未找到数据库配置" }],
        };
      }
      const config = target.config;

      // 生效只读 = 全局只读 ∨ 连接级强制只读（v1.1 UX 共识 Q3）
      const effectiveReadOnly = effectiveReadonly(cfg.ai_readonly, config);

      // verdict 流程（策略层统一裁决，含 DROP 硬限制与只读检查）：
      // verdict = dialect.isAllowed(sql, readonly) → decide → deny/confirm/run
      const dialect = registry.get(config.type);
      if (!dialect) {
        return { details: undefined,
          content: [{ type: "text" as const, text: `数据库类型 "${config.type}" 暂不支持。` }],
        };
      }
      const verdict = dialect.isAllowed(params.sql, effectiveReadOnly);
      const action = decide(verdict, effectiveReadOnly, cfg.confirm_before_exec, verdict.highRisk === true);
      if (action === "deny") {
        const note = !cfg.ai_readonly && config.forceReadonly === true
          ? `（连接 ${config.name} 已设置强制只读）`
          : "";
        return { details: undefined,
          content: [{ type: "text" as const, text: (verdict.reason ?? "该操作不被允许。如需修改，请执行 /db config 更改配置。") + note }],
        };
      }
      // 写操作强制附执行理由（v1.1 UX 共识 Q1/Q3：与确认策略解耦；缺 reason 拒绝并引导 AI 补充）
      if (writeRequiresReason(verdict, params.reason)) {
        return { details: undefined,
          content: [{ type: "text" as const, text: "写操作必须附执行理由：请在 reason 参数中说明动机与影响范围（如\"将status=2的历史订单归档，预计影响1.2万行\"），补充后重试。" }],
        };
      }
      if (action === "confirm") {
        if (!ctx?.hasUI) {
          return { details: undefined,
            content: [{ type: "text" as const, text: "当前环境无法弹出确认对话框，已取消 SQL 执行。请在有界面的环境中操作。" }],
          };
        }
        const ok = await confirmSqlExecution(ctx, {
          reason: params.reason,
          summary: verdict.summary,
          database: config.name,
          sql: params.sql,
          type: config.type,
        });
        if (!ok) {
          return { details: undefined,
            content: [{ type: "text" as const, text: "用户取消了 SQL 执行。" }],
          };
        }
        // 用户确认，继续执行
      }

      // 写操作审计：生产/强制只读连接**先落盘再执行**（fail-closed），普通连接按 audit_enabled
      if (verdict.isWrite) {
        const denied = auditWrite({
          cfg, config, summary: verdict.summary, reason: params.reason,
          sql: params.sql, readonly: effectiveReadOnly, ctx,
        });
        if (denied) {
          return { details: undefined, content: [{ type: "text" as const, text: denied }] };
        }
      }

      const result = await dialect.executeOn(
        toRuntimeConfig(config, dialect.defaultPort),
        params.sql,
        { readonly: effectiveReadOnly, maxRows: cfg.max_rows, timeoutSec: cfg.query_timeout },
      );

      if (!result.success) {
        return { details: undefined,
          content: [{ type: "text" as const, text: `查询失败: ${result.error}` }],
        };
      }

      recordLastUsed(config.name);
      let text = `查询完成 (${result.duration})，返回 ${result.rowCount} 行\n`;
      if (result.columns && result.columns.length > 0) {
        text += `列: ${result.columns.join(", ")}\n\n`;
      }
      if (result.rows && result.rows.length > 0) {
        // 格式化为表格文本
        const header = result.columns?.join(" | ") || "";
        const separator = result.columns?.map(() => "---").join(" | ") || "";
        const rows = result.rows.slice(0, 50).map((r) => r.join(" | "));
        text += [header, separator, ...rows].join("\n");
        if (result.rows.length > 50) {
          text += `\n... 还有 ${result.rows.length - 50} 行（本次共取回 ${result.rows.length} 行）`;
        }
        // 取回行数超展示上限，或被 maxRows 截断时落盘 /tmp（CSV+JSON），只回路径不贴全量
        if (result.rows.length > 50 || result.truncated) {
          try {
            const exp = writeQueryExport(result.columns ?? [], result.rows, `db-query-${config.name.replace(/[^\w.-]/g, "_")}`);
            text += `\n已导出取回的结果 (${result.rows.length} 行): ${exp.csvPath} | ${exp.jsonPath}`;
          } catch { /* 导出失败不影响主结果 */ }
        }
        if (result.truncated) {
          text += `\n（结果已达 maxRows 上限截断，服务端仍有更多数据未取回）`;
        }
      } else {
        text += "无数据返回。";
      }
      // 写操作理由随结果回显（v1.1 UX 共识 Q2：说了什么→做了什么闭环）
      if (verdict.isWrite) {
        text += `\n执行理由: ${params.reason}`;
      }

      return { details: undefined, content: [{ type: "text" as const, text }] };
    },
  });

  // 工具 2: list_tables
  pi.registerTool({
    name: "list_tables",
    label: "列出数据库表",
    description: "列出指定数据库中的所有表，包含 schema、表名、类型。支持 pattern 过滤。",
    promptSnippet: "列出数据库中的表（表上千时用 pattern 过滤，如 user%），了解表结构后再查询。database 参数取系统提示「可用数据库」列表中的名称（缺省走默认连接）。",
    parameters: Type.Object({
      database: Type.Optional(Type.String({ description: "数据库连接名称（取系统提示「可用数据库」列表中的名称；缺省走默认连接）" })),
      pattern: Type.Optional(Type.String({ description: "表名过滤模式，如 user% / order_*；缺省全量" })),
    }),
    async execute(_toolCallId: string, params: { database?: string; pattern?: string }, _signal: any) {
      const target = resolveTargetDb(params.database);
      if (target.error || !target.config) {
        return { details: undefined,
          content: [{ type: "text" as const, text: target.error ?? "未找到数据库配置" }],
        };
      }
      const config = target.config;

      const dialect = registry.get(config.type);
      if (!dialect) {
        return { details: undefined,
          content: [{ type: "text" as const, text: `数据库类型 "${config.type}" 暂不支持。` }],
        };
      }
      const result = await dialect.listTables(toRuntimeConfig(config, dialect.defaultPort), params.pattern);

      if (!result.success || !result.tables) {
        return { details: undefined,
          content: [{ type: "text" as const, text: `获取表列表失败: ${result.error}` }],
        };
      }
      recordLastUsed(config.name);

      const lines = result.tables.map((t) => {
        const schema = t.schema ? `${t.schema}.` : "";
        const desc = t.description ? ` - ${t.description}` : "";
        return `${schema}${t.name} (${t.type})${desc}`;
      });

      return { details: undefined,
        content: [{ type: "text" as const, text: `数据库 "${config.name}"${params.pattern ? `（pattern: ${params.pattern}）` : ""} 共 ${result.count} 张表:\n${lines.join("\n")}` }],
      };
    },
  });

  // 工具 3: describe_table
  pi.registerTool({
    name: "describe_table",
    label: "查看表结构",
    description: "查看指定表的列定义、类型、默认值、主键等。",
    promptSnippet: "查看表结构，了解列名和类型后编写精确的 SQL。database 参数取系统提示「可用数据库」列表中的名称（缺省走默认连接）。",
    parameters: Type.Object({
      database: Type.Optional(Type.String({ description: "数据库连接名称（取系统提示「可用数据库」列表中的名称；缺省走默认连接）" })),
      table: Type.String({ description: "表名（可带 schema，如 public.users）" }),
    }),
    async execute(_toolCallId: string, params: { database?: string; table: string }, _signal: any) {
      const target = resolveTargetDb(params.database);
      if (target.error || !target.config) {
        return { details: undefined,
          content: [{ type: "text" as const, text: target.error ?? "未找到数据库配置" }],
        };
      }
      const config = target.config;

      const dialect = registry.get(config.type);
      if (!dialect) {
        return { details: undefined,
          content: [{ type: "text" as const, text: `数据库类型 "${config.type}" 暂不支持。` }],
        };
      }
      const result = await dialect.describeTable(toRuntimeConfig(config, dialect.defaultPort), params.table);

      if (!result.success || !result.columns) {
        return { details: undefined,
          content: [{ type: "text" as const, text: `获取表结构失败: ${result.error}` }],
        };
      }
      recordLastUsed(config.name);

      const lines = [`表: ${params.table}`, `共 ${result.count} 列\n`];
      // 表头
      lines.push("列名 | 类型 | 可空 | 默认值 | 主键 | 说明");
      lines.push("--- | --- | --- | --- | --- | ---");
      for (const col of result.columns) {
        lines.push(
          `${col.name} | ${col.type} | ${col.nullable ? "YES" : "NO"} | ${col.default ?? ""} | ${col.primaryKey ? "✓" : ""} | ${col.comment || ""}`
        );
      }

      return { details: undefined,
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    },
  });

  // 工具 4: scan_project_configs（v1.3.0：返回项目文件树，提取交给会话模型）
  pi.registerTool({
    name: "scan_project_configs",
    label: "扫描项目数据库配置",
    description: "获取项目文件树，供 AI 自行定位并阅读数据库连接配置文件（任意语言：Spring/Py/Go/TS/Rust 的 yml/toml/env/ini/json 等均覆盖）。本身不做提取；提取结果用 db_scan_save 提交。path 相对会话工作目录（ctx.cwd）解析，按真实路径（realpath）强制限定在该子树内。",
    promptSnippet: "当用户说「连一下这个项目的数据库」「帮我把这项目的库配上」「/db scan 配置pg」等时调用第 1 步。返回项目文件树后：自己判断哪些文件可能含数据库连接配置（用户指了类型就只找该类型），用自带读文件工具阅读，提取连接候选（类型/host/端口/库名/账号/密码），然后调用 db_scan_save 提交。path 相对会话工作目录解析，必须在会话工作目录子树内。",
    promptGuidelines: [
      "扫描建连（scan_project_configs → db_scan_save）先定位「当前生效的环境」再取配置：Spring 项目读 application.yml/bootstrap.yml 与 pom.xml 的 profiles（Maven 的 @xxx@ 占位符真值在 pom.xml 的 <profile><properties> 里）；同仓库常并存 dev/test/devops/prod/dm 多套配置，读错 profile 会拿到废弃库。",
      "配置指向配置中心（nacos/apollo/spring-cloud-config）时以远端为准：仓库里签入的 *_配置副本.yaml 常已过期，远端与本地冲突时用远端值；每个候选的 source 写清「生效 profile + 来源文件/dataId」。",
      "能连通只证明库存在且凭据有效，不等于它属于当前环境：来源可疑（非生效 profile、环境无法确定）的候选不要提交，先向用户确认。插件按确定性规则给每个候选评级并随工具返回（🟢 source 含远端证据 URL/dataId、🟡 本地文件带环境标识或仅自述配置中心、🔴 无环境标识或本批跨环境冲突），汇报结果时必须如实转述评级与理由，不得把 🟡/🔴 说成已核实；从远端拉的候选请在 source 里写明 dataId 或 URL。",
    ],
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "扫描根目录，缺省为会话工作目录；强制限定在会话工作目录子树内（按真实路径判定，指向子树外的软链同样被拒，越界拒绝）" })),
    }),
    async execute(_toolCallId: string, params: { path?: string }, _signal: any, _onUpdate?: any, ctx?: any) {
      // 锚点取会话 cwd（ctx.cwd）。缺失时 **fail-closed**：用 process.cwd() 兜底等于把红线
      // 钉在宿主目录上（pi-web 下就是 pi-web 包目录），正是本版修掉的错锚点
      const anchor = sessionCwdOf(ctx);
      if (!anchor) {
        return { details: undefined,
          content: [{ type: "text" as const, text: "扫描失败: 无法获取会话工作目录（ctx.cwd 缺失）——拒绝在未知锚点下扫描。" }],
        };
      }
      try {
        const tree = collectTree(params.path ?? ".", anchor);
        const text = [
          `项目根目录: ${tree.root}（文件总数 ${tree.total}${tree.truncated ? "，已截断展示前 " + tree.lines.length + " 条" : ""}）`,
          ...(tree.depthCapped ? [`⚠️ 文件树可能不完整：有目录未展开（超过 ${MAX_DEPTH} 层或目录数上限）——可把更深的子目录作为 path 再扫一次`] : []),
          "",
          "文件树（相对路径，浅层优先）：",
          ...tree.lines,
          "",
          "下一步（必须执行）：",
          "1. 先定位「当前生效的环境」，再看文件：Spring 项目看 application.yml/bootstrap.yml 与 pom.xml 的 profiles（Maven 的 @xxx@ 占位符真值在 pom.xml 的 <profile><properties> 里），确定生效 profile（如 devops）与生效配置文件（如 application-devops.yml）——同仓库常并存 dev/test/devops/prod/dm 多套配置，读错 profile 会拿到废弃库；再判断哪些文件可能包含数据库连接配置——任意语言/格式都算：Spring application*.yml、Python settings/config.py、Go config.yaml、Node .env、Rust .env+config.toml、docker-compose、K8s manifest 等；",
          "2. 用你的读文件工具阅读生效 profile 的文件；若 bootstrap.yml/application.yml 指向配置中心（nacos/apollo/spring-cloud-config），必须以远端配置为准（仓库里签入的副本常已过期）——例如 Nacos：先用 POST {server}/nacos/v1/auth/login（form: username/password）拿 accessToken，再 GET {server}/nacos/v1/cs/configs?dataId=<服务名>.yaml&group=<group>&tenant=<namespace-id>&accessToken=<token>；远端与本地冲突时以远端为准；",
          "3. 从生效配置中提取连接候选：dialectId（postgresql/mysql/oracle/dm/redis/elasticsearch/mongodb/neo4j/hive/spark）、host、port、database、username、password、url（如有完整连接串）、source（写清「生效 profile + 来源文件/dataId」，如 pom.xml#devops → application-devops.yml）；用户指定了类型（如「配置pg」）就只提取该类型；来源可疑（非生效 profile、环境无法确定）的候选不要提交，先向用户确认；",
          "4. 调用 db_scan_save 提交候选数组。带 url 的候选必须能被对应方言解析，编造的 url 会被拒绝；",
          "5. 工具会弹确认框让用户逐个确认并补录密码，把工具返回的保存结果汇报给用户。",
        ].join("\n");
        return { details: undefined, content: [{ type: "text" as const, text }] };
      } catch (err) {
        return { details: undefined,
          content: [{ type: "text" as const, text: `扫描失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  });

  // 工具 4b: db_scan_save（v1.3.0：AI 提交提取的候选，弹框确认后写盘——会话内闭环）
  pi.registerTool({
    name: "db_scan_save",
    label: "保存扫描到的数据库连接",
    description: "接收 AI 从项目配置提取的数据库连接候选数组，逐个弹确认框（用户确认+补录缺字段+测试连接）后写盘。绝不静默建连；url 与类型矛盾的候选会被拒绝（防幻觉）。",
    promptSnippet: "在 scan_project_configs 之后调用。candidates 传候选数组，每项含 dialectId/host/port/database/username/password/url/source；被拒绝的候选根据返回的 rejected 原因修正后可重提；把每个候选的保存结果（已保存/已跳过/失败）汇报给用户。",
    parameters: Type.Object({
      candidates: Type.Array(Type.Object({
        dialectId: Type.String({ description: "数据库类型：postgresql/mysql/oracle/dm/redis/elasticsearch/mongodb/neo4j/hive/spark" }),
        host: Type.Optional(Type.String({ description: "主机（无 url 时必填）" })),
        port: Type.Optional(Type.Union([Type.Number(), Type.String()], { description: "端口" })),
        database: Type.Optional(Type.String({ description: "库名/schema（按类型语义）" })),
        username: Type.Optional(Type.String({ description: "账号" })),
        password: Type.Optional(Type.String({ description: "密码（缺失时确认框会引导用户补录）" })),
        url: Type.Optional(Type.String({ description: "完整连接串（可选，提供时必须能被方言解析，否则整条拒绝）" })),
        name: Type.Optional(Type.String({ description: "连接名称（缺省自动生成）" })),
        source: Type.Optional(Type.String({ description: "来源描述。本地文件写「生效 profile + 来源文件」，如 pom.xml#devops → application-devops.yml；从配置中心拉的必须写远端证据（远端 URL 或 dataId=），否则只能评为 🟡。插件按此评级并在确认框展示，缺失/无环境标识评为 🔴" })),
      }), { description: "连接候选数组" }),
    }),
    async execute(_toolCallId: string, params: { candidates: unknown[] }, _signal: any, _onUpdate?: any, ctx?: any) {
      if (!ctx?.ui) {
        return { details: undefined, content: [{ type: "text" as const, text: "db_scan_save 需要交互式会话（ctx.ui 不可用）。请引导用户在终端执行 /db add 手动添加。" }] };
      }
      const { candidates, rejected } = validateCandidates(params.candidates, new Set(loadConfigs().map((c) => c.name)));
      const lines: string[] = [];
      if (rejected.length > 0) {
        lines.push(`⛔ ${rejected.length} 个候选被拒绝（疑似编造或字段矛盾，请修正后重提）：`, ...rejected.map((r) => "  - " + r), "");
      }
      if (candidates.length === 0) {
        lines.push(rejected.length > 0 ? "没有可保存的候选。" : "未收到有效候选（candidates 需为数组，每项含 dialectId+host）。",
          "提示：从配置文件原文提取后重试；确认方言取值在支持列表内。");
        return { details: undefined, content: [{ type: "text" as const, text: lines.join("\n") }] };
      }
      lines.push(`收到 ${candidates.length} 个连接候选，逐个确认：`, ...candidates.map(candidateLine), "");
      const results: string[] = [];
      for (const cand of candidates) {
        try {
          const r = await confirmAndSaveCandidate(ctx, cand);
          const trustLine = `${TRUST_GLYPH[cand.trust.level]}${TRUST_LABEL[cand.trust.level]}（环境: ${cand.trust.env ?? "未知"}）`;
          // 理由一并回传：promptGuidelines 要求模型如实转述评级与理由，模型看不到就无从转述
          const why = cand.trust.reasons.length ? `\n      ${cand.trust.reasons.join("；")}` : "";
          results.push(`${SCAN_GLYPH[cand.status]} ${cand.partial.name} (${cand.dialectId}): ${r === "saved" ? "已保存" : r === "skipped" ? "用户跳过" : "连接失败未保存"} ${trustLine}${why}`);
        } catch (err) {
          results.push(`❌ ${cand.partial.name} (${cand.dialectId}): 异常 ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      lines.push("", "保存结果：", ...results.map((r) => "  - " + r));
      return { details: undefined, content: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  });

  // 工具 5: db_connections（v1.1 UX 共识 Q5：AI 自查连接清单与环境标签，识别生产库）
  pi.registerTool({
    name: "db_connections",
    label: "列出数据库连接",
    description: "列出所有已配置的数据库连接（名称/类型/环境标签/默认标记/最近测试结果/连接地址，不含密码）。用于确认可用连接、识别生产库。增删改连接需用户在终端执行 /db。",
    promptSnippet: "当用户提到某个环境（如“生产库”）或不确定该用哪个连接时，先调用本工具确认连接清单再查询；database 参数应使用返回列表中的名称。",
    parameters: Type.Object({}),
    async execute() {
      const configs = loadConfigs();
      if (configs.length === 0) {
        return { details: undefined,
          content: [{ type: "text" as const, text: "尚无数据库连接。请引导用户在终端执行 /db add 或 /db scan 建连。" }],
        };
      }
      const lines = configs.map((c) => {
        const marks = [c.isDefault ? "⭐默认" : "", envTagLabel(c)].filter(Boolean).join(" ");
        const test = c.lastTest
          ? `测试 ${formatRelativeTime(c.lastTest.at)} ${c.lastTest.ok ? "✓" : "✗"}${c.lastTest.latency ? " " + c.lastTest.latency : ""}${c.lastTest.version ? " · " + c.lastTest.version : ""}`
          : "未测试";
        const used = c.lastUsedAt ? `上次使用 ${formatRelativeTime(c.lastUsedAt)}` : "";
        const url = registry.get(c.type)?.displayUrl(c) ?? "";
        return `- ${c.name} [${shortTypeLabel(c.type)}]${marks ? " " + marks : ""} - ${fullTypeLabel(c.type)}${c.database ? " · 库: " + c.database : ""} · ${url} · ${test}${used ? " · " + used : ""}${c.description ? " · " + c.description : ""}`;
      });
      return { details: undefined,
        content: [{ type: "text" as const, text: `共 ${configs.length} 个连接：\n${lines.join("\n")}\n\n标注 [prod·强制只读] 的连接永远只读（即使全局允许写操作）。` }],
      };
    },
  });

  // ── 注册 /db 命令（给用户管理连接） ──────────────
  pi.registerCommand("db", {
    description: "AI 接入数据库",
    handler: async (args: string, ctx: any) => {
      const sub = args.trim().toLowerCase();
      const configs = loadConfigs();

      if (!sub) {
        // 导航菜单：查看 / 编辑 / 新增 / 删除 / 设置
        const navActions = [
          "📋 打开连接",
          "⚡ 切换默认",
          "✏️ 编辑连接",
          "➕ 新增连接",
          "🔎 扫描建连（会话 AI）",
          "🗑️ 删除连接",
          "⚙️ 设置",
        ];
        const navChoice = await ctx.ui.select("数据库管理", navActions);
        if (!navChoice) return;

        if (navChoice === "⚙️ 设置") {
          await showPluginConfigMenu(ctx);
        } else if (navChoice === "📋 打开连接") {
          const config = await selectDbConfig(ctx, configs, "选择连接");
          if (config) await showDbActions(ctx, config);
        } else if (navChoice === "⚡ 切换默认") {
          // v1.1 UX 共识 Q1：两层直达，替代“打开→动作→设为默认”三层路径
          const configsNow = loadConfigs();
          if (configsNow.length === 0) {
            ctx.ui.notify("尚无数据库连接", "info");
          } else {
            const target = await selectDbConfig(ctx, configsNow, "设为默认连接（⭐ 为当前默认）");
            if (target) {
              if (target.isDefault) {
                ctx.ui.notify(`已是默认连接: ${target.name}`, "info");
              } else {
                const fresh = loadForWrite(ctx);
                if (fresh) {
                  saveConfigs(setDefaultConfig(fresh, target.id));
                  ctx.ui.notify(`默认连接已切换: ${target.name}`, "success");
                }
              }
            }
          }
        } else if (navChoice === "✏️ 编辑连接") {
          const config = await selectDbConfig(ctx, configs, "选择要编辑的连接");
          if (config) await editDbConfig(ctx, config);
        } else if (navChoice === "➕ 新增连接") {
          await addDbConfig(ctx);
        } else if (navChoice === "🔎 扫描建连（会话 AI）") {
          ctx.ui.notify("扫描建连已升级为会话 AI 驱动：请在对话框直接说「连一下这个项目的数据库」或「/db scan 配置pg」，\nAI 会读取项目配置文件并提取连接，在会话内弹框确认后建连。", "info");
        } else if (navChoice === "🗑️ 删除连接") {
          await deleteDbConfig(ctx, configs);
        }
      } else if (sub === "config" || sub === "c") {
        await showPluginConfigMenu(ctx);
      } else if (sub === "add" || sub === "new" || sub === "a") {
        await addDbConfig(ctx);
      } else if (sub === "edit" || sub === "e") {
        const config = await selectDbConfig(ctx, configs, "选择要编辑的连接");
        if (config) await editDbConfig(ctx, config);
      } else if (sub === "rm" || sub === "remove" || sub === "del" || sub === "delete" || sub === "d") {
        await deleteDbConfig(ctx, configs);
      } else if (sub === "scan") {
        // /db scan [自然语言]：提取已迁移到会话 AI（正则引擎已废弃），终端仅引导
        ctx.ui.notify("扫描建连已升级为会话 AI 驱动：请在对话框直接说「连一下这个项目的数据库」或「/db scan 配置pg」。\nAI 会读取项目配置文件（任意语言）提取连接，在会话内弹框确认后建连。", "info");
      } else if (sub === "ls" || sub === "list") {
        showDbList(ctx, configs);
      } else {
        ctx.ui.notify(
          "用法: /db [add|edit|rm|ls|scan|config]\n" +
          "  add    新增数据库连接\n" +
          "  edit   编辑连接\n" +
          "  rm     删除连接\n" +
          "  ls     列出所有连接\n" +
          "  scan   扫描已迁移到会话 AI：在对话框说「连一下这个项目的数据库」\n" +
          "  config 查看/修改插件设置\n" +
          "  默认    打开管理菜单（查看/编辑/新增/扫描/删除/设置）",
          "info"
        );
      }
    },
  });
}