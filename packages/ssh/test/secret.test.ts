import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readSecret } from "../src/ui/secret.js";

/** 模拟宿主：记录 confirm/input/setStatus，onTerminalInput 存下 handler 供测试喂按键 */
function fakeHost(mode: string | undefined, themes: unknown[] | undefined, answers: { confirm?: boolean; input?: string } = {}) {
  const calls: string[] = [];
  const status: (string | undefined)[] = [];
  let handler: ((data: string) => { consume?: boolean } | undefined) | undefined;
  const ctx = {
    mode,
    ui: {
      confirm: async (title: string) => { calls.push(`confirm:${title}`); return answers.confirm ?? true; },
      input: async (title: string) => { calls.push(`input:${title}`); return answers.input; },
      // pi RPC 与 pi-web 都是这种空实现：返回取消订阅，但按键永远不来
      onTerminalInput: (h: (data: string) => { consume?: boolean } | undefined) => { handler = h; calls.push("onTerminalInput"); return () => { handler = undefined; }; },
      setStatus: (_key: string, value: string | undefined) => { status.push(value); },
      custom: async () => undefined,
      ...(themes ? { getAllThemes: () => themes } : {}),
    },
  };
  return { ctx, calls, status, press: (data: string) => handler?.(data) };
}

describe("readSecret", () => {
  it("pi-web（mode=tui 但 getAllThemes 为 []）：走明文兜底，不挂 onTerminalInput", async () => {
    const host = fakeHost("tui", [], { input: "pw" });
    assert.equal(await readSecret(host.ctx, "登录密码", "密码不进入对话记录"), "pw");
    assert.deepEqual(host.calls, ["confirm:登录密码", "input:密码不进入对话记录"]);
    assert.deepEqual(host.status, []);
  });

  it("pi RPC 模式（mode=rpc，onTerminalInput 是空实现）：走明文兜底", async () => {
    const host = fakeHost("rpc", undefined, { input: "pw" });
    assert.equal(await readSecret(host.ctx, "登录密码", "密码不进入对话记录"), "pw");
    assert.deepEqual(host.calls, ["confirm:登录密码", "input:密码不进入对话记录"]);
  });

  it("兜底时拒绝明文输入返回 undefined，不再弹输入框", async () => {
    const host = fakeHost("tui", [], { confirm: false, input: "pw" });
    assert.equal(await readSecret(host.ctx, "登录密码", "密码不进入对话记录"), undefined);
    assert.deepEqual(host.calls, ["confirm:登录密码"]);
  });

  it("真 TUI：掩码输入，状态栏只显示 *，Enter 返回、退格删字", async () => {
    const host = fakeHost("tui", [{ name: "system" }]);
    const pending = readSecret(host.ctx, "登录密码", "密码不进入对话记录");
    assert.deepEqual(host.calls, ["onTerminalInput"]);
    for (const key of ["a", "b", "x", "\u007f", "c"]) assert.deepEqual(host.press(key), { consume: true });
    host.press("\r");
    assert.equal(await pending, "abc");
    assert.deepEqual(host.status, ["密码不进入对话记录", "*", "**", "***", "**", "***", undefined]);
  });

  it("真 TUI：Esc 取消返回 undefined 并清掉状态", async () => {
    const host = fakeHost("tui", [{ name: "system" }]);
    const pending = readSecret(host.ctx, "登录密码", "密码不进入对话记录");
    host.press("a");
    host.press("\u001b");
    assert.equal(await pending, undefined);
    assert.equal(host.status.at(-1), undefined);
  });
});
