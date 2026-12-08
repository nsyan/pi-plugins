/**
 * 文本预算（纯函数）。
 *
 * 为什么单独成模块：飞书的限制几乎都是**字节**（卡片消息 ≤30KB、patch 的 content ≤30KB），
 * 而 JS 的 `String.length` / `slice` 是 UTF-16 码元数。中文一个字 3 字节，
 * 28K 个中文字符 ≈ 84KB —— 用 `.length` 截断看着「没超」，实际每次 patch 都 230025。
 * 另外不能切在代理对中间，否则会产生孤立的半截 emoji（飞书渲染成方块）。
 */

export interface Truncation {
  text: string;
  /** 是否发生了截断（false 时 text 就是入参原文） */
  truncated: boolean;
  /** 截断后的字节数（未截断时为原文字节数） */
  bytes: number;
}

/** UTF-8 字节数（Buffer 在 node 里恒可用；浏览器构建时由调用方保证不在前端调用） */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 按 UTF-8 字节预算截断，落在字符边界上。
 * 二分按码元找最大可行长度，再回退到非代理对边界。
 */
export function truncateBytes(text: string, maxBytes: number): Truncation {
  const total = byteLength(text);
  if (total <= maxBytes) return { text, truncated: false, bytes: total };
  if (maxBytes <= 0) return { text: "", truncated: true, bytes: 0 };

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  // 不要切在高位代理与低位代理之间
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  const out = text.slice(0, lo);
  return { text: out, truncated: true, bytes: byteLength(out) };
}
