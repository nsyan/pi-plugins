/**
 * SDK 装配探针（设计 §10-5）：用真实 SDK（devDep 钉死 1.8.0）验证 daemon 装配的关键事实。
 * 密闭环境：临时 agentDir（探针扩展写入事件文件作为跨上下文通道）+ 临时 cwd。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DialogManager } from "../src/core/dialogs";
import { createDaemonSession } from "../src/pi/sdk";
import { createExtensionUIHost } from "../src/pi/ui-context";
import { exportSessionToHtml, resolvePiCli } from "../src/pi/export";

test("SDK 探针：mode=rpc/hasUI=true 传到扩展；factory 装配；select 走对话框；dispose 可用", async () => {
  const root = mkdtempSync(join(tmpdir(), "feishu-probe-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "proj");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), "{}\n");

  // 探针扩展：把 ctx 事实写到文件（跨上下文通道）
  const probeLog = join(root, "probe-events.jsonl");
  writeFileSync(
    join(agentDir, "extensions", "zz-probe.ts"),
    `export default function (pi: any) {\n` +
      `  pi.on("session_start", async (_event: any, ctx: any) => {\n` +
      `    const fs = await import("node:fs");\n` +
      `    fs.appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ mode: ctx.mode, hasUI: ctx.hasUI }) + "\\n");\n` +
      `  });\n` +
      `}\n`,
  );

  const dialogs = new DialogManager({ timeoutMs: 2000 });
  const ui = createExtensionUIHost({ dialogs, ownerOpenId: () => "ou_owner" });
  const abort = new AbortController();
  let session: any;
  let services: any;
  try {
    const created = await createDaemonSession({ cwd, agentDir, uiContext: ui, modelRuntimeSignal: abort.signal });
    session = created.session;
    services = created.services;

    // ① bindExtensions 触发 session_start，探针扩展拿到 mode="rpc" / hasUI=true
    const events = readFileSync(probeLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(events[0].mode, "rpc", "扩展看到的 mode 应为 rpc（P0-A）");
    assert.equal(events[0].hasUI, true, "扩展看到的 hasUI 应为 true");

    // ② 三个内建 factory 以 inline 形式装配（默认 SDK 不带；探针目录只有 1 个文件扩展）
    const extPaths: string[] = services.resourceLoader.getExtensions().extensions?.map((e: any) => e.path ?? e.name ?? "") ?? [];
    const inlineCount = extPaths.filter((p) => p.startsWith("<inline:")).length;
    assert.ok(inlineCount >= 3, `应有 ≥3 个 inline factory（mcp/codemode/tool_search），实际：${JSON.stringify(extPaths)}`);

    // ③ select 走 DialogManager → 返回选项字符串（SDK 形状）
    const pendingPromise = ui.select("选一个", ["甲", "乙"]);
    const req = dialogs.pendingFor("ou_owner");
    assert.ok(req, "select 应产生挂起对话框");
    assert.equal(dialogs.resolve(req!.dialogId, { operatorOpenId: "ou_owner", value: 1 }).ok, true);
    assert.equal(await pendingPromise, "乙");

    // ④ confirm：cancel 后按 false 结算
    const confirmPromise = ui.confirm("确认吗", "细节");
    const creq = dialogs.pendingFor("ou_owner")!;
    dialogs.cancel(creq.dialogId);
    assert.equal(await confirmPromise, false);
  } finally {
    session?.dispose?.();
    abort.abort(); // 停 model runtime 后台刷新，避免吊住测试进程
  }
  rmSync(root, { recursive: true, force: true });
});

test("pi --export：resolvePiCli 定位包内 cli + 最小会话可导出 HTML", async () => {
  const cli = resolvePiCli();
  assert.match(cli, /[\\/]dist[\\/]bundle[\\/]cli\.js$/);

  const root = mkdtempSync(join(tmpdir(), "feishu-export-"));
  try {
    const jsonl = join(root, "mini.jsonl");
    const lines = [
      { type: "session", version: 3, id: "mini-1", timestamp: "2026-12-07T00:00:00.000Z", cwd: "/tmp" },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-07T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "你好" }] } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-07T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "你好！有什么可以帮你？" }] } },
    ];
    writeFileSync(jsonl, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const html = await exportSessionToHtml(jsonl, undefined, { timeoutMs: 30_000 });
    const body = readFileSync(html, "utf8");
    assert.ok(body.length > 100, "导出非空");
    assert.match(body.toLowerCase(), /<html|<!doctype/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 防止 homedir 未使用告警（默认 agentDir 在运行时才用）
void homedir;
