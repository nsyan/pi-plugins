import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL, launchdPlist, servicePaths, serviceStatus, systemdUnit } from "../src/setup/service.js";

/**
 * 系统服务注册（开机自启 + 崩溃重启）。
 * 为什么要有：扩展只在 pi 进程内自动加载，daemon 是独立进程；不注册服务的话
 * 机器重启后没人拉起它，用户发「菜单」就没人应。
 */

const fakeRoot = "/tmp/pi-feishu-pkg";

test("service：macOS 路径 + plist 关键字段（RunAtLoad / KeepAlive / 日志）", () => {
  const opts = { configDir: "/tmp/feishu-cfg", packageRoot: fakeRoot, platform: "darwin" as NodeJS.Platform, home: "/Users/x", nodePath: "/usr/local/bin/node" };
  const p = servicePaths(opts);
  assert.equal(p.kind, "launchd");
  assert.equal(p.unitPath, `/Users/x/Library/LaunchAgents/${LABEL}.plist`);
  const plist = launchdPlist(opts);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  assert.match(plist, /<string>--import<\/string><string>tsx<\/string>/);
  assert.ok(plist.includes(join(fakeRoot, "src", "daemon.ts")));
  assert.match(plist, /FEISHU_CONFIG_DIR<\/key><string>\/tmp\/feishu-cfg/);
});

test("service：Linux 走 systemd user unit（Restart=on-failure）", () => {
  const opts = { configDir: "/tmp/feishu-cfg", packageRoot: fakeRoot, platform: "linux" as NodeJS.Platform, home: "/home/x", nodePath: "/usr/bin/node" };
  const p = servicePaths(opts);
  assert.equal(p.kind, "systemd");
  assert.equal(p.unitPath, "/home/x/.config/systemd/user/pi-feishu.service");
  const unit = systemdUnit(opts);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /ExecStart=\/usr\/bin\/node --import tsx .*src\/daemon\.ts/);
  assert.match(unit, /WantedBy=default\.target/);
});

test("service：未注册时 status 明确提示怎么注册", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-"));
  try {
    const st = serviceStatus({ configDir: dir, home: dir, platform: "darwin" as NodeJS.Platform });
    assert.equal(st.installed, false);
    assert.match(st.detail, /service install/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
