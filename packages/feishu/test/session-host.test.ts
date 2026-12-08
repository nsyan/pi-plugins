import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DialogManager } from "../src/core/dialogs";
import { SessionHost } from "../src/pi/session-host";
import { OwnershipRegistry } from "../src/pi/ownership";
import { SessionFingerprints } from "../src/pi/fingerprint";
import { createExtensionUIHost } from "../src/pi/ui-context";

/**
 * 注意：这里只测 prompt 的前置链路（fingerprint/ownership/LRU/事件接线），
 * 不真跑模型（无 API key）。resync/busy 分支都在触达 SDK prompt 之前短路。
 */

function setup(root: string, opts: { quietMs?: number } = {}) {
  const agentDir = join(root, "agent");
  const cwd = join(root, "proj");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), "{}\n");
  // 防止 SDK 读到真实 ~/.pi/agent 的 settings/凭据（测试密闭）
  process.env.PI_AGENT_DIR = agentDir;

  const dialogs = new DialogManager({ timeoutMs: 1500 });
  const ui = createExtensionUIHost({ dialogs, ownerOpenId: () => "ou_owner" });
  const events: { key: string; type: string }[] = [];
  let now = 1000;
  const abort = new AbortController();
  const host = new SessionHost({
    agentDir,
    sessionDir: join(root, "sessions"),
    maxLiveSessions: 2,
    idleDisposeMs: 100,
    modelRuntimeSignal: abort.signal,
    ownership: new OwnershipRegistry(join(root, "ownership.json"), { selfPid: process.pid, now: () => now }),
    fingerprints: new SessionFingerprints(),
    daemonPid: process.pid,
    daemonApp: "pi-feishu",
    uiContext: ui,
    onEvent: (info) => events.push({ key: info.key, type: info.event.type }),
    onEvicted: (key) => events.push({ key, type: "__evicted__" }),
    // 默认关掉「等文件安静」窗口：这些用例测的是 resync 链路本身，不是静默判定
    quietMs: opts.quietMs ?? 0,
    now: () => now,
  });
  return { host, events, cwd, agentDir, bump: (ms: number) => (now += ms), now: () => now, shutdown: async () => { await host.shutdown(); abort.abort(); } };
}

test("bind：创建会话 → 登记所有权 → 事件接线 → release 释放", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-"));
  const { host, events, cwd, shutdown } = setup(root);
  try {
    const hosted = await host.bind("chat:ou_o", { cwd });
    assert.ok(hosted.sessionPath.endsWith(".jsonl"));
    assert.equal(host.stats.size, 1);
    // SDK 事实：subscribe 只收 agent 事件（message_update/agent_settled…），session_start 由 bindExtensions
    // 在 subscribe 之前发出、不经此处——daemon 不依赖它。这里验证接线：release 不产生 agent 事件，但池已清空。
    assert.equal(events.filter((e) => e.key === "chat:ou_o").length, 0);
    // SDK 延迟落盘：未对话前文件不存在（resync 据此决定 open/create）
    assert.equal(existsSync(hosted.sessionPath), false);
    await host.release("chat:ou_o");
    assert.equal(host.stats.size, 0);
  } finally {
    await shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("prompt：会话文件被外部写入 → resync（不自动重发）+ 重 bind 后指纹恢复", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-"));
  const { host, cwd, shutdown } = setup(root);
  try {
    const hosted = await host.bind("chat:ou_o", { cwd });
    // 场景 A：文件尚不存在（延迟落盘）→ 指纹 unknown → 放行到 SDK（无 key 会在 SDK 内失败，这里只验证不触发 resync）
    const r0 = await host.prompt("chat:ou_o", "继续").catch((e: Error) => ({ status: "sdk-error", reason: e.message }));
    assert.notEqual((r0 as any).status, "resynced", "无基线不应误判为外部写入");
    // 场景 B：外部运行时落盘了文件（pi-web 写过）→ changed → resync，且重建后文件存在走 open
    mkdirSync(dirname(hosted.sessionPath), { recursive: true });
    writeFileSync(hosted.sessionPath, JSON.stringify({ type: "session", version: 3, id: "x", timestamp: "t", cwd }) + "\n");
    host["__test_capture"](hosted.sessionPath);
    const t = new Date(Date.now() + 5000);
    utimesSync(hosted.sessionPath, t, t);
    const r = await host.prompt("chat:ou_o", "继续");
    assert.equal(r.status, "resynced");
    assert.match((r as any).reason, /重新发送/);
    const hosted2 = host.get("chat:ou_o")!;
    assert.equal(hosted2.sessionPath, hosted.sessionPath);
    assert.notEqual(hosted2.session, hosted.session, "resync 必须重建 session（旧上下文已过期）");
    // 场景 C：再被写一次 → 再次 resync（链路稳定）
    const t2 = new Date(Date.now() + 9000);
    utimesSync(hosted.sessionPath, t2, t2);
    assert.equal((await host.prompt("chat:ou_o", "继续")).status, "resynced");
  } finally {
    await shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("prompt：未绑定 key → busy；LRU 超 max 驱逐旧会话并回调", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-"));
  const { host, events, cwd, bump, shutdown } = setup(root);
  try {
    const r = await host.prompt("chat:none", "hi");
    assert.equal(r.status, "busy");
    await host.bind("chat:a", { cwd });
    bump(10);
    await host.bind("chat:b", { cwd });
    bump(10);
    await host.bind("chat:c", { cwd }); // max=2 → 驱逐 chat:a（最旧）
    assert.deepEqual(host.keys().sort(), ["chat:b", "chat:c"]);
    assert.ok(events.some((e) => e.key === "chat:a" && e.type === "__evicted__"));
  } finally {
    await shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("sweepIdle：空闲超时的会话被释放，活跃的保留", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-"));
  const { host, cwd, bump, now, shutdown } = setup(root);
  try {
    await host.bind("chat:old", { cwd });
    bump(200); // 超过 idleDisposeMs=100
    await host.bind("chat:fresh", { cwd }); // lastUsedAt = 新 now
    const swept = await host.sweepIdle();
    assert.deepEqual(swept, ["chat:old"]);
    assert.deepEqual(host.keys(), ["chat:fresh"]);
    assert.ok(now() >= 1200);
  } finally {
    await shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("prompt：外部正在写（mtime 太新）→ wait，不重 open；静默后转为 resync", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-"));
  const { host, cwd, shutdown } = setup(root, { quietMs: 3000 });
  try {
    const hosted = await host.bind("chat:ou_o", { cwd });
    mkdirSync(dirname(hosted.sessionPath), { recursive: true });
    writeFileSync(hosted.sessionPath, JSON.stringify({ type: "session", version: 3, id: "x", timestamp: "t", cwd }) + "\n");
    host["__test_capture"](hosted.sessionPath);
    // 基线之后再写一次（模拟终端 pi 正在 append）
    writeFileSync(hosted.sessionPath, JSON.stringify({ type: "session", version: 3, id: "x", timestamp: "t", cwd }) + "\n" + JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "x" } }) + "\n");

    // 刚被写过（mtime ≈ 现在）→ 不能重 open（会读到半截 JSONL），只提示等它写完
    const w = await host.prompt("chat:ou_o", "继续");
    assert.equal(w.status, "wait");
    assert.match((w as any).reason, /正在写/);
    assert.equal(host.get("chat:ou_o")!.session, hosted.session, "wait 不能重建 session");

    // 静默超过阈值 → 正常 resync（重建 session）
    const old = new Date(Date.now() - 10_000);
    utimesSync(hosted.sessionPath, old, old);
    const r = await host.prompt("chat:ou_o", "继续");
    assert.equal(r.status, "resynced");
    assert.notEqual(host.get("chat:ou_o")!.session, hosted.session);
  } finally {
    await shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
