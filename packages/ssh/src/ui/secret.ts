// ui/secret.ts —— 掩码输入。TUI 有真终端才能掩码，其余模式退回明文 input。
//
// 这一层出过两次事故，别把判据改回去：
// 1. 用 `onTerminalInput` 是否存在来探测「能不能掩码」。RPC/web 模式下这个方法照样存在，
//    只是返回一个空的退订函数（pi docs/rpc-extension-ui.md：onTerminalInput() returns a
//    no-op unsubscribe function），订阅进去的回调永远不会被调用。于是 new Promise 永不
//    resolve，ssh_host_save 卡死在「正在运行」，点停止也只中止 agent，那个 Promise 没人
//    收，最后只能杀 pi-web。判据必须是 ctx.mode === "tui"。
// 2. Promise 没有 abort 出口。用户点停止时 signal 会 abort，掩码输入必须跟着收尾。

export interface SecretCtx {
  /** "tui" | "rpc" | "json" | "print"。只有 tui 有真实终端输入。 */
  mode?: string;
  ui: {
    confirm: (title: string, message: string) => Promise<boolean>;
    input: (title: string, placeholder?: string) => Promise<string | undefined>;
    onTerminalInput?: (handler: (data: string) => { consume?: boolean } | undefined) => () => void;
    setStatus?: (key: string, value: string | undefined) => void;
  };
}

export const MASK_UNAVAILABLE_MESSAGE =
  "当前界面不能掩码。密码会明文输入，并且只进本次调用，不写入命令。继续？";

export async function readSecret(
  ctx: SecretCtx,
  title: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const canMask =
    ctx.mode === "tui" &&
    typeof ctx.ui.onTerminalInput === "function" &&
    typeof ctx.ui.setStatus === "function";
  if (!canMask) {
    const accepted = await ctx.ui.confirm(title, MASK_UNAVAILABLE_MESSAGE);
    if (!accepted || signal?.aborted) return undefined;
    return ctx.ui.input(prompt, title);
  }
  const setStatus = ctx.ui.setStatus!.bind(ctx.ui);
  setStatus("ssh-secret", prompt);
  return new Promise((resolve) => {
    let value = "";
    let done = false;
    // 回车、Esc/Ctrl-C、停止（abort）走同一条出口：关监听、清状态、resolve 一次。
    const finish = (result: string | undefined) => {
      if (done) return;
      done = true;
      off();
      signal?.removeEventListener("abort", onAbort);
      setStatus("ssh-secret", undefined);
      resolve(result);
    };
    const onAbort = () => finish(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const off = ctx.ui.onTerminalInput!((data) => {
      if (data === "\r" || data === "\n") {
        finish(value);
        return { consume: true };
      }
      if (data === "\u0003" || data === "\u001b") {
        finish(undefined);
        return { consume: true };
      }
      if (data === "\u007f" || data === "\b") value = value.slice(0, -1);
      else value += data;
      setStatus("ssh-secret", "*".repeat(value.length) || prompt);
      return { consume: true };
    });
  });
}
