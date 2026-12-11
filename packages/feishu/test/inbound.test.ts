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

test("/sessions 与 /project：纯会话 / 纯项目，各只有一个可选关键词，不再有 scope", () => {
  assert.deepEqual((parseInbound("/sessions") as any).command, { name: "sessions" });
  assert.deepEqual((parseInbound("/sessions deploy") as any).command, { name: "sessions", keyword: "deploy" });
  // `all` 参数已删（默认态就是「全部项目的最新会话」）：现在按关键词搜 all，行为可预期
  assert.deepEqual((parseInbound("/sessions all") as any).command, { name: "sessions", keyword: "all" });
  assert.deepEqual((parseInbound("/project") as any).command, { name: "project" });
  assert.deepEqual((parseInbound("/project pi-plugins") as any).command, { name: "project", keyword: "pi-plugins" });
  assert.deepEqual(parseInbound("/PROJECT 部署 回归"), { kind: "command", command: { name: "project", keyword: "部署 回归" } });
  assert.deepEqual(parseInbound("/sessionscurrently"), { kind: "command", command: { name: "unknown", raw: "/sessionscurrently" } });
  assert.deepEqual(parseInbound("/projects"), { kind: "command", command: { name: "unknown", raw: "/projects" } });
});

test("不留任何兜底：旧命令名一律报未知命令", () => {
  // 改名就改彻底——旧写法直接报未知，用户看 /help 就知道新写法。
  // 留别名会让「命令名 = 动作」这条原则失效（/resume 到底出会话列表还是恢复？）。
  for (const old of ["/resume", "/browse", "/forget", "/menu"]) {
    assert.equal((parseInbound(old) as any).command.name, "unknown", `${old} 不该再被识别`);
  }
  // 大小写归一仍然保留（这是输入容错，不是别名）
  assert.deepEqual(parseInbound("/SESSIONS"), { kind: "command", command: { name: "sessions" } });
});

test("/switch /rename /replay 参数", () => {
  assert.deepEqual(parseInbound("/switch ssh-发布回归清单"), { kind: "command", command: { name: "switch", target: "ssh-发布回归清单" } });
  // `#3` 已不再是序号写法：整串当成会话名去匹配（找不到会提示用列表）
  assert.deepEqual(parseInbound("/switch #3"), { kind: "command", command: { name: "switch", target: "#3" } });
  // /rename 不带名称 → 自动生成标题；带名称 → 手动改名
  assert.deepEqual((parseInbound("/rename") as any).command, { name: "rename" });
  assert.deepEqual(parseInbound("/rename 回归清单"), { kind: "command", command: { name: "rename", value: "回归清单" } });
  // /name 改名时不留兼容：旧写法直接报未知命令（/help 能看到新写法）
  assert.equal((parseInbound("/name") as any).command.name, "unknown");
  assert.deepEqual((parseInbound("/replay") as any).command, { name: "replay" });
  // 不再有 view 参数：多写的词被忽略（/replay full 与 /replay 等价）
  assert.deepEqual(parseInbound("/replay full"), { kind: "command", command: { name: "replay" } });
  assert.deepEqual((parseInbound("/replay THOUGHTS") as any).command, { name: "replay" });
});

test("无参命令与 /help；未知命令（含已删除的 /steer）", () => {
  for (const c of ["stop", "unbind", "model", "help", "home"]) {
    assert.deepEqual(parseInbound(`/${c}`), { kind: "command", command: { name: c } });
  }
  // /steer（插话）已整个删除：现在按未知命令处理，不能静默当普通文本发出去
  assert.equal((parseInbound("/steer 先别动测试") as any).command.name, "unknown");
  assert.deepEqual(parseInbound("/foo"), { kind: "command", command: { name: "unknown", raw: "/foo" } });
});

test("中文别名已全部移除：/菜单 /项目 这类输入不再被识别", () => {
  // 中文命令一律 unknown —— 只有「斜杠 + 英文单词」一种写法
  for (const cn of ["/菜单", "/帮助", "/项目", "/项目列表", "/会话列表", "/回放", "/新建", "/停止", "/解绑", "/模型", "/思考", "/命名", "/切换", "/插话", "/导出", "/首页", "/resume", "/browse", "/forget", "/menu"]) {
    assert.equal((parseInbound(cn) as any).command.name, "unknown", `${cn} 不应再被识别`);
  }
  // 纯文本「菜单」「帮助」也不再拦截，会当成对话发出去
  assert.deepEqual(parseInbound("菜单"), { kind: "text", text: "菜单" });
  assert.deepEqual(parseInbound("帮助"), { kind: "text", text: "帮助" });
  // 英文命令照常
  assert.deepEqual(parseInbound("/sessions"), { kind: "command", command: { name: "sessions" } });
  assert.deepEqual(parseInbound("/home"), { kind: "command", command: { name: "home" } });
  assert.deepEqual(parseInbound("/help"), { kind: "command", command: { name: "help" } });
});
