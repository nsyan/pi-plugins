import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OwnershipRegistry, pidAlive, pidStartedAt } from "../src/pi/ownership";

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "own-")), "ownership.json");
}

test("pidAlive / pidStartedAt：活进程与自进程", () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(99999999), false);
  const t = pidStartedAt(process.pid);
  assert.ok(t && t.length > 0, "能拿到本进程启动时刻");
});

test("register/get/release 基本闭环 + 0600 落盘", async () => {
  const file = tempFile();
  const reg = new OwnershipRegistry(file, { now: () => 1700000000000 });
  reg.register("/s/a.jsonl", { owner: "tui", mode: "tui", app: "pi", pid: process.pid });
  const e = reg.get("/s/a.jsonl")!;
  assert.equal(e.owner, "tui");
  assert.equal(e.pid, process.pid);
  assert.ok(e.pidStartedAt);
  assert.equal(e.since, new Date(1700000000000).toISOString());
  const { chmodSync, statSync } = await import("node:fs");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(reg.release("/s/a.jsonl", process.pid), true);
  assert.equal(reg.get("/s/a.jsonl"), undefined);
  // CAS：pid 不匹配不删
  reg.register("/s/b.jsonl", { owner: "daemon", pid: process.pid });
  assert.equal(reg.release("/s/b.jsonl", 12345), false);
  assert.ok(reg.get("/s/b.jsonl"));
});

test("canTakeOver：无登记 → 可接管；owner=daemon 自己 → 已是", () => {
  const file = tempFile();
  const reg = new OwnershipRegistry(file, { selfPid: 4321 });
  assert.equal(reg.canTakeOver("/s/x.jsonl").ok, true);
  reg.register("/s/x.jsonl", { owner: "daemon", pid: 4321 });
  assert.equal(reg.canTakeOver("/s/x.jsonl").ok, true);
});

test("canTakeOver：登记的 pid 已死 → 清理后可接管", async () => {
  const file = tempFile();
  const reg = new OwnershipRegistry(file, { selfPid: process.pid });
  // 造一个短命进程拿真 pid
  const child = spawn("node", ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise((r) => setTimeout(r, 150)); // 等 ps 可见
  reg.register("/s/y.jsonl", { owner: "tui", app: "pi", pid });
  assert.equal(reg.canTakeOver("/s/y.jsonl").ok, false, "活着时应拒绝");
  child.kill("SIGKILL");
  await new Promise((r) => setTimeout(r, 150));
  const r = reg.canTakeOver("/s/y.jsonl");
  assert.equal(r.ok, true, "死亡后可接管");
  assert.equal(reg.get("/s/y.jsonl"), undefined, "陈旧登记已顺手清理");
});

test("canTakeOver：pid 复用（启动时刻对不上）→ 视为死亡", async () => {
  const file = tempFile();
  const reg = new OwnershipRegistry(file, { selfPid: process.pid });
  reg.register("/s/z.jsonl", { owner: "other", app: "pi-web", pid: process.pid });
  // 手动篡改 pidStartedAt 模拟「这个 pid 是复用的」
  const { readFileSync, writeFileSync } = await import("node:fs");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.sessions["/s/z.jsonl"].pidStartedAt = "not-the-real-start-time";
  writeFileSync(file, JSON.stringify(raw));
  const r = reg.canTakeOver("/s/z.jsonl");
  assert.equal(r.ok, true);
});

test("canTakeOver：终端占用按 app=pi 出终端话术；其他 app 出占用话术", () => {
  const file = tempFile();
  // 用一个必然存活的进程模拟占用者（本进程，但 selfPid 不同）
  const reg = new OwnershipRegistry(file, { selfPid: 999999 });
  reg.register("/s/t1.jsonl", { owner: "tui", mode: "tui", app: "pi", pid: process.pid });
  const r1 = reg.canTakeOver("/s/t1.jsonl");
  assert.equal(r1.ok, false);
  assert.match(r1.reason ?? "", /正在终端运行/);
  reg.register("/s/t2.jsonl", { owner: "other", mode: "tui", app: "pi-web", pid: process.pid });
  const r2 = reg.canTakeOver("/s/t2.jsonl");
  assert.equal(r2.ok, false);
  assert.match(r2.reason ?? "", /pi-web.*pid/i);
});
