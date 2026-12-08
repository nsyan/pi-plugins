/**
 * TUI 侧渲染：把向导状态渲染成终端界面（只用 pi 的 ctx.ui，不 import pi-tui 组件，
 * 保持本文件可被 tsx 直接跑、也方便单测纯函数部分）。
 *
 * 三条展示要求（用户明确提的）：
 * 1. 二维码必须在终端里画出来（半块字符，见 core/qr.ts）；
 * 2. 链接必须显示成可点的超链接（OSC 8；不支持时退化成「链接：URL」纯文本）；
 * 3. 浏览器自动打开（由 src/setup/browser.ts 负责，这里只决定「什么时候开」）。
 */
import { qrLines } from "../core/qr.js";

/** OSC 8 超链接。不支持的终端会忽略转义序列，只剩可见文本 —— 不会破坏排版 */
export function hyperlink(text: string, url: string): string {
  return `\u001b]8;;${url}\u0007${text}\u001b]8;;\u0007`;
}

/** 终端是否支持 OSC 8（与 pi 的 PI_HYPERLINKS 覆盖一致：1/0/auto） */
export function hyperlinksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.PI_HYPERLINKS ?? "auto").toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  const term = env.TERM_PROGRAM ?? "";
  if (/iTerm|WezTerm|vscode|Hyper|kitty|ghostty/i.test(term)) return true;
  if (env.KITTY_WINDOW_ID || env.WT_SESSION || env.TERM_PROGRAM_VERSION) return true;
  // 常见现代化终端；保守起见不认识的一律不给 OSC 8（纯文本照样能复制）
  return /kitty|wezterm|ghostty|iterm|vscode/i.test(env.TERM ?? "");
}

/** 一行链接：可点则 OSC 8，否则「链接：<url>」 */
export function linkLine(label: string, url: string, env?: NodeJS.ProcessEnv): string {
  return hyperlinksEnabled(env) ? `${label}：${hyperlink(url, url)}` : `${label}：${url}`;
}

export interface QrPanelInput {
  url: string;
  /** 二维码上方的说明 */
  title?: string;
  /** 二维码下方的补充（过期时间、备选操作） */
  footer?: string[];
  env?: NodeJS.ProcessEnv;
}

/** 二维码面板的纯文本行（TUI 与 CLI 共用同一份排版） */
export function qrPanelLines(input: QrPanelInput): string[] {
  const lines: string[] = [];
  if (input.title) lines.push(input.title, "");
  lines.push(...qrLines(input.url, { quietZone: 2 }));
  lines.push("");
  lines.push(linkLine("链接", input.url, input.env));
  if (input.footer?.length) lines.push(...input.footer);
  return lines;
}

/**
 * 卡片式外框：终端宽度不够时自动不画框（避免二维码被折行毁掉）。
 * 二维码是刚性排版，宁可少装饰也不能错位。
 */
export function boxed(lines: string[], width: number, theme?: { fg?: (k: string, s: string) => string }): string[] {
  const inner = Math.max(...lines.map((l) => visibleWidth(l)));
  if (width < inner + 4) return lines;
  const paint = theme?.fg ?? ((_k: string, s: string) => s);
  const top = paint("dim", `┌${"─".repeat(inner + 2)}┐`);
  const bottom = paint("dim", `└${"─".repeat(inner + 2)}┘`);
  const body = lines.map((l) => `${paint("dim", "│")} ${l}${" ".repeat(inner - visibleWidth(l))} ${paint("dim", "│")}`);
  return [top, ...body, bottom];
}

/** 可见宽度：CJK/全角按 2 列，ANSI/OSC 序列按 0 列 */
export function visibleWidth(s: string): number {
  const plain = s
    .replace(/\u001b\]8;;[^\u0007]*\u0007/g, "") // OSC 8
    .replace(/\u001b\[[0-9;]*m/g, ""); // SGR
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    w += isWide(cp) ? 2 : 1;
  }
  return w;
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff)
  );
}

/** 把终端里可能带 ANSI 的行按显示宽度截断（不切断转义序列） */
export function truncateVisible(s: string, width: number): string {
  if (visibleWidth(s) <= width) return s;
  let out = "";
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\u001b") {
      // 吞掉整个转义序列，保留在输出里（不影响后续宽度）
      const m = /^\u001b(\][^\u0007]*\u0007|\[[0-9;]*[A-Za-z])/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    const cp = ch.codePointAt(0) ?? 0;
    const cw = isWide(cp) ? 2 : 1;
    if (w + cw > width) break;
    out += ch;
    w += cw;
  }
  // 截断点之后可能还残留 SGR/OSC 收尾序列，必须补上，否则样式会“漏”到后续行
  const rest = s.slice(s.indexOf(out) + out.length);
  const trailing = rest.match(/\u001b(\][^\u0007]*\u0007|\[[0-9;]*[A-Za-z])/g);
  if (trailing) out += trailing.join("");
  return out;
}
