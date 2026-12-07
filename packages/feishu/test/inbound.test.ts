import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInbound } from "../src/feishu/inbound";

test("非命令文本原样返回", () => {
  assert.deepEqual(parseInbound("  帮我看下 policy.ts "), { kind: "text", text: "帮我看下 policy.ts" });
  assert.deepEqual(parseInbound("1"), { kind: "text", text: "1" });
});

test("/new 可带路径；路径支持 ~ 与空格", () => {
  assert.equal(parseInbound("/new").kind, "command");
  assert.deepEqual((parseInbound("/new") as any).command, { name: "new" });
  assert.deepEqual(parseInbound("/new ~/01_work/02_code/17_bmj/tyjkpt"), { kind: "command", command: { name: "new", path: "~/01_work/02_code/17_bmj/tyjkpt" } });
  assert.deepEqual(parseInbound("/NEW  /tmp/x y"), { kind: "command", command: { name: "new", path: "/tmp/x y" } });
  assert.deepEqual(parseInbound("/new ~/a b"), { kind: "command", command: { name: "new", path: "~/a b" } });
});

test("/resume：scope 与关键词解析；/resume 关键词 搜索", () => {
  assert.deepEqual((parseInbound("/resume") as any).command, { name: "resume" });
  assert.deepEqual((parseInbound("/resume all") as any).command, { name: "resume", scope: "all" });
  assert.deepEqual((parseInbound("/resume deploy") as any).command, { name: "resume", keyword: "deploy" });
  assert.deepEqual(parseInbound("/resume all 回归 清单"), { kind: "command", command: { name: "resume", keyword: "回归 清单", scope: "all" } });
  // current 开头的普通关键词不被误吃（需带空格才识别为 scope）
  assert.deepEqual(parseInbound("/resumecurrently"), { kind: "command", command: { name: "unknown", raw: "/resumecurrently" } });
});

test("/switch /name /browse 参数", () => {
  assert.deepEqual(parseInbound("/switch ssh-发布回归清单"), { kind: "command", command: { name: "switch", target: "ssh-发布回归清单" } });
  assert.deepEqual(parseInbound("/switch #3"), { kind: "command", command: { name: "switch", target: "#3" } });
  assert.deepEqual((parseInbound("/name") as any).command, { name: "name" });
  assert.deepEqual(parseInbound("/name 回归清单"), { kind: "command", command: { name: "name", value: "回归清单" } });
  assert.deepEqual((parseInbound("/browse") as any).command, { name: "browse" });
  assert.deepEqual(parseInbound("/browse full"), { kind: "command", command: { name: "browse", view: "full" } });
  assert.deepEqual((parseInbound("/browse THOUGHTS") as any).command, { name: "browse" });
});

test("无参命令与 /steer /help；未知命令", () => {
  for (const c of ["stop", "forget", "export", "model", "help"]) {
    assert.deepEqual(parseInbound(`/${c}`), { kind: "command", command: { name: c } });
  }
  assert.deepEqual(parseInbound("/steer 先别动测试"), { kind: "command", command: { name: "steer", text: "先别动测试" } });
  assert.deepEqual(parseInbound("/foo"), { kind: "command", command: { name: "unknown", raw: "/foo" } });
});
