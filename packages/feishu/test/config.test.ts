import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, loadConfig, mergeConfig, saveConfig, validateConfig } from "../src/core/config";

test("mergeConfig：保留 ownerChatId（回归：漏掉会导致 daemon 重启后对话框卡路由丢失）", () => {
  const m = mergeConfig({ ownerOpenId: "ou_o", ownerChatId: "oc_x", defaultCwd: "/tmp/p" });
  assert.equal(m.ownerChatId, "oc_x");
  assert.equal(m.ownerOpenId, "ou_o");
  assert.equal(m.defaultCwd, "/tmp/p");
});

test("mergeConfig：磁盘上存了 ownerChatId 时 loadConfig 必须读回来", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  const path = join(dir, "config.json");
  try {
    saveConfig({ ...DEFAULT_CONFIG, ownerOpenId: "ou_o", ownerChatId: "oc_x" }, path);
    const loaded = loadConfig(path);
    assert.equal(loaded.ownerChatId, "oc_x");
    assert.equal(loaded.bindCode.ttlMinutes, 10, "未填字段回落默认值");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeConfig：未知字段忽略、bindCode 部分合并、数组整体替换", () => {
  const m = mergeConfig({ unknownField: 1, allowedOpenIds: ["ou_a"], bindCode: { ttlMinutes: 3 } });
  assert.equal((m as unknown as Record<string, unknown>).unknownField, undefined);
  assert.deepEqual(m.allowedOpenIds, ["ou_a"]);
  assert.equal(m.bindCode.ttlMinutes, 3);
  assert.equal(m.bindCode.maxAttemptsPerUser, DEFAULT_CONFIG.bindCode.maxAttemptsPerUser);
});

test("validateConfig：非法值报错，默认值通过", () => {
  assert.ok(validateConfig({ ...DEFAULT_CONFIG, maxLiveSessions: 0 }).length > 0);
  assert.ok(validateConfig({ ...DEFAULT_CONFIG, bindCode: { ttlMinutes: 10, maxAttemptsPerUser: 20, maxAttemptsGlobal: 5 } }).length > 0);
  assert.deepEqual(validateConfig(DEFAULT_CONFIG), []);
});
