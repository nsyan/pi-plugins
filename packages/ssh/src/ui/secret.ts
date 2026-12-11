// ui/secret.ts —— 掩码输入。真终端才能掩码，其余模式退回明文 input。
//
// 这一层出过三次事故，别把判据改回去：
// 1. 用 `onTerminalInput` 是否存在来探测「能不能掩码」。RPC/web 模式下这个方法照样存在，
//    只是返回一个空的退订函数（pi docs/rpc-extension-ui.md：onTerminalInput() returns a
//    no-op unsubscribe function），订阅进去的回调永远不会被调用。于是 new Promise 永不
//    resolve，ssh_host_save 卡死在「正在运行」，点停止也只中止 agent，那个 Promise 没人
//    收，最后只能杀 pi-web。判据必须是 ctx.mode === "tui"。
// 2. Promise 没有 abort 出口。用户点停止时 signal 会 abort，掩码输入必须跟着收尾。
// 3. 只看 ctx.mode === "tui" 仍不够：pi-web 从 0.10 起谎报 mode="tui"（仓库 README 有
//    记录），0.1.101 在网页里照样走掩码路径——状态栏出现一个收不到按键的掩码提示，
//    用户没地方输密码（实测：保存主机两轮都只能点停止）。真 TUI 的判据统一走
//    confirm.ts 的 isRealTuiHost()：pi-web 的 getAllThemes() 恒返回 []，真 TUI 至少含
//    内置 system 主题，永远非空。

import { isRealTuiHost } from "./confirm.js";

export interface SecretCtx {
  /** "tui" | "rpc" | "json" | "print"。注意 pi-web 会把 mode 谎报成 "tui"，不能单看它。 */
  mode?: string;
  ui: {
    confirm: (title: string, message: string) => Promise<boolean>;
    input: (title: string, placeholder?: string) => Promise<string | undefined>;
    onTerminalInput?: (handler: (data: string) => { consume?: boolean } | undefined) => () => void;
    setStatus?: (key: string, value: string | undefined) => void;
    /** isRealTuiHost 探针用：真 TUI 才有 custom 渲染；pi-web 的 getAllThemes() 恒 []。 */
    custom?: (...args: never[]) => unknown;
    getAllThemes?: () => unknown;
  };
}

export const MASK_UNAVAILABLE_NOTICE =
  "当前界面不能掩码，输入会明文显示；只进本次调用，不写入命令、不进对话记录";

export async function readSecret(
  ctx: SecretCtx,
  title: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  // 真 TUI 才掩码：pi-web 谎报 mode="tui"，必须走 getAllThemes 探针（事故 3）。
  const canMask =
    isRealTuiHost(ctx) &&
    typeof ctx.ui.onTerminalInput === "function" &&
    typeof ctx.ui.setStatus === "function";
  if (!canMask) {
    // 明文风险告知并入输入框标题：网页模式下不再单独弹一个确认框（用户实测反馈：
    // 保存主机四连弹，其中「能不能掩码」的确认没有独立价值，输入框本身就是门禁）。
    if (signal?.aborted) return undefined;
    return ctx.ui.input(`${title}——${MASK_UNAVAILABLE_NOTICE}`, prompt);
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
