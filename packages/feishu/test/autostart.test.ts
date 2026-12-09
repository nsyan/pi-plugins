import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureDaemonRunning } from "../src/setup/daemon-control.js";

/**
 * 会话启动时的「daemon 自查自拉」。
 * 真实痛点：插件装完只自动加载扩展（进程内），daemon 是独立常驻进程，以前必须手动
 * `pi-feishu start` —— 用户每次重启机器/登录后发「菜单」都没反应。
 */

function fakeConfig(root: string, opts: { creds?: boolean; running?: boolean } = {}): string {
  const dir = join(root, "feishu");
  mkdirSync(dir, { recursive: true });
  if (opts.creds) {
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0000000000000000", appSecret: "x" }), { mode: 0o600 });
  }
  if (opts.running) {
    // daemonState 的判据：pid 文件里是活进程 + status.json 的 pid 与之一致
    writeFileSync(join(dir, "daemon.pid"), `${process.pid}\n`);
    writeFileSync(join(dir, "status.json"), JSON.stringify({ pid: process.pid, wsReady: true }));
  }
  return dir;
}

test("autostart：已有 daemon 在跑 → already-running，不重复起", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-"));
  try {
    const dir = fakeConfig(root, { creds: true, running: true });
    const r = await ensureDaemonRunning({ configDir: dir, spawn: false });
    assert.equal(r.action, "already-running");
    assert.equal(r.pid, process.pid);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("autostart：有凭据但没跑 → 会尝试启动（spawn:false 只判定）", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-"));
  try {
    const dir = fakeConfig(root, { creds: true });
    assert.equal((await ensureDaemonRunning({ configDir: dir, spawn: false })).action, "started");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("autostart：没凭据 → no-credentials（不要去起一个没配置的服务）", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-"));
  try {
    const dir = fakeConfig(root, { creds: false });
    assert.equal((await ensureDaemonRunning({ configDir: dir, spawn: false })).action, "no-credentials");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("autostart：开关能关（config.autoStartDaemon=false / FEISHU_NO_AUTOSTART=1）", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-"));
  try {
    const dir = fakeConfig(root, { creds: true });
    assert.equal((await ensureDaemonRunning({ configDir: dir, spawn: false, autoStart: false })).action, "disabled");
    assert.equal(
      (await ensureDaemonRunning({ configDir: dir, spawn: false, env: { FEISHU_NO_AUTOSTART: "1" } as NodeJS.ProcessEnv })).action,
      "disabled",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
