#!/usr/bin/env node
/**
 * pi-feishu daemon CLI（设计 §7.3）。
 *
 * 主路径是「在 pi 会话里敲 /feishu 走向导」；本 CLI 是等价的终端后门（服务器、
 * 不想开 pi、CI 里自动部署都用它）。两条路读写同一份文件，可以交替使用。
 *
 * 命令：setup / bind / start / stop / restart / status / logs / doctor / register-app / grant-scopes
 * - setup：录凭据（App ID/Secret，0600）→ 起 daemon → 打印 6 位绑定码
 * - bind：只重发绑定码（已配置过、码过期时用）
 * - start：前台运行（launchd/systemd 托管时用它）；--detach 后台
 * - doctor：凭据可连、配置合法、索引可扫、pi 包同版、tsx 可加载
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { randomInt } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const require = createRequire(import.meta.url);
// 与 daemon / 向导共用同一个覆盖开关：以前这里硬编码，设了 FEISHU_CONFIG_DIR 之后
// CLI 看的是另一份 pid/绑定码/日志（daemon 却读环境变量那份）。
const cfgDir = process.env.FEISHU_CONFIG_DIR ?? join(homedir(), ".pi", "agent", "feishu");
const credsPath = join(cfgDir, "credentials.json");
const configPath = join(cfgDir, "config.json");
const pidPath = join(cfgDir, "daemon.pid");
const logPath = join(cfgDir, "daemon.log");

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n) => (rest.includes(n) ? rest[rest.indexOf(n) + 1] : undefined);

function readJSON(p, dflt) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return dflt;
  }
}
function write0600(p, obj) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  chmodSync(p, 0o600);
}

/**
 * 跑 TypeScript 源码：优先 tsx（dependencies 里），退回 jiti（pi 自带）。
 * 两者都没有时给出可执行的修复命令，而不是抛一个 ERR_MODULE_NOT_FOUND。
 */
async function tsRunner() {
  try {
    require.resolve("tsx");
    return { kind: "tsx", args: ["--import", "tsx"] };
  } catch {}
  try {
    // pi 自带的 jiti（~/.pi/agent/npm/node_modules/jiti）
    const jiti = require.resolve("jiti/register", { paths: [join(homedir(), ".pi", "agent", "npm", "node_modules")] });
    return { kind: "jiti", args: ["--import", `file://${jiti}`] };
  } catch {}
  return undefined;
}

async function main() {
  switch (cmd) {
    case "setup":
      return setup();
    case "bind":
      return bindOnly();
    case "start":
      return start(rest.includes("--detach"));
    case "stop":
      return stop();
    case "restart":
      await stop(true);
      return start(true);
    case "status":
      return status();
    case "logs":
      return logs(flag("-n") ?? "80");
    case "doctor":
      return doctor();
    case "register-app":
      return runScript("register-app.mjs");
    case "grant-scopes":
      return runScript("grant-scopes.mjs");
    default:
      console.log(`pi-feishu — 在飞书里驱动 Pi 的 daemon

主路径：在 pi 会话里运行 /feishu，走图形化向导（会画二维码、开浏览器）。
本 CLI 是等价的终端后门。

用法：
  pi-feishu setup            录 App ID/Secret → 起 daemon → 打印 6 位绑定码
  pi-feishu bind             只重发绑定码（码过期时用）
  pi-feishu start [--detach] 启动 daemon（默认前台；--detach 写 daemon.pid 后台）
  pi-feishu stop             停止后台 daemon
  pi-feishu restart          重启
  pi-feishu status           状态：凭据/配置/daemon 进程/绑定码剩余时间
  pi-feishu logs [-n 行数]   查看日志
  pi-feishu doctor           自检：凭据可连、配置合法、pi 包同版、tsx 可加载
  pi-feishu register-app     扫码创建飞书应用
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
  if (!cfg.defaultCwd) {
    const answer = await ask(`默认项目目录（回车 = ${process.cwd()}）: `);
    cfg.defaultCwd = answer || process.cwd();
  }
  write0600(configPath, cfg);

  if (!cfg.ownerOpenId) {
    // 先生成码再起 daemon：daemon 启动时读 bind-code.json 才有得校验
    printBindCode(cfg);
    console.log("下一步：pi-feishu start --detach   然后把上面的 6 位码发给机器人\n");
    return;
  }
  console.log(`owner 已绑定：${cfg.ownerOpenId}`);
  if (!isRunning()) {
    console.log("下一步：pi-feishu start --detach");
  } else {
    console.log("daemon 已在运行，无需其他操作。");
  }
}

/** 只重发绑定码（不碰凭据与 defaultCwd） */
async function bindOnly() {
  const creds = readJSON(credsPath, undefined);
  if (!creds) throw new Error(`缺凭据：先 pi-feishu setup 或 pi-feishu register-app`);
  const cfg = readJSON(configPath, {});
  if (cfg.ownerOpenId) {
    console.log(`owner 已绑定：${cfg.ownerOpenId}。如需重新绑定，先删除 config.json 里的 ownerOpenId 字段。`);
    return;
  }
  printBindCode(cfg);
  if (!isRunning()) console.log("⚠️ daemon 未运行：绑定码要先 start 才能生效");
}

/** 生成并打印 6 位码（写 bind-code.json，与 /feishu 向导共用格式） */
function printBindCode(cfg) {
  const ttlMinutes = cfg?.bindCode?.ttlMinutes ?? 10;
  // crypto 而不是 Math.random：这是个 6 位一次的认证凭据，别用可预测的 PRNG。
  // 与 core/policy.ts 的 BindState.issue 用同一种取法（同一格式，谁先写谁生效）。
  const code = String(randomInt(100000, 1000000));
  const expiresAt = Date.now() + ttlMinutes * 60_000;
  write0600(join(cfgDir, "bind-code.json"), { code, expiresAt, failsByUser: {}, totalFails: 0 });
  const hh = new Date(expiresAt).toLocaleTimeString();
  console.log(`\n  绑定码：${code.slice(0, 3)} ${code.slice(3)}     （${hh} 过期）`);
  console.log(`  在飞书里私聊机器人，把这 6 位数字发过去，你就成为 owner。\n`);
}

function isRunning() {
  const pid = readJSON(pidPath, undefined) ?? (existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) : undefined);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function ask(q) {
  return new Promise((resolve) => {
    process.stdout.write(q);
    process.stdin.once("data", (d) => resolve(String(d).trim()));
  });
}

async function start(detach) {
  if (!existsSync(credsPath)) throw new Error(`缺凭据：先 pi-feishu setup（或 register-app）`);
  const runner = await tsRunner();
  if (!runner) {
    throw new Error(
      "找不到 TS 运行时：tsx 与 jiti 都不可用。\n" +
        "修复：npm i -g tsx   （或 cd " + pkgRoot + " && npm i）",
    );
  }
  const entry = join(pkgRoot, "src", "daemon.ts");
  const args = [...runner.args, entry];
  if (detach) {
    mkdirSync(cfgDir, { recursive: true });
    const out = require("node:fs").openSync(logPath, "a");
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", out, out],
      cwd: pkgRoot,
      env: { ...process.env, FEISHU_LOG_FILE: logPath },
    });
    // pid 由 daemon 自己写（它先抢 daemon.lock 再写 pid）：
    // 这里抢先写会把「抢锁失败随即退出」的子进程 pid 留在盘上，
    // status/stop 就会对着一个假 pid，真正在跑的那个反而停不掉。
    child.unref();
    const exit = { code: null, signal: null };
    child.once("exit", (code, signal) => {
      exit.code = code;
      exit.signal = signal;
    });
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (exit.code !== null || exit.signal !== null) {
        throw new Error(
          `daemon 启动后立即退出（code=${exit.code ?? "-"} signal=${exit.signal ?? "-"}）。` +
            `常见原因：已有一个 daemon 在跑（看 ${join(cfgDir, "daemon.lock")}）、凭据无效。日志：${logPath}`,
        );
      }
      const alive = isRunning();
      if (alive) {
        console.log(`daemon 已后台启动 pid=${readJSON(pidPath, 0)}（日志 ${logPath}，运行时 ${runner.kind}）`);
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log(`daemon 启动中（pid=${child.pid}），1.5s 内未见 pid 文件；用 pi-feishu logs 看进展`);
    return;
  }
  const child = spawn(process.execPath, args, { stdio: "inherit", cwd: pkgRoot, env: { ...process.env, FEISHU_LOG_FILE: logPath } });
  await new Promise((r) => child.on("exit", r));
}

async function stop(silent = false) {
  const pid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) : undefined;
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
  try {
    require("node:fs").unlinkSync(pidPath);
  } catch {}
}

async function status() {
  const creds = readJSON(credsPath, undefined);
  const cfg = readJSON(configPath, undefined);
  const pid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) : undefined;
  const alive = pid ? isRunning() : false;
  const bind = readJSON(join(cfgDir, "bind-code.json"), undefined);
  const bindInfo = bind?.expiresAt
    ? Date.now() > bind.expiresAt
      ? "已过期（pi-feishu bind 重发）"
      : `剩余 ${Math.floor((bind.expiresAt - Date.now()) / 1000)}s`
    : "(无)";
  console.log(
    JSON.stringify(
      {
        app: creds?.appId ?? "(未配置)",
        owner: cfg?.ownerOpenId ? "已绑定" : "provisioning（未绑定）",
        defaultCwd: cfg?.defaultCwd ?? "(未配置)",
        daemon: pid ? (alive ? `运行中 pid=${pid}` : `已停止（残留 pid 文件 ${pid}）`) : "未启动",
        bindCode: bindInfo,
        log: existsSync(logPath) ? logPath : "(无日志)",
      },
      null,
      2,
    ),
  );
}

async function logs(n) {
  if (!existsSync(logPath)) return console.log("(无日志)");
  const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
  console.log(lines.slice(-Number(n)).join("\n"));
}

/**
 * doctor 里的 dynamic import 目标是 .ts：仓库里跑靠 Node 22 的 type stripping 能过，
 * 但**装在 node_modules 下时 Node 直接拒绝**（"Stripping types is currently unsupported
 * for files under node_modules"），于是真实安装后 doctor 有三个检查恒为 ❌。
 * 所以 doctor 本体搬到 src/setup/doctor.ts，这里只负责用 tsx 起它。
 */
async function doctor() {
  const runner = await tsRunner();
  if (!runner) throw new Error("找不到 TS 运行时（tsx/jiti）：npm i -g tsx");
  const child = spawn(process.execPath, [...runner.args, join(pkgRoot, "src", "setup", "doctor-cli.ts")], {
    stdio: "inherit",
    cwd: pkgRoot,
    env: process.env,
  });
  const code = await new Promise((r) => child.on("exit", (c) => r(c ?? 1)));
  process.exit(code);
}

async function doctorInline() {
  const checks = [];
  const check = async (name, fn) => {
    try {
      const v = await fn();
      checks.push([name, "✅", v ?? ""]);
    } catch (e) {
      checks.push([name, "❌", e?.message ?? String(e)]);
    }
  };
  await check("凭据文件 0600", () => {
    if (!existsSync(credsPath)) throw new Error("缺 credentials.json，先 setup 或 register-app");
    return readJSON(credsPath).appId;
  });
  await check("config 合法", async () => {
    const { loadConfig, validateConfig } = await import("../src/core/config.ts");
    const errs = validateConfig(loadConfig(configPath));
    if (errs.length) throw new Error(errs.join("；"));
    return `defaultCwd=${loadConfig(configPath).defaultCwd || "(空)"}`;
  });
  await check("TS 运行时", async () => {
    const r = await tsRunner();
    if (!r) throw new Error("tsx 与 jiti 都不可用：npm i -g tsx");
    return r.kind;
  });
  await check("pi 包同版", async () => {
    const { resolvePiPackageJson } = await import("../src/pi/export.ts");
    const v = JSON.parse(readFileSync(resolvePiPackageJson(), "utf8")).version;
    // 只要求 ≥ 1.8.0（daemon 依赖的 SDK 契约从 1.8.0 起稳定），不再写死等号
    const [maj, min] = v.split(".").map(Number);
    if (maj < 1 || (maj === 1 && min < 8)) throw new Error(`需要 ≥1.8.0，实际 ${v}`);
    return v;
  });
  await check("pi SDK 可加载（import 冒烟）", async () => {
    // 版本号对得上不代表能加载：peer 依赖被换成不兼容版本时，这里才暴露 ESM 链接错误。
    const m = await import("@earendil-works/pi-coding-agent");
    if (typeof m.createAgentSessionFromServices !== "function") throw new Error("缺少 createAgentSessionFromServices");
    return "ok";
  });
  await check("凭据可连（bot/info）", async () => {
    const Lark = await import("@larksuiteoapi/node-sdk");
    const c = readJSON(credsPath);
    const client = new Lark.Client({ appId: c.appId, appSecret: c.appSecret, loggerLevel: Lark.LoggerLevel.error });
    const r = await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
    const bot = r?.data?.bot ?? r?.bot;
    if (!bot) throw new Error(r?.msg ?? "无返回");
    return `${bot.app_name}（${bot.activate_status === 2 ? "已启用" : "未启用"}）`;
  });
  await check("会话索引可扫", async () => {
    const { scanSessions } = await import("../src/core/session-index.ts");
    const n = scanSessions(join(homedir(), ".pi", "agent", "sessions")).length;
    return `${n} 个会话`;
  });
  await check("Node ≥ 20", () => {
    const [a] = process.versions.node.split(".");
    if (Number(a) < 20) throw new Error(process.versions.node);
    return process.versions.node;
  });
  for (const [n, ok, v] of checks) console.log(`${ok} ${n}${v ? ` — ${v}` : ""}`);
  process.exit(checks.every(([, ok]) => ok === "✅") ? 0 : 1);
}

async function runScript(name) {
  const child = spawn(process.execPath, [join(pkgRoot, "scripts", name)], { stdio: "inherit", cwd: pkgRoot });
  await new Promise((r) => child.on("exit", r));
}

main().catch((e) => {
  console.error(`❌ ${e?.message ?? e}`);
  process.exit(1);
});
