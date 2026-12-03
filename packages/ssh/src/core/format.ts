// core/format.ts —— 传输进度与体积的人话格式化。纯函数，零 pi 依赖。
//
// 单位按 1024 进制（与 db 插件 mongodb 方言的 formatBytes 口径一致），
// 显示成 B / KB / MB / GB —— 用户口语里说「多少 MB」，写 MiB 反而要多解释一句。

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** 字节数 → `40.0 MB`。小于 1KB 显示整数 B，其余保留一位小数（GB 以上两位）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const digits = unit >= 3 ? 2 : 1;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

/**
 * 传输进度文案：`已传 12.3 MB / 40.0 MB (31%)`。
 *
 * 百分比用 floor：未传完时不会提前显示 100%，传完（done >= total）才给 100%。
 * total 未知（0 或非有限数）时只报已传量，不编造百分比。
 */
export function formatProgress(done: number, total: number, verb = "已传"): string {
  const transferred = formatBytes(done);
  if (!Number.isFinite(total) || total <= 0) return `${verb} ${transferred}`;
  const pct = done >= total ? 100 : Math.floor((done / total) * 100);
  return `${verb} ${transferred} / ${formatBytes(total)} (${pct}%)`;
}
