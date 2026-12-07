/**
 * 扩展 UI 宿主（P0-A）：ExtensionUIContext → DialogManager → 飞书卡片。
 * 报 "rpc"（不照 pi-web 谎报 tui）——db/ssh 以 ctx.mode === "tui" 决定走 custom()，
 * rpc 模式下它们落到 ctx.ui.confirm/select/input，由这里接管。
 * TUI 专用方法（setWidget/setFooter/setStatus/onTerminalInput…）全部 no-op。
 * 注意 SDK 形状：select(title, options) 返回「选项字符串」，confirm 返回 boolean。
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { DialogManager } from "../core/dialogs.js";

export interface UIHostOptions {
  dialogs: DialogManager;
  /** owner open_id 的惰性取值（provisioning 期可能为空——此时对话框必然无人可答，走超时） */
  ownerOpenId: () => string;
  onNotify?: (message: string, type: "info" | "warning" | "error") => void;
}

export function createExtensionUIHost(opts: UIHostOptions): ExtensionUIContext {
  const open = (
    input: Omit<Parameters<DialogManager["open"]>[0], "dialogId" | "createdAt" | "ownerOpenId">,
  ): Promise<boolean | number | string | undefined> => {
    const { promise } = opts.dialogs.open({ ...input, ownerOpenId: opts.ownerOpenId() });
    return promise;
  };
  const host = {
    async select(title: string, options: string[]): Promise<string | undefined> {
      if (options.length === 0) return undefined;
      const idx = await open({ kind: "select", title, options: [...options] });
      return typeof idx === "number" ? options[idx] : undefined;
    },
    async confirm(title: string, message: string): Promise<boolean> {
      return (await open({ kind: "confirm", title, markdown: message })) === true;
    },
    async input(title: string, placeholder?: string): Promise<string | undefined> {
      const v = await open({ kind: "input", title, placeholder });
      return typeof v === "string" ? v : undefined;
    },
    notify(message: string, type?: "info" | "warning" | "error"): void {
      opts.onNotify?.(message, type ?? "info");
    },
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
  };
  return host as unknown as ExtensionUIContext;
}
