/**
 * daemon 进程入口：装配 transport + runtime，处理信号，日志双写（stdout + FEISHU_LOG_FILE）。
 * 由 bin/pi-feishu.mjs start 以 `node --import tsx src/daemon.ts` 启动。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { FeishuRuntime, defaultPaths } from "./runtime.js";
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

async function main(): Promise<void> {
  const paths = defaultPaths();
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

  const shutdown = async (sig: string) => {
    log(`received ${sig}, shutting down…`);
    await runtime.stop();
    await channel.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await channel.connect();
  await runtime.start();
  log("pi-feishu daemon ready");
}

main().catch((e) => {
  log(`fatal: ${e?.stack ?? e}`);
  process.exit(1);
});
