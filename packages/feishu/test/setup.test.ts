import assert from "node:assert/strict";
import { test } from "node:test";
import { currentStep, bindCodeUsable, bindCodeRemainingSec, formatBindCode, checklist, ownerPatch, credentialsLookValid, type SetupSnapshot } from "../src/core/setup";
import type { DaemonState } from "../src/core/daemon-state";

const RUNNING: DaemonState = { state: "running", pid: 1234 };
const STOPPED: DaemonState = { state: "stopped", reason: "没有 daemon.pid" };

function snap(over: Partial<SetupSnapshot> = {}): SetupSnapshot {
  return {
    hasCredentials: true,
    appId: "cli_abc123",
    daemon: RUNNING,
    ownerOpenId: "",
    now: 1_000_000,
    ...over,
  };
}

// ---------- currentStep：第一个未满足的条件 ----------

test("currentStep：没凭据 → credentials（即使其它都好了）", () => {
  assert.equal(currentStep(snap({ hasCredentials: false, ownerOpenId: "ou_x" })), "credentials");
});

test("currentStep：有凭据、没 owner、daemon 没跑 → daemon", () => {
  assert.equal(currentStep(snap({ daemon: STOPPED })), "daemon");
});

test("currentStep：有凭据、daemon 在跑、没绑定码 → owner", () => {
  assert.equal(currentStep(snap()), "owner");
});

test("currentStep：绑定码有效 → verify（等回执）", () => {
  const s = snap({ bind: { code: "123456", expiresAt: 1_000_000 + 60_000 } });
  assert.equal(currentStep(s), "verify");
});

test("currentStep：绑定码过期 → 退回 owner（重新生成）", () => {
  const s = snap({ bind: { code: "123456", expiresAt: 1_000_000 - 1 } });
  assert.equal(currentStep(s), "owner");
});

test("currentStep：owner 已绑定 + daemon 在跑 → done", () => {
  assert.equal(currentStep(snap({ ownerOpenId: "ou_owner" })), "done");
});

test("currentStep：owner 已绑定但 daemon 挂了 → 回到 daemon（不重走绑定）", () => {
  assert.equal(currentStep(snap({ ownerOpenId: "ou_owner", daemon: STOPPED })), "daemon");
});

test("currentStep：daemon 状态未知时按未就绪处理（不冒险跳过）", () => {
  const s = snap({ daemon: { state: "unknown", reason: "pid 被复用" } });
  assert.equal(currentStep(s), "daemon");
});

// ---------- 绑定码 ----------

test("bindCodeUsable：过期/缺失都不可用", () => {
  assert.equal(bindCodeUsable(undefined), false);
  assert.equal(bindCodeUsable({ code: "1", expiresAt: 100 }, 101), false);
  assert.equal(bindCodeUsable({ code: "1", expiresAt: 100 }, 100), true, "到期当刻仍可用");
});

test("bindCodeRemainingSec：过期返回 0，不返回负数", () => {
  assert.equal(bindCodeRemainingSec({ code: "1", expiresAt: 1000 }, 5000), 0);
  assert.equal(bindCodeRemainingSec({ code: "1", expiresAt: 5000 }, 1000), 4);
  assert.equal(bindCodeRemainingSec(undefined), 0);
});

test("formatBindCode：6 位分组显示，便于照着念", () => {
  assert.equal(formatBindCode("123456"), "123 456");
  assert.equal(formatBindCode("123 456"), "123 456");
  assert.equal(formatBindCode("12345"), "12345");
});

// ---------- 清单 ----------

test("checklist：未绑定时列出 4 项（含绑定码），已绑定后只剩 3 项", () => {
  assert.equal(checklist(snap()).length, 4);
  assert.equal(checklist(snap({ ownerOpenId: "ou_x" })).length, 3);
});

test("checklist：绑定码剩余时间会算进 detail", () => {
  const items = checklist(snap({ bind: { code: "123456", expiresAt: 1_000_000 + 90_000 } }));
  const bind = items.find((i) => i.label === "绑定码");
  assert.ok(bind?.ok);
  assert.match(bind.detail ?? "", /剩余 90 秒/);
});

test("checklist：绑定码过期时标为未完成", () => {
  const items = checklist(snap({ bind: { code: "123456", expiresAt: 999_000 } }));
  const bind = items.find((i) => i.label === "绑定码");
  assert.equal(bind?.ok, false);
  assert.match(bind?.detail ?? "", /过期/);
});

test("checklist：daemon 未启动时把原因带出来", () => {
  const items = checklist(snap({ daemon: STOPPED }));
  const d = items.find((i) => i.label.includes("daemon"));
  assert.equal(d?.ok, false);
  assert.equal(d?.detail, "没有 daemon.pid");
});

// ---------- owner 写入 ----------

test("ownerPatch：无 chatId 时不覆盖已有 ownerChatId", () => {
  assert.deepEqual(ownerPatch("ou_x"), { ownerOpenId: "ou_x" });
  assert.deepEqual(ownerPatch("ou_x", "oc_1"), { ownerOpenId: "ou_x", ownerChatId: "oc_1" });
});

// ---------- 凭据形状 ----------

test("credentialsLookValid：App ID 必须 cli_ 开头且 secret 够长", () => {
  assert.equal(credentialsLookValid(undefined), false);
  assert.equal(credentialsLookValid({ appId: "abc", appSecret: "12345678" }), false);
  assert.equal(credentialsLookValid({ appId: "cli_abc", appSecret: "short" }), false);
  assert.equal(credentialsLookValid({ appId: "cli_abc", appSecret: "12345678" }), true);
});
