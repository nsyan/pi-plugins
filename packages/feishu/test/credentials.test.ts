import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCredentials, saveCredentials, credentialsPath, isValidAppId, maskId } from "../src/core/credentials";
import { daemonState, describeDaemon, isAlive, readPid } from "../src/core/daemon-state";
import { openCommand, canOpenBrowser } from "../src/setup/browser";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "feishu-creds-"));
}

// ---------- 凭据 ----------

test("saveCredentials：落盘 0600，且不回显 secret 到任何返回值", () => {
  const dir = tmpDir();
  try {
    saveCredentials({ appId: "cli_abc", appSecret: "supersecret" }, dir);
    const mode = statSync(credentialsPath(dir)).mode & 0o777;
    assert.equal(mode, 0o600, `权限应为 0600，实际 ${mode.toString(8)}`);
    const raw = JSON.parse(readFileSync(credentialsPath(dir), "utf8"));
    assert.equal(raw.appId, "cli_abc");
    assert.equal(raw.appSecret, "supersecret");
    assert.ok(raw.createdAt, "createdAt 应自动补");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCredentials：文件缺失/损坏/字段不全 → undefined（不抛错）", () => {
  const dir = tmpDir();
  try {
    assert.equal(loadCredentials(dir), undefined);
    writeFileSync(credentialsPath(dir), "{ 不是 json");
    assert.equal(loadCredentials(dir), undefined);
    writeFileSync(credentialsPath(dir), JSON.stringify({ appId: "cli_a" }));
    assert.equal(loadCredentials(dir), undefined, "缺 appSecret 视为未配置");
    writeFileSync(credentialsPath(dir), JSON.stringify({ appId: "", appSecret: "" }));
    assert.equal(loadCredentials(dir), undefined, "空串视为未配置");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveCredentials：覆盖写会保留 createdAt（幂等重存）", () => {
  const dir = tmpDir();
  try {
    saveCredentials({ appId: "cli_a", appSecret: "s12345678", createdAt: "2026-01-01T00:00:00.000Z" }, dir);
    saveCredentials({ appId: "cli_a", appSecret: "s12345678" }, dir);
    assert.equal(loadCredentials(dir)?.createdAt, "2026-01-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isValidAppId：只认 cli_ 前缀 + 字母数字", () => {
  assert.equal(isValidAppId("cli_ab9cea2adb789c0c"), true);
  assert.equal(isValidAppId(" cli_abc "), true);
  assert.equal(isValidAppId("cli_"), false);
  assert.equal(isValidAppId("app_abc"), false);
  assert.equal(isValidAppId("cli_a-b"), false);
});

test("maskId：只露头尾，中间省略", () => {
  assert.equal(maskId("cli_ab9cea2adb789c0c"), "cli_ab…c0c");
  assert.equal(maskId("cli_ab"), "cl…");
});

// ---------- daemon 状态 ----------

test("isAlive：当前进程活着，不存在的大 pid 判死", () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(999_999), false);
  assert.equal(isAlive(0), false);
  assert.equal(isAlive(-1), false);
});

test("daemonState：没有 pid 文件 → stopped", () => {
  const dir = tmpDir();
  try {
    const s = daemonState(dir);
    assert.equal(s.state, "stopped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemonState：pid 文件指向死进程 → stopped + stalePidFile", () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "daemon.pid"), "999999\n");
    const s = daemonState(dir);
    assert.equal(s.state, "stopped");
    if (s.state === "stopped") assert.equal(s.stalePidFile, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemonState：pid 活 + status.json 一致 → running", () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "daemon.pid"), `${process.pid}\n`);
    writeFileSync(join(dir, "status.json"), JSON.stringify({ pid: process.pid, wsReady: true, startedAt: "2026-12-07T10:00:00Z" }));
    const s = daemonState(dir);
    assert.equal(s.state, "running");
    if (s.state === "running") {
      assert.equal(s.pid, process.pid);
      assert.equal(s.startedAt, "2026-12-07T10:00:00Z");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemonState：pid 活但 status.json 记的是别的 pid → unknown（防 pid 复用误判）", () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "daemon.pid"), `${process.pid}\n`);
    writeFileSync(join(dir, "status.json"), JSON.stringify({ pid: 12345 }));
    const s = daemonState(dir);
    assert.equal(s.state, "unknown");
    if (s.state === "unknown") assert.match(s.reason, /pid 被复用/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemonState：pid 文件内容非法 → stopped", () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "daemon.pid"), "not-a-number\n");
    assert.equal(daemonState(dir).state, "stopped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("describeDaemon：三种状态都能出一句人话", () => {
  assert.match(describeDaemon({ state: "running", pid: 42 }), /pid=42/);
  assert.match(describeDaemon({ state: "stopped", reason: "没有 daemon.pid" }), /未启动/);
  assert.match(describeDaemon({ state: "unknown", reason: "探测超时" }), /未知.*探测超时/);
});

test("describeDaemon：running 时带上 wsReady/lastSeenAt 细节", () => {
  const s = describeDaemon({ state: "running", pid: 42 }, { pid: 42, wsReady: false, lastSeenAt: "10:00" });
  assert.match(s, /WS 未就绪/);
  assert.match(s, /最近心跳 10:00/);
});

test("readPid：读不出返回 undefined", () => {
  const dir = tmpDir();
  try {
    assert.equal(readPid(dir), undefined);
    writeFileSync(join(dir, "daemon.pid"), "1234\n");
    assert.equal(readPid(dir), 1234);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 浏览器 ----------

test("openCommand：三平台各自的打开方式（win32 必须经 cmd /c）", () => {
  assert.deepEqual(openCommand("https://x", "darwin"), { cmd: "open", args: ["https://x"] });
  assert.deepEqual(openCommand("https://x", "win32"), { cmd: "cmd", args: ["/c", "start", "", "https://x"] });
  assert.deepEqual(openCommand("https://x", "linux"), { cmd: "xdg-open", args: ["https://x"] });
});

test("canOpenBrowser：Linux 无 DISPLAY/WAYLAND 时判定不能开", () => {
  assert.equal(canOpenBrowser({ platform: "linux", env: {} }), false);
  assert.equal(canOpenBrowser({ platform: "linux", env: { DISPLAY: ":0" } }), true);
  assert.equal(canOpenBrowser({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }), true);
  assert.equal(canOpenBrowser({ platform: "darwin", env: {} }), true);
  assert.equal(canOpenBrowser({ platform: "win32", env: {} }), true);
});
