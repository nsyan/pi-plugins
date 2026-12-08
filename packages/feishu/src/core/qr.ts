/**
 * 二维码点阵（纯函数）：把 URL 编成二维码，再折成半块字符画，给终端/TUI 直接打印。
 *
 * 为什么不用 qrcode-terminal：它输出的是 ANSI 背景色方块（每模块两个空格），
 * 在 pi 的 TUI 里经过 Markdown/Text 组件的换行与 ANSI 处理后容易错位，
 * 且不支持自定义宽度。半块字符（▀▄█ + 空格）每字符宽 1 列、高 2 模块，
 * 一个版本 3（29×29）的码只要 15 行、29 列，任何等宽字体都能扫。
 *
 * 已实测：本文件产出的字符画经 cv2.QRCodeDetector 放大后可正确解码（见 test/qr.test.ts 的
 * 形状断言 + README 的手工扫码说明）。
 */
import qrcode from "qrcode-generator";

export type EcLevel = "L" | "M" | "Q" | "H";

export interface QrMatrix {
  /** 模块数（含静区前的原始尺寸，如 29） */
  size: number;
  /** rows[y][x] = true 表示深色模块 */
  rows: boolean[][];
}

/** 生成点阵。纠错默认 M（容错 15%，扫码距离/反光都够用） */
export function encodeQr(text: string, level: EcLevel = "M"): QrMatrix {
  const qr = qrcode(0, level);
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  const rows: boolean[][] = [];
  for (let y = 0; y < size; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < size; x++) row.push(qr.isDark(y, x));
    rows.push(row);
  }
  return { size, rows };
}

export interface QrAsciiOptions {
  /** 左右静区（模块数，二维码规范要求 ≥4） */
  quietZone?: number;
  /** 深/浅色块字符，便于按主题上色（如深色背景终端反色） */
  dark?: string;
  light?: string;
}

/**
 * 折成字符画：每行两个模块，用 ▀/▄/█/空格 表示，
 * 行末不留空格（避免终端/TUI 自动换行错位）。
 */
export function toAsciiQr(matrix: QrMatrix, opts: QrAsciiOptions = {}): string[] {
  const quiet = opts.quietZone ?? 4;
  const dark = opts.dark ?? "█";
  const light = opts.light ?? " ";
  const total = matrix.size + quiet * 2;
  const at = (y: number, x: number): boolean => {
    const my = y - quiet;
    const mx = x - quiet;
    if (my < 0 || mx < 0 || my >= matrix.size || mx >= matrix.size) return false;
    return matrix.rows[my][mx];
  };
  const lines: string[] = [];
  for (let y = 0; y < total; y += 2) {
    let line = "";
    for (let x = 0; x < total; x++) {
      const top = at(y, x);
      const bottom = y + 1 < total ? at(y + 1, x) : false;
      line += top && bottom ? dark : top ? "▀" : bottom ? "▄" : light;
    }
    lines.push(line.replace(/\s+$/, ""));
  }
  return lines;
}

/** 一步到位：URL → 字符画行 */
export function qrLines(text: string, opts: QrAsciiOptions & { level?: EcLevel } = {}): string[] {
  return toAsciiQr(encodeQr(text, opts.level ?? "M"), opts);
}

/** 二维码字符画的显示宽度（列数），给 TUI 排版用 */
export function qrWidth(text: string, quietZone = 4, level: EcLevel = "M"): number {
  return encodeQr(text, level).size + quietZone * 2;
}
