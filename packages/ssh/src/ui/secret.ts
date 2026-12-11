// src/ui/secret.ts —— 密码输入（展示层）。密码只回给调用方，不进对话记录。
//
// 掩码输入靠 onTerminalInput 截按键 + setStatus 回显 `*`，只有真 TUI 会把按键送进来。
// pi 的 RPC 模式和 pi-web 都把 onTerminalInput 定义成空实现（pi-web 报 mode="tui"，能画 custom() 但没有终端按键），
// 只看方法在不在就会走掩码分支：按键永远到不了，Promise 永不 settle，保存密码主机直接卡死。
// 所以按 isRealTuiHost 判宿主，非真 TUI 一律走明文 input 兜底（先确认，再弹输入框）。
import { isRealTuiHost } from "./confirm.js";

export async function readSecret(
  ctx: { mode?: string; ui: { confirm: (title: string, message: string) => Promise<boolean>; input: (title: string, placeholder?: string) => Promise<string | undefined>; onTerminalInput?: (handler: (data: string) => { consume?: boolean } | undefined) => () => void; setStatus?: (key: string, value: string | undefined) => void } },
  title: string,
  prompt: string,
): Promise<string | undefined> {
  if (!isRealTuiHost(ctx) || !ctx.ui.onTerminalInput || !ctx.ui.setStatus) {
    const accepted = await ctx.ui.confirm(title, "当前界面不能掩码。密码会明文输入，并且只进本次调用，不写入命令。继续？");
    if (!accepted) return undefined;
    return ctx.ui.input(prompt, title);
  }
  const setStatus = ctx.ui.setStatus.bind(ctx.ui);
  setStatus("ssh-secret", prompt);
  return new Promise((resolve) => {
    let value = "";
    const off = ctx.ui.onTerminalInput!((data) => {
      if (data === "\r" || data === "\n") {
        off();
        setStatus("ssh-secret", undefined);
        resolve(value);
        return { consume: true };
      }
      if (data === "\u0003" || data === "\u001b") {
        off();
        setStatus("ssh-secret", undefined);
        resolve(undefined);
        return { consume: true };
      }
      if (data === "\u007f" || data === "\b") value = value.slice(0, -1);
      else value += data;
      setStatus("ssh-secret", "*".repeat(value.length) || prompt);
      return { consume: true };
    });
  });
}
