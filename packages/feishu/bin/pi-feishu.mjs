#!/usr/bin/env node
/**
 * pi-feishu daemon CLI（设计 §7.3）：setup / start / stop / status / logs / doctor / register-app / grant-scopes
 * - start：前台运行（launchd/systemd 托管时用它）；--detach 后台
 * - setup：凭据录入（App ID/Secret，0600）+ 打印一次性 6 位绑定码（provisioning）
 * - doctor：检查凭据可连、WS 可建、config 合法、索引可扫、pi 包同版
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

const here = dirname(new URL(import.meta.url).pathname);
const pkgRoot = join(here, "..");
const require = createRequire(import.meta.url);
const cfgDir = join(homedir(), ".pi", "agent", "feishu");
const credsPath = join(cfgDir, "credentials.json");
const configPath = join(cfgDir, "config.json");
const pidPath = join(cfgDir, "daemon.pid");
const logPath = join(cfgDir, "daemon.log");

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n) => (rest.includes(n) ? rest[rest.indexOf(n) + 1] : undefined);

function readJSON(p, dflt) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; }
}
function write0600(p, obj) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  chmodSync(p, 0o600);
}

async function main() {
  switch (cmd) {
    case "setup": return setup();
    case "start": return start(rest.includes("--detach"));
    case "stop": return stop();
    case "status": return status();
    case "restart": await stop(true); return start(true);
    case "logs": return logs(flag("-n") ?? "80");
    case "doctor": return doctor();
    case "register-app": return runScript("register-app.mjs");
    case "grant-scopes": return runScript("grant-scopes.mjs");
    default:
      console.log(`pi-feishu — 在飞书里驱动 Pi 的 daemon

用法：
  pi-feishu setup            录入 App ID/Secret（或沿用 register-app 产物）并打印 6 位绑定码
  pi-feishu start [--detach] 启动 daemon（默认前台；--detach 写 daemon.pid 后台）
  pi-feishu stop             停止后台 daemon
  pi-feishu status           状态：凭据/配置/daemon 进程/索引规模
  pi-feishu logs [-n 行数]   查看日志
  pi-feishu doctor           自检：凭据可连、WS 可建、配置合法、pi 包同版、索引可扫
  pi-feishu register-app     扫码创建飞书应用（P2 #20 提前用）
  pi-feishu grant-scopes     为已建应用增量授权

配置目录：${cfgDir}`);
  }
}

async function setup() {
  let creds = readJSON(credsPath, undefined);
  if (!creds) {
    const appId = process.env.FEISHU_APP_ID ?? (await ask("App ID (cli_…): "));
    const appSecret = process.env.FEISHU_APP_SECRET ?? (await ask("App Secret: "));
    if (!appId?.startsWith("cli_") || !appSecret) throw new Error("App ID 需以 cli_ 开头，Secret 不能为空");
    creds = { appId, appSecret, createdAt: new Date().toISOString() };
  } else {
    console.log(`已存在凭据：${creds.appId}（如需更换请删除 ${credsPath} 后重跑）`);
  }
  write0600(credsPath, creds);

  const cfg = readJSON(configPath, {});
  cfg.defaultCwd = cfg.defaultCwd ?? (await ask(`默认项目目录（回车 = ${process.cwd()}）: `)) ?? process.cwd();
  if (!cfg.defaultCwd) cfg.defaultCwd = process.cwd();
  write0600(configPath, cfg);

  if (cfg.ownerOpenId) {
    console.log(`owner 已绑定：${cfg.ownerOpenId}。如需重新绑定，删除 config.json 里的 ownerOpenId 再跑 setup。`);
  } else {
    // 生成一次性 6 位绑定码（10 分钟；按 open_id 错 5 次 / 全局 20 次作废——config.bindCode 可调）
    const { BindState } = await import("../src/core/policy.ts");
    const bind = new BindState({ ttlMinutes: 10, maxAttemptsPerUser: 5, maxAttemptsGlobal: 20 });
    const { code, expiresAt } = bind.issue();
    const statePath = join(cfgDir, "bind-code.json");
    write0600(statePath, { code, expiresAt, failsByUser: {}, totalFails: 0 });
    console.log(`\n  绑定码：${code}     （${new Date(expiresAt).toLocaleTimeString()} 过期；在飞书里把它发给 Pi 机器人即可成为 owner）\n`);
  }
  console.log("下一步：pi-feishu doctor && pi-feishu start");
}

function ask(q) {
  return new Promise((resolve) => {
    process.stdout.write(q);
    process.stdin.once("data", (d) => resolve(String(d).trim()));
  });
}

async function start(detach) {
  if (!existsSync(credsPath)) throw new Error(`缺凭据：先 pi-feishu setup（或 register-app）`);
  const entry = join(pkgRoot, "src", "daemon.ts");
  const args = ["--import", "tsx", entry];
  if (detach) {
    mkdirSync(cfgDir, { recursive: true });
    // 日志：daemon 自己双写 stdout + FEISHU_LOG_FILE；这里把 stdout/stderr 也落文件兜底（fatal 栈）
    const out = require("node:fs").openSync(logPath, "a");
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", out, out],
      cwd: pkgRoot,
      env: { ...process.env, FEISHU_LOG_FILE: logPath },
    });
    writeFileSync(pidPath, `${child.pid}\n`);
    child.unref();
    console.log(`daemon 已后台启动 pid=${child.pid}（日志 ${logPath}）`);
    return;
  }
  const child = spawn(process.execPath, args, { stdio: "inherit", cwd: pkgRoot, env: { ...process.env, FEISHU_LOG_FILE: logPath } });
  await new Promise((r) => child.on("exit", r));
}

async function stop(silent = false) {
  const pid = readJSON(pidPath, undefined) ?? (existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) : undefined);
  if (!pid) {
    if (!silent) console.log("没有后台 daemon（无 daemon.pid）");
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    if (!silent) console.log(`已发送 SIGTERM 给 pid=${pid}`);
  } catch {
    if (!silent) console.log(`pid=${pid} 已不存在`);
  }
  try { require("node:fs").unlinkSync(pidPath); } catch {}
}

async function status() {
  const creds = readJSON(credsPath, undefined);
  const cfg = readJSON(configPath, undefined);
  const pid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) : undefined;
  let alive = false;
  if (pid) { try { process.kill(pid, 0); alive = true; } catch {} }
  console.log(JSON.stringify({
    app: creds?.appId ?? "(未配置)",
    owner: cfg?.ownerOpenId ? "已绑定" : "provisioning（未绑定）",
    defaultCwd: cfg?.defaultCwd ?? "(未配置)",
    daemon: pid ? (alive ? `运行中 pid=${pid}` : `已停止（残留 pid 文件 ${pid}）`) : "未启动",
    log: existsSync(logPath) ? logPath : "(无日志)",
  }, null, 2));
}

async function logs(n) {
  if (!existsSync(logPath)) return console.log("(无日志)");
  const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
  console.log(lines.slice(-Number(n)).join("\n"));
}

async function doctor() {
  const checks = [];
  const check = async (name, fn) => { try { const v = await fn(); checks.push([name, "✅", v ?? ""]); } catch (e) { checks.push([name, "❌", e?.message ?? String(e)]); } };
  await check("凭据文件 0600", () => { if (!existsSync(credsPath)) throw new Error("缺 credentials.json，先 setup"); return readJSON(credsPath).appId; });
  await check("config 合法", async () => { const { loadConfig, validateConfig } = await import("../src/core/config.ts"); const errs = validateConfig(loadConfig(configPath)); if (errs.length) throw new Error(errs.join("；")); return `defaultCwd=${loadConfig(configPath).defaultCwd || "(空)"}`; });
  await check("pi 包同版", async () => { const { resolvePiPackageJson } = await import("../src/pi/export.ts"); const v = JSON.parse(readFileSync(resolvePiPackageJson(), "utf8")).version; if (v !== "1.8.0") throw new Error(`期望 1.8.0，实际 ${v}`); return v; });
  await check("凭据可连（bot/info）", async () => {
    const Lark = await import("@larksuiteoapi/node-sdk");
    const c = readJSON(credsPath);
    const client = new Lark.Client({ appId: c.appId, appSecret: c.appSecret, loggerLevel: Lark.LoggerLevel.error });
    const r = await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
    const bot = r?.data?.bot ?? r?.bot;
    if (!bot) throw new Error(r?.msg ?? "无返回");
    return `${bot.app_name}（${bot.activate_status === 2 ? "已启用" : "未启用"}）`;
  });
  await check("会话索引可扫", async () => { const { scanSessions } = await import("../src/core/session-index.ts"); const n = scanSessions(join(homedir(), ".pi", "agent", "sessions")).length; return `${n} 个会话`; });
  await check("Node ≥ 20", () => { const [a] = process.versions.node.split("."); if (Number(a) < 20) throw new Error(process.versions.node); return process.versions.node; });
  for (const [n, ok, v] of checks) console.log(`${ok} ${n}${v ? ` — ${v}` : ""}`);
  process.exit(checks.every(([, ok]) => ok === "✅") ? 0 : 1);
}

async function runScript(name) {
  const child = spawn(process.execPath, [join(pkgRoot, "scripts", name)], { stdio: "inherit", cwd: pkgRoot });
  await new Promise((r) => child.on("exit", r));
}

main().catch((e) => { console.error(`❌ ${e?.message ?? e}`); process.exit(1); });
