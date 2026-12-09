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

test("/sessions：scope 与关键词解析；关键词直出命中列表", () => {
  assert.deepEqual((parseInbound("/sessions") as any).command, { name: "sessions" });
  assert.deepEqual((parseInbound("/sessions all") as any).command, { name: "sessions", scope: "all" });
  assert.deepEqual((parseInbound("/sessions deploy") as any).command, { name: "sessions", keyword: "deploy" });
  assert.deepEqual(parseInbound("/sessions all 回归 清单"), { kind: "command", command: { name: "sessions", keyword: "回归 清单", scope: "all" } });
  // current 不再是 scope（那个参数从来没人用），会被当成关键词
  assert.deepEqual((parseInbound("/sessions current") as any).command, { name: "sessions", keyword: "current" });
  assert.deepEqual(parseInbound("/sessionscurrently"), { kind: "command", command: { name: "unknown", raw: "/sessionscurrently" } });
});

test("旧命令名仍是别名：/resume /browse /forget 不失效", () => {
  assert.deepEqual((parseInbound("/resume") as any).command, { name: "sessions" });
  assert.deepEqual((parseInbound("/resume all") as any).command, { name: "sessions", scope: "all" });
  assert.deepEqual((parseInbound("/resume 部署") as any).command, { name: "sessions", keyword: "部署" });
  assert.deepEqual((parseInbound("/browse full") as any).command, { name: "replay", view: "full" });
  assert.deepEqual((parseInbound("/forget") as any).command, { name: "unbind" });
  // 大小写也要落到别名上
  assert.deepEqual((parseInbound("/RESUME") as any).command, { name: "sessions" });
});

test("/switch /name /replay 参数", () => {
  assert.deepEqual(parseInbound("/switch ssh-发布回归清单"), { kind: "command", command: { name: "switch", target: "ssh-发布回归清单" } });
  assert.deepEqual(parseInbound("/switch #3"), { kind: "command", command: { name: "switch", target: "#3" } });
  assert.deepEqual((parseInbound("/name") as any).command, { name: "name" });
  assert.deepEqual(parseInbound("/name 回归清单"), { kind: "command", command: { name: "name", value: "回归清单" } });
  assert.deepEqual((parseInbound("/replay") as any).command, { name: "replay" });
  assert.deepEqual(parseInbound("/replay full"), { kind: "command", command: { name: "replay", view: "full" } });
  assert.deepEqual((parseInbound("/replay THOUGHTS") as any).command, { name: "replay" });
});

test("无参命令与 /steer /help；未知命令", () => {
  for (const c of ["stop", "unbind", "export", "model", "help"]) {
    assert.deepEqual(parseInbound(`/${c}`), { kind: "command", command: { name: c } });
  }
  assert.deepEqual(parseInbound("/steer 先别动测试"), { kind: "command", command: { name: "steer", text: "先别动测试" } });
  assert.deepEqual(parseInbound("/foo"), { kind: "command", command: { name: "unknown", raw: "/foo" } });
});

test("中文别名：/项目 走会话列表，/回放 只读，/新建 建会话", () => {
  assert.deepEqual(parseInbound("/项目"), { kind: "command", command: { name: "sessions" } });
  assert.deepEqual(parseInbound("/项目 部署"), { kind: "command", command: { name: "sessions", keyword: "部署" } });
  assert.deepEqual(parseInbound("/会话列表"), { kind: "command", command: { name: "sessions" } });
  assert.deepEqual(parseInbound("/回放 full"), { kind: "command", command: { name: "replay", view: "full" } });
  assert.deepEqual(parseInbound("/新建 /tmp/x"), { kind: "command", command: { name: "new", path: "/tmp/x" } });
  assert.deepEqual(parseInbound("/停止"), { kind: "command", command: { name: "stop" } });
  assert.deepEqual(parseInbound("/解绑"), { kind: "command", command: { name: "unbind" } });
  // 英文新名不受影响
  assert.deepEqual(parseInbound("/sessions"), { kind: "command", command: { name: "sessions" } });
  // 未知命令仍报 unknown
  assert.equal((parseInbound("/瞎写") as any).command.name, "unknown");
});
