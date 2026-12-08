/**
 * 脚本侧的终端二维码（.mjs 版，不依赖 tsx）。
 *
 * 与 src/core/qr.ts 同一套算法（半块字符、静区、行末不留空格），
 * 这里只保留脚本需要的最小实现——scripts/*.mjs 必须能被裸 `node` 直接跑，
 * 不能 import TS。
 *
 * ⚠ 依赖只能是 package.json 里声明过的包：以前这两个脚本 import 了已删除的
 * `qrcode-terminal`，`pi-feishu register-app` / `grant-scopes` 一跑就 ERR_MODULE_NOT_FOUND。
 * test/scripts-imports.test.ts 会校验本目录下所有 import 都能解析。
 */
import qrcode from "qrcode-generator";

/** URL → 二维码字符画行（▀▄█ + 空格，每字符 1 列宽、2 模块高） */
export function qrLines(text, { quietZone = 2, level = "M" } = {}) {
  const qr = qrcode(0, level);
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  const total = size + quietZone * 2;
  const at = (y, x) => {
    const my = y - quietZone;
    const mx = x - quietZone;
    if (my < 0 || mx < 0 || my >= size || mx >= size) return false;
    return qr.isDark(my, mx);
  };
  const lines = [];
  for (let y = 0; y < total; y += 2) {
    let line = "";
    for (let x = 0; x < total; x++) {
      const top = at(y, x);
      const bottom = y + 1 < total ? at(y + 1, x) : false;
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(line.replace(/\s+$/, ""));
  }
  return lines;
}

/** 打印到 stdout（带缩进，避免部分终端把行首空白吃掉） */
export function printQr(text, { indent = "  " } = {}) {
  for (const line of qrLines(text)) console.log(`${indent}${line}`);
}
