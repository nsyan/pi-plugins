import assert from "node:assert/strict";
import { test } from "node:test";
import { BindState, Policy } from "../src/core/policy";
import { DEFAULT_CONFIG, type FeishuConfig } from "../src/core/config";

function cfg(overrides: Partial<FeishuConfig> = {}): FeishuConfig {
  return { ...DEFAULT_CONFIG, ...overrides };
}

// ---------- checkInbound：provisioning 阶段 ----------

test("provisioning：非 6 位码消息一律拒绝（含卡片回调）", () => {
  const p = new Policy(cfg({ ownerOpenId: "" }));
  assert.equal(p.provisioning, true);
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_x", text: "你好" }).decision, "reject");
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_x", text: "12345" }).decision, "reject");
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_x", text: "1234567" }).decision, "reject");
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_x", isCardCallback: true }).decision, "reject");
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_x" }).decision, "reject");
});

test("provisioning：6 位码进入 verify-bind", () => {
  const p = new Policy(cfg({ ownerOpenId: "" }));
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_x", text: " 482913 \n" }).decision, "verify-bind");
});

test("provisioning：owner-only 卡与普通卡片回调都拒绝", () => {
  const p = new Policy(cfg({ ownerOpenId: "" }));
  assert.equal(p.checkOwnerOnly("ou_any"), false);
  assert.equal(p.checkCardCallback("ou_any"), false);
});

// ---------- checkInbound：正常阶段 ----------

const OWNER = "ou_owner";
const MEMBER = "ou_member";
const STRANGER = "ou_stranger";

function normalPolicy(allowed: string[] = [MEMBER]): Policy {
  return new Policy(cfg({ ownerOpenId: OWNER, allowedOpenIds: allowed }));
}

test("正常阶段：owner 与 allowlist 成员放行，陌生人拒绝并带回 open_id", () => {
  const p = normalPolicy();
  assert.deepEqual(p.checkInbound({ senderOpenId: OWNER, text: "hi" }).decision, "allow");
  assert.deepEqual(p.checkInbound({ senderOpenId: MEMBER, text: "hi" }).decision, "allow");
  const r = p.checkInbound({ senderOpenId: STRANGER, text: "hi" });
  assert.equal(r.decision, "reject");
  assert.equal(r.senderOpenId, STRANGER);
});

test("正常阶段：owner-only 卡只认 owner；普通卡 owner/成员都行", () => {
  const p = normalPolicy();
  assert.equal(p.checkOwnerOnly(OWNER), true);
  assert.equal(p.checkOwnerOnly(MEMBER), false);
  assert.equal(p.checkOwnerOnly(STRANGER), false);
  assert.equal(p.checkCardCallback(OWNER), true);
  assert.equal(p.checkCardCallback(MEMBER), true);
  assert.equal(p.checkCardCallback(STRANGER), false);
});

// ---------- 绑定码状态机 ----------

function bindCfg() {
  return { ttlMinutes: 10, maxAttemptsPerUser: 3, maxAttemptsGlobal: 5 };
}

test("绑定码：正确码绑定首个回码者，码即作废（第二个回码者不行）", () => {
  const b = new BindState(bindCfg(), () => 1000);
  const { code } = b.issue();
  assert.deepEqual(b.verify("ou_a", code), { ok: true });
  assert.deepEqual(b.verify("ou_b", code), { ok: false, reason: "无进行中的绑定码（先在终端运行 pi-feishu setup 生成）" });
});

test("绑定码：按 open_id 错 N 次锁该用户，锁后即使回对码也拒绝", () => {
  const b = new BindState(bindCfg(), () => 1000);
  const { code } = b.issue();
  const u = "ou_bad";
  for (let i = 0; i < 3; i++) assert.equal(b.verify(u, "000000").ok, false);
  assert.match(b.verify(u, "000000").reason ?? "", /已拒绝/);
  assert.match(b.verify(u, code).reason ?? "", /已拒绝/);
  // 其他用户不受影响
  assert.equal(b.verify("ou_ok", "000000").ok, false);
  assert.equal(b.verify("ou_ok", code).ok, true);
});

test("绑定码：全局错 M 次作废该码（跨用户累计）", () => {
  const b = new BindState(bindCfg(), () => 1000);
  const { code } = b.issue();
  assert.match(b.verify("ou_1", "000000").reason ?? "", /错误/);
  assert.match(b.verify("ou_1", "000000").reason ?? "", /错误/);
  b.verify("ou_1", "000000"); // 第 3 次：ou_1 被锁（全局累计 3）
  assert.match(b.verify("ou_2", "000000").reason ?? "", /错误/); // 全局 4
  const r5 = b.verify("ou_2", "000000"); // 全局第 5 次 → 当场作废
  assert.match(r5.reason ?? "", /作废/);
  assert.match(b.verify("ou_5", code).reason ?? "", /无进行中的绑定码/);
});

test("绑定码：过期后作废，需重新生成", () => {
  let now = 1000;
  const b = new BindState({ ttlMinutes: 10, maxAttemptsPerUser: 3, maxAttemptsGlobal: 20 }, () => now);
  const { code, expiresAt } = b.issue();
  assert.equal(expiresAt, 1000 + 10 * 60_000);
  now = expiresAt + 1;
  assert.match(b.verify("ou_a", code).reason ?? "", /过期/);
});

test("绑定码：重复生成覆盖旧码", () => {
  const b = new BindState(bindCfg(), () => 1000);
  const first = b.issue();
  const second = b.issue();
  assert.notEqual(first.code, second.code);
  assert.equal(b.verify("ou_a", first.code).ok, false);
  assert.equal(b.verify("ou_a", second.code).ok, true);
});

// ---------- Policy + BindState 串联 ----------

test("串联：provisioning → 回码 → 绑定为 owner → 后续消息放行", () => {
  let now = 1000;
  const c = cfg({ ownerOpenId: "", bindCode: bindCfg() });
  const b = new BindState(c.bindCode, () => now);
  const p = new Policy(c, b);
  const { code } = p.issueBindCode(now);
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_new", text: code }).decision, "verify-bind");
  assert.deepEqual(p.verifyBindCode({ senderOpenId: "ou_new", text: code, now }), { ok: true });
  // 调用方把 open_id 写回配置（模拟）
  c.ownerOpenId = "ou_new";
  assert.equal(p.provisioning, false);
  assert.deepEqual(p.checkInbound({ senderOpenId: "ou_new", text: "hi" }).decision, "allow");
});
