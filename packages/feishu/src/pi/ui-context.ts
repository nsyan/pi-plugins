/**
 * 扩展 UI 宿主（P0-A）：ExtensionUIContext → DialogManager → 飞书卡片。
 * 报 "rpc"（不照 pi-web 谎报 tui）——db/ssh 以 ctx.mode === "tui" 决定走 custom()，
 * rpc 模式下它们落到 ctx.ui.confirm/select/input，由这里接管。
 * 注意 SDK 形状：select(title, options) 返回「选项字符串」，confirm 返回 boolean。
 *
 * ⚠ 必须实现**全部**成员，不能只实现用到的那几个：
 * ExtensionUIContext 的成员在 1.8.0 里全是必填，`ExtensionRunner.setUIContext` 会
 * `{...ui, editor: (...) => ui.editor(...)}` 这样包一层（runner.js:364-375）——
 * 缺一个成员不会编译报错（旧代码用 `as unknown as` 掩盖），但任何扩展调用它
 * （例如某个扩展弹 editor）都会 `ui.editor is not a function` 直接把这一轮打断。
 * pi 自己的 RPC 宿主是逐个写成 no-op 的（modes/rpc/rpc-mode.js:88-224），这里照做。
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { DialogManager } from "../core/dialogs.js";

export interface UIHostOptions {
  dialogs: DialogManager;
  /** owner open_id 的惰性取值（provisioning 期可能为空——此时对话框必然无人可答，走超时） */
  ownerOpenId: () => string;
  onNotify?: (message: string, type: "info" | "warning" | "error") => void;
}

/**
 * 最小 Theme 替身：飞书卡片不渲染 ANSI，扩展拿它拼样式时原样返回文本即可。
 * 只补扩展实际会调的方法名，其余按属性访问兜底成恒等函数。
 */
function plainTheme(): ExtensionUIContext["theme"] {
  const id = (_key: string, text: string) => text;
  const base = { fg: id, bg: id, bold: (s: string) => s, dim: (s: string) => s, italic: (s: string) => s, underline: (s: string) => s, inverse: (s: string) => s, strikethrough: (s: string) => s };
  return new Proxy(base, {
    get(target: Record<string, unknown>, prop: string) {
      if (prop in target) return target[prop];
      return id;
    },
  }) as unknown as ExtensionUIContext["theme"];
}

export function createExtensionUIHost(opts: UIHostOptions): ExtensionUIContext {
  const open = (
    input: Omit<Parameters<DialogManager["open"]>[0], "dialogId" | "createdAt" | "ownerOpenId">,
  ): Promise<boolean | number | string | undefined> => {
    const { promise } = opts.dialogs.open({ ...input, ownerOpenId: opts.ownerOpenId() });
    return promise;
  };
  const host: ExtensionUIContext = {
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
    /** 多行输入：飞书侧只有单行文本回填，按 input 对话框处理（比 no-op 有用） */
    async editor(title: string, prefill?: string): Promise<string | undefined> {
      const v = await open({ kind: "input", title, placeholder: prefill ? `原内容：${prefill.slice(0, 200)}` : undefined });
      return typeof v === "string" ? v : undefined;
    },
    /** TUI 组件无法在飞书卡片里渲染：明确回 undefined，让调用方走降级分支 */
    async custom<T>(): Promise<T> {
      return undefined as T;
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
    setHeader: () => {},
    setTitle: () => {},
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    get theme() {
      return plainTheme();
    },
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "pi-feishu 不支持切换主题（飞书卡片不渲染 ANSI）" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
  return host;
}
