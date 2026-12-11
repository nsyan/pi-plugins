import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionMirror } from "../src/core/session-mirror";

const stat = (size: number, mtimeMs: number) => ({ size, mtimeMs });

test("首见建基线不渲染（daemon 启动不给每个绑定推卡）", () => {
  const m = new SessionMirror();
  const r = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  assert.equal(r.action, "none");
});

test("外部写入 → 渲染；节流窗口内的连续写入 → 合并补渲染（同一张卡）", () => {
  let now = 10_000;
  const m = new SessionMirror({ now: () => now });
  m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  now = 11_000;
  const r1 = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(200, 2000) });
  assert.equal(r1.action, "render");
  m.markCard("c1", "om_1", "/s/a.jsonl");
  // 节流窗口内（<1200ms）又变 → 挂起不渲染
  now = 11_500;
  const r2 = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(300, 2500) });
  assert.equal(r2.action, "none");
  // 无变化 tick 且过了节流窗口 → 补渲染，仍 patch 同一张直播卡
  now = 12_600;
  const r3 = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(300, 2500) });
  assert.equal(r3.action, "render");
  assert.equal((r3 as any).cardMessageId, "om_1");
});

test("hosted + 指纹 match → 自己的写入被吸收，不镜像（排除自激）", () => {
  const m = new SessionMirror();
  m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  const r = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, fpCheck: "match", stat: stat(500, 5000) });
  assert.equal(r.action, "none");
  const r2 = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, fpCheck: "match", stat: stat(500, 5000) });
  assert.equal(r2.action, "none");
});

test("hosted + 指纹 changed → 外部写入，要镜像", () => {
  const m = new SessionMirror();
  m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  const r = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, fpCheck: "changed", stat: stat(500, 5000) });
  assert.equal(r.action, "render");
});

test("hosted 流式输出中 → 让位给原生处理中卡", () => {
  const m = new SessionMirror();
  m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  const r = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: true, fpCheck: "changed", stat: stat(900, 9000) });
  assert.equal(r.action, "none");
});

test("「输出中」静默后补一次「已更新」终态，之后不再渲染", () => {
  let now = 10_000;
  const m = new SessionMirror({ now: () => now });
  m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 9_000) });
  now = 10_500;
  const r = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(200, 10_400) });
  assert.equal(r.action, "render");
  assert.equal((r as any).live, true, "mtime 距今 <3s = 那边还在输出 → 卡上挂「运行中」");
  now = 15_000;
  const r2 = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(200, 10_400) });
  assert.equal(r2.action, "render", "静默后补终态");
  assert.equal((r2 as any).live, false, "静默后的终态渲染要摘掉「运行中」");
  now = 16_000;
  const r3 = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(200, 10_400) });
  assert.equal(r3.action, "none", "终态只补一次");
});

test("prune：绑定解除的聊天停止镜像；换绑重置基线", () => {
  const m = new SessionMirror();
  m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  m.prune(new Set(["c2"]));
  const r = m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  assert.equal(r.action, "none", "被 prune 后重新首见");
  m.reconcile("c1", "/s/a.jsonl", { hostedStreaming: false, stat: stat(100, 1000) });
  const r2 = m.reconcile("c1", "/s/b.jsonl", { hostedStreaming: false, stat: stat(1, 1) });
  assert.equal(r2.action, "none", "换绑重置基线不渲染");
});
