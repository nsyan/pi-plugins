/**
 * daemon 进程入口：装配 transport + runtime，处理信号，日志双写（stdout + FEISHU_LOG_FILE）。
 * 由 bin/pi-feishu.mjs start 以 `node --import tsx src/daemon.ts` 启动。
 */
import { appendFileSync, mkdirSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { FeishuRuntime, defaultPaths, pathsFromConfigDir } from "./runtime.js";
import { createTransport } from "./feishu/transport.js";
import { loadConfig } from "./core/config.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LoggerLevel } from "@larksuiteoapi/node-sdk";

const logFile = process.env.FEISHU_LOG_FILE;
const log = (msg: string): void => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  if (logFile) {
    // stdout 已被 bin 重定向到同一文件——只写一份，避免双行
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${line}\n`);
    } catch {}
  } else {
    console.log(line);
  }
};

/**
 * status.json：给 /feishu status 与向导看的「真在线」证据。
 * daemon.pid 只能证明「有个进程占着这个 pid」，status.json 里带 pid + 心跳才能区分
 * 「daemon 活着」与「pid 被别的进程复用了」。原子写 + 0600，与其它状态文件一致。
 */
function writeStatus(configDir: string, patch: Record<string, unknown>): void {
  const path = join(configDir, "status.json");
  let prev: Record<string, unknown> = {};
  try {
    prev = JSON.parse(readFileSync(path, "utf8"));
  } catch {}
  const next = { ...prev, ...patch, pid: process.pid, lastSeenAt: new Date().toISOString() };
  try {
    mkdirSync(configDir, { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch {}
}

async function main(): Promise<void> {
  // 配置目录可由环境变量覆盖（向导/测试/多实例都靠它，不再硬编码 ~/.pi/agent/feishu）
  const overrideDir = process.env.FEISHU_CONFIG_DIR;
  const paths = overrideDir ? pathsFromConfigDir(overrideDir) : defaultPaths();
  const cfgPath = join(paths.configDir, "config.json");
  const cfg = loadConfig(cfgPath);
  const creds = JSON.parse(readFileSync(join(paths.configDir, "credentials.json"), "utf8"));

  // provisioning：把 setup 生成的绑定码状态载入 Policy（bind-code.json）
  const channel = createTransport({
    appId: creds.appId,
    appSecret: creds.appSecret,
    loggerLevel: LoggerLevel.warn,
  });
  const runtime = new FeishuRuntime({ channel, paths, config: cfg, log });
  writeStatus(paths.configDir, { startedAt: new Date().toISOString(), wsReady: false, appId: creds.appId, ownerBound: Boolean(cfg.ownerOpenId) });

  const shutdown = async (sig: string) => {
    log(`received ${sig}, shutting down…`);
    writeStatus(paths.configDir, { wsReady: false, stoppedAt: new Date().toISOString() });
    await runtime.stop();
    await channel.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await channel.connect();
  writeStatus(paths.configDir, { wsReady: true });
  await runtime.start();
  log("pi-feishu daemon ready");

  // 心跳：绑定状态可能在运行中变化（owner 刚绑上），每 60s 刷新一次
  setInterval(() => {
    try {
      const cur = loadConfig(cfgPath);
      writeStatus(paths.configDir, { wsReady: true, ownerBound: Boolean(cur.ownerOpenId) });
    } catch {}
  }, 60_000).unref?.();
}

main().catch((e) => {
  log(`fatal: ${e?.stack ?? e}`);
  process.exit(1);
});
