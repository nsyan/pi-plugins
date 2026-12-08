import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueAndSave, loadBindState, readBindCodeFile, saveBindState, bindCodePath } from "../src/core/bind-code";
import { BindState, Policy } from "../src/core/policy";
import { DEFAULT_CONFIG } from "../src/core/config";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "feishu-bindcode-"));
}

const CFG = DEFAULT_CONFIG.bindCode;

// ---------- 磁盘契约 ----------

test("issueAndSave：落盘 0600，字段与 daemon 读取端一致", () => {
  const dir = tmpDir();
  try {
    const { code, expiresAt } = issueAndSave(dir, CFG, 1_000_000);
    assert.match(code, /^\d{6}$/);
    const mode = statSync(bindCodePath(dir)).mode & 0o777;
    assert.equal(mode, 0o600);
    const raw = JSON.parse(readFileSync(bindCodePath(dir), "utf8"));
    assert.equal(raw.code, code);
    assert.equal(raw.expiresAt, expiresAt);
    assert.deepEqual(raw.failsByUser, {});
    assert.equal(raw.totalFails, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readBindCodeFile：缺失/损坏/字段不全 → undefined", () => {
  const dir = tmpDir();
  try {
    assert.equal(readBindCodeFile(dir), undefined);
    writeFileSync(bindCodePath(dir), "{ 坏 json");
    assert.equal(readBindCodeFile(dir), undefined);
    writeFileSync(bindCodePath(dir), JSON.stringify({ code: "123456" }));
    assert.equal(readBindCodeFile(dir), undefined, "缺 expiresAt 视为无码");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveBindState(undefined)：删掉文件（码已用掉）", () => {
  const dir = tmpDir();
  try {
    issueAndSave(dir, CFG, 1_000_000);
    assert.ok(existsSync(bindCodePath(dir)));
    saveBindState(dir, undefined);
    assert.equal(existsSync(bindCodePath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveBindState：失败计数会一起落盘（daemon 重启后防爆破不重置）", () => {
  const dir = tmpDir();
  try {
    const now = 1_000_000;
    const bind = new BindState(CFG, () => now);
    bind.issue(now);
    bind.verify("ou_attacker", "000000", now); // 错一次
    saveBindState(dir, bind.toJSON());
    const file = readBindCodeFile(dir);
    assert.equal(file?.failsByUser["ou_attacker"], 1);
    assert.equal(file?.totalFails, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 核心回归：daemon 启动后才生成的码必须能用 ----------

test("回归：daemon 启动后再生成绑定码，重新 loadBindState 能校验通过", () => {
  const dir = tmpDir();
  try {
    // 模拟 daemon 启动：此刻磁盘上没有码 → 空状态机（一切校验都会失败）
    const atStart = loadBindState(dir, CFG, () => 1_000_000);
    assert.equal(atStart.verify("ou_me", "123456", 1_000_000).ok, false, "启动时无码，必然失败");

    // 用户在 daemon 起来之后才生成码（向导第 ③ 步 / pi-feishu bind）
    const { code } = issueAndSave(dir, CFG, 1_000_000);

    // 关键：每次校验前重新 loadBindState 才能读到新码
    const fresh = loadBindState(dir, CFG, () => 1_000_000);
    assert.equal(fresh.verify("ou_me", code, 1_000_000).ok, true, "启动后生成的码必须能校验通过");

    // 反证：沿用启动时的旧状态机会永远失败（这就是修复前的 bug）
    assert.equal(atStart.verify("ou_me", code, 1_000_000).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("回归：Policy 在 provisioning 期用磁盘码，绑定成功后不再校验", () => {
  const dir = tmpDir();
  try {
    const now = 1_000_000;
    const { code } = issueAndSave(dir, CFG, now);
    const cfg = { ...DEFAULT_CONFIG, ownerOpenId: "" };

    const p1 = new Policy(cfg, loadBindState(dir, CFG, () => now));
    assert.equal(p1.provisioning, true);
    assert.equal(p1.verifyBindCode({ senderOpenId: "ou_a", text: code, now }).ok, true);

    // 绑定后 ownerOpenId 非空 → 不再接受绑定码
    const p2 = new Policy({ ...cfg, ownerOpenId: "ou_a" }, loadBindState(dir, CFG, () => now));
    assert.equal(p2.provisioning, false);
    assert.equal(p2.verifyBindCode({ senderOpenId: "ou_b", text: code, now }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("过期码：loadBindState 读回来仍然过期（不在读取时“刷新”）", () => {
  const dir = tmpDir();
  try {
    issueAndSave(dir, CFG, 1_000_000);
    const later = 1_000_000 + CFG.ttlMinutes * 60_000 + 1;
    const st = loadBindState(dir, CFG, () => later);
    assert.equal(st.verify("ou_me", "123456", later).ok, false);
    assert.match(st.verify("ou_me", "123456", later).reason ?? "", /过期|无进行中/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("重新发码会覆盖旧码：旧码失效、新码可用", () => {
  const dir = tmpDir();
  try {
    const now = 1_000_000;
    const first = issueAndSave(dir, CFG, now);
    const second = issueAndSave(dir, CFG, now + 1);
    assert.notEqual(first.code, second.code);
    const st = loadBindState(dir, CFG, () => now + 2);
    assert.equal(st.verify("ou_me", first.code, now + 2).ok, false, "旧码应失效");
    const st2 = loadBindState(dir, CFG, () => now + 2);
    assert.equal(st2.verify("ou_me", second.code, now + 2).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("并发写不会留下半截文件（原子 rename）", () => {
  const dir = tmpDir();
  try {
    for (let i = 0; i < 20; i++) issueAndSave(dir, CFG, 1_000_000 + i);
    const raw = readFileSync(bindCodePath(dir), "utf8");
    assert.doesNotThrow(() => JSON.parse(raw));
    assert.equal(existsSync(`${bindCodePath(dir)}.tmp`), false, "不应残留 .tmp");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
