/**
 * daemon 进程入口：装配 transport + runtime，处理信号，日志双写（stdout + FEISHU_LOG_FILE）。
 * 由 bin/pi-feishu.mjs start 以 `node --import tsx src/daemon.ts` 启动。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { FeishuRuntime, defaultPaths, pathsFromConfigDir } from "./runtime.js";
import { createTransport } from "./feishu/transport.js";
import { ImageKeyCache } from "./pi/images.js";
import { loadConfig } from "./core/config.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Domain, LoggerLevel } from "@larksuiteoapi/node-sdk";
import { LogThrottle } from "./core/log-throttle.js";
import { acquireInstanceLock, releaseInstanceLock } from "./core/instance-lock.js";

const logFile = process.env.FEISHU_LOG_FILE;
/** 同一条日志在窗口期内只写一行（WS 抖动时 SDK 会连刷 ENOTFOUND，几分钟能涨几十 MB） */
const throttle = new LogThrottle();

const write = (line: string): void => {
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

const log = (msg: string): void => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  for (const out of throttle.push(line)) write(out);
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
  const lockPath = join(paths.configDir, "daemon.lock");
  const pidPath = join(paths.configDir, "daemon.pid");

  // 单实例：以前前台模式不写 pid，`/feishu start` 会再起一个 daemon，
  // 两个进程各有自己的去重表 → 飞书重推的同一批事件被两边各处理一次。
  mkdirSync(paths.configDir, { recursive: true });
  const lock = acquireInstanceLock(lockPath);
  if (!lock.ok) {
    const who = lock.holderPid ? `pid=${lock.holderPid}` : "未知持有者";
    log(`已有一个 pi-feishu daemon 在运行（${who}），本次启动退出`);
    process.exit(0);
  }
  writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });
  // 任何路径退出（含 fatal/crash）都别把锁和 pid 留给下一次：否则 status 会对着
  // 一个残留 pid 说「已停止（残留 pid 文件）」，重启时也要多绕一圈。
  process.once("exit", () => {
    releaseInstanceLock(lockPath);
    try {
      if (existsSync(pidPath) && Number(readFileSync(pidPath, "utf8").trim()) === process.pid) unlinkSync(pidPath);
    } catch {}
  });

  const cfg = loadConfig(cfgPath);
  const creds = JSON.parse(readFileSync(join(paths.configDir, "credentials.json"), "utf8"));

  // provisioning：把 setup 生成的绑定码状态载入 Policy（bind-code.json）
  const channel = createTransport({
    appId: creds.appId,
    appSecret: creds.appSecret,
    loggerLevel: LoggerLevel.warn,
    // FEISHU_DOMAIN=lark 走国际版（larksuite.com）；缺省飞书
    ...(process.env.FEISHU_DOMAIN === "lark" ? { domain: Domain.Lark } : {}),
  });
  const runtime = new FeishuRuntime({
    channel,
    paths,
    config: cfg,
    log,
    // 回放图片：上传到飞书拿 image_key（卡片 markdown 只认本应用上传过的 key）
    imageUploader: new ImageKeyCache({
      dir: join(paths.configDir, "images"),
      log,
      upload: async (buf, mimeType) => {
        void mimeType; // 飞书 im.v1.image.create 不接受 mimeType，由文件头自己识别
        const r = await channel.rawClient.im.v1.image.create({ data: { image_type: "message", image: buf } });
        return r?.image_key;
      },
    }),
  });
  writeStatus(paths.configDir, { startedAt: new Date().toISOString(), wsReady: false, appId: creds.appId, ownerBound: Boolean(cfg.ownerOpenId) });

  const shutdown = async (sig: string) => {
    log(`received ${sig}, shutting down…`);
    for (const out of throttle.flush()) write(out);
    writeStatus(paths.configDir, { wsReady: false, wsState: "idle", stoppedAt: new Date().toISOString() });
    await runtime.stop();
    await channel.disconnect().catch(() => {});
    releaseInstanceLock(lockPath);
    // 只清自己的 pid 文件（被覆盖成别人的就别动）
    try {
      if (existsSync(pidPath) && Number(readFileSync(pidPath, "utf8").trim()) === process.pid) unlinkSync(pidPath);
    } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  // 先接事件再连：runtime.start() 里第一件事就是 channel.on(...)，
  // 反过来（先 connect 再 start）会让「连接成功 → start 做完」这段窗口里的消息
  // 被 SDK 写进 SeenCache 后静默丢弃（它不会因为没 handler 而重推）。
  await runtime.start();
  await channel.connect();
  const connected = channel.getConnectionStatus?.();
  writeStatus(paths.configDir, { wsReady: connected?.state === "connected", wsState: connected?.state ?? "unknown" });
  log(`pi-feishu daemon ready (ws=${connected?.state ?? "unknown"})`);

  // 心跳：绑定状态与**真实**长连接状态每 60s 刷新一次。
  // 以前无条件写 wsReady:true —— SDK 在握手成功后会把 onError 吞掉（connectWebSocket 里
  // `if (settled) return`），WS 永久放弃时 status.json 还在撒谎「在线」。
  let failedTicks = 0;
  setInterval(() => {
    try {
      const cur = loadConfig(cfgPath);
      const st = channel.getConnectionStatus?.();
      const state = st?.state ?? "unknown";
      writeStatus(paths.configDir, {
        wsReady: state === "connected",
        wsState: state,
        wsReconnectAttempts: st?.reconnectAttempts ?? 0,
        ownerBound: Boolean(cur.ownerOpenId),
      });
      if (state === "failed") {
        failedTicks += 1;
        // 连续两拍还在 failed：SDK 已经放弃重连，进程留着只会假装在线。
        // 退出交给 launchd/systemd（或用户）重启，比安静地变聋好排查。
        if (failedTicks >= 2) {
          log("ws 长连接已放弃重连（state=failed），退出以便重启");
          void shutdown("ws-failed");
        }
      } else {
        failedTicks = 0;
      }
    } catch {}
  }, 60_000).unref?.();
}

main().catch((e) => {
  log(`fatal: ${e?.stack ?? e}`);
  process.exit(1);
});
