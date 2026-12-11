import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MASK_UNAVAILABLE_MESSAGE, readSecret, type SecretCtx } from "../src/ui/secret.js";

// 回归：RPC/web 模式下 onTerminalInput 存在但是空实现。
// 旧代码按「有没有这个方法」判能力，于是订阅进去的回调永不触发，Promise 永挂，
// ssh_host_save 卡在「正在运行」，点停止也收不回来，只能杀 pi-web。
function rpcCtx(overrides: Partial<SecretCtx["ui"]> = {}): { ctx: SecretCtx; calls: string[] } {
  const calls: string[] = [];
  const ctx: SecretCtx = {
    mode: "rpc",
    ui: {
      confirm: async (title) => {
        calls.push(`confirm:${title}`);
        return true;
      },
      input: async (prompt) => {
        calls.push(`input:${prompt}`);
        return "明文密码";
      },
      // 关键：存在，但订阅进去的回调永远不会被调用
      onTerminalInput: () => {
        calls.push("onTerminalInput");
        return () => {};
      },
      setStatus: (key, value) => {
        calls.push(`setStatus:${key}:${value ?? ""}`);
      },
      ...overrides,
    },
  };
  return { ctx, calls };
}

describe("readSecret 在非 TUI 模式退回明文输入", () => {
  it("rpc 模式不订阅终端输入，先确认再走 ui.input", async () => {
    const { ctx, calls } = rpcCtx();
    const value = await readSecret(ctx, "登录密码", "密码不进入对话记录");
    assert.equal(value, "明文密码");
    assert.deepEqual(calls, ["confirm:登录密码", "input:密码不进入对话记录"]);
    assert.ok(!calls.includes("onTerminalInput"), "RPC 下绝不能走 onTerminalInput 分支");
  });

  it("用户在明文提示上拒绝就返回 undefined，不弹输入框", async () => {
    const { ctx, calls } = rpcCtx({ confirm: async () => false });
    const value = await readSecret(ctx, "登录密码", "密码不进入对话记录");
    assert.equal(value, undefined);
    assert.deepEqual(calls, []);
  });

  it("json / print 模式没有 ui 交互，也走同一条明文路径", async () => {
    for (const mode of ["json", "print", undefined]) {
      const { ctx, calls } = rpcCtx();
      ctx.mode = mode;
      const value = await readSecret(ctx, "登录密码", "密码不进入对话记录");
      assert.equal(value, "明文密码", `mode=${mode}`);
      assert.ok(!calls.includes("onTerminalInput"), `mode=${mode}`);
    }
  });

  it("TUI 但宿主没给 onTerminalInput 时也不能挂", async () => {
    const { ctx } = rpcCtx();
    ctx.mode = "tui";
    ctx.ui.onTerminalInput = undefined;
    const value = await readSecret(ctx, "登录密码", "密码不进入对话记录");
    assert.equal(value, "明文密码");
  });

  it("明文提示文案保持原样", () => {
    assert.match(MASK_UNAVAILABLE_MESSAGE, /不能掩码/);
  });
});

describe("readSecret 的 abort 出口", () => {
  it("已经 abort 的 signal 直接返回 undefined", async () => {
    const { ctx, calls } = rpcCtx();
    const controller = new AbortController();
    controller.abort();
    const value = await readSecret(ctx, "登录密码", "密码不进入对话记录", controller.signal);
    assert.equal(value, undefined);
    assert.deepEqual(calls, []);
  });

  it("TUI 掩码输入在 abort 时立刻收尾并清状态", async () => {
    const statuses: string[] = [];
    let handler: ((data: string) => { consume?: boolean } | undefined) | undefined;
    let unsubscribed = 0;
    const ctx: SecretCtx = {
      mode: "tui",
      ui: {
        confirm: async () => true,
        input: async () => undefined,
        onTerminalInput: (fn) => {
          handler = fn;
          return () => {
            unsubscribed += 1;
          };
        },
        setStatus: (_key, value) => statuses.push(value ?? "<cleared>"),
      },
    };
    const controller = new AbortController();
    const pending = readSecret(ctx, "登录密码", "密码不进入对话记录", controller.signal);
    // 掩码输入已就绪
    assert.ok(handler, "TUI 下应注册终端输入");
    handler!("abc");
    controller.abort();
    const value = await pending;
    assert.equal(value, undefined, "abort 必须 resolve，不能挂着");
    assert.equal(unsubscribed, 1, "监听只退订一次");
    assert.equal(statuses.at(-1), "<cleared>", "收尾要清掉状态栏");
  });

  it("TUI 回车正常返回，且重复 finish 不重复退订", async () => {
    let handler: ((data: string) => { consume?: boolean } | undefined) | undefined;
    let unsubscribed = 0;
    const ctx: SecretCtx = {
      mode: "tui",
      ui: {
        confirm: async () => true,
        input: async () => undefined,
        onTerminalInput: (fn) => {
          handler = fn;
          return () => {
            unsubscribed += 1;
          };
        },
        setStatus: () => {},
      },
    };
    const controller = new AbortController();
    const pending = readSecret(ctx, "登录密码", "密码不进入对话记录", controller.signal);
    handler!("p");
    handler!("w");
    handler!("\r");
    const value = await pending;
    assert.equal(value, "pw");
    controller.abort();
    assert.equal(unsubscribed, 1, "回车后再 abort 不该再退订一次");
  });
});
