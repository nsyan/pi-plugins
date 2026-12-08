/**
 * `pi-feishu doctor` 的实现（bin/pi-feishu.mjs 只负责用 tsx 起它）。
 *
 * 为什么搬进 TS：bin 里原来是 `await import("../src/core/config.ts")` —— 仓库里跑靠
 * Node 22 的 type stripping 能过，但**装在 node_modules 下时 Node 直接拒绝**：
 *   Stripping types is currently unsupported for files under node_modules
 * 于是真实 `pi install` 之后 doctor 有三项恒为 ❌（config 合法 / pi 包同版 / 索引可扫），
 * 而这恰好是用户排障时最依赖的三项。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, validateConfig } from "../core/config.js";
import { scanSessions } from "../core/session-index.js";
import { hostVersion } from "../pi/host-sdk.js";
import { loadHostSdk } from "../pi/host-sdk.js";
import { defaultConfigDir } from "../core/credentials.js";

const dir = process.env.FEISHU_CONFIG_DIR ?? defaultConfigDir();
const credsPath = join(dir, "credentials.json");
const configPath = join(dir, "config.json");

const readJSON = (p: string): any => JSON.parse(readFileSync(p, "utf8"));

type Row = [name: string, ok: boolean, detail?: string];

export async function runDoctor(): Promise<Row[]> {
  const rows: Row[] = [];
  const check = async (name: string, fn: () => Promise<string> | string): Promise<void> => {
    try {
      rows.push([name, true, await fn()]);
    } catch (e) {
      rows.push([name, false, (e as Error)?.message ?? String(e)]);
    }
  };

  await check("凭据文件 0600", () => {
    if (!existsSync(credsPath)) throw new Error("缺 credentials.json，先 setup 或 register-app");
    return readJSON(credsPath).appId;
  });

  await check("config 合法", () => {
    const errs = validateConfig(loadConfig(configPath));
    if (errs.length) throw new Error(errs.join("；"));
    return `defaultCwd=${loadConfig(configPath).defaultCwd || "(空)"}`;
  });

  await check("宿主 pi SDK 可加载（daemon 就是这么找的）", async () => {
    // 与 daemon 完全同一条解析路径：找不到就别指望服务能起来
    const m = await loadHostSdk();
    if (typeof m.createAgentSessionFromServices !== "function") throw new Error("缺少 createAgentSessionFromServices");
    return "ok";
  });

  await check("宿主 pi 版本", () => {
    const v = hostVersion();
    if (!v) throw new Error("找不到宿主 pi 包（设置 PI_PACKAGE_DIR）");
    // 只要求 ≥ 1.8.0（daemon 依赖的 SDK 契约从 1.8.0 起稳定），不写死等号
    const [maj, min] = v.split(".").map(Number);
    if (maj < 1 || (maj === 1 && min < 8)) throw new Error(`需要 ≥1.8.0，实际 ${v}`);
    return v;
  });

  await check("凭据可连（bot/info）", async () => {
    const Lark = await import("@larksuiteoapi/node-sdk");
    const c = readJSON(credsPath);
    const client = new Lark.Client({
      appId: c.appId,
      appSecret: c.appSecret,
      loggerLevel: Lark.LoggerLevel.error,
      ...(process.env.FEISHU_DOMAIN === "lark" ? { domain: Lark.Domain.Lark } : {}),
    });
    const r = await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
    const bot = r?.data?.bot ?? r?.bot;
    if (!bot) throw new Error(r?.msg ?? "无返回");
    return `${bot.app_name}（${bot.activate_status === 2 ? "已启用" : "未启用"}）`;
  });

  await check("会话索引可扫", () => {
    const n = scanSessions(join(homedir(), ".pi", "agent", "sessions")).length;
    return `${n} 个会话`;
  });

  await check("daemon 单实例锁", () => {
    const lock = join(dir, "daemon.lock");
    if (!existsSync(lock)) return "空闲";
    const pid = Number(readFileSync(lock, "utf8").trim().split(/\s+/)[1] ?? 0);
    return pid ? `被 pid=${pid} 持有` : "锁文件内容异常";
  });

  await check("Node ≥ 20", () => {
    const [a] = process.versions.node.split(".");
    if (Number(a) < 20) throw new Error(process.versions.node);
    return process.versions.node;
  });

  return rows;
}

/** CLI 入口：打印并给出退出码 */
export async function main(): Promise<void> {
  const rows = await runDoctor();
  for (const [name, ok, detail] of rows) console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
  process.exit(rows.every(([, ok]) => ok) ? 0 : 1);
}

// 直接 `tsx src/setup/doctor-cli.ts` 时自动跑；被 import（测试/嵌入）时只导出
const invokedDirectly = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (invokedDirectly) await main();
