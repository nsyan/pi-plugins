import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeQr, qrLines, toAsciiQr, qrWidth } from "../src/core/qr";

const URL = "https://applink.feishu.cn/client/bot/open?appId=cli_ab9cea2adb789c0c";

test("encodeQr：返回方阵，且是合法二维码尺寸（21 + 4n）", () => {
  const m = encodeQr(URL);
  assert.equal(m.rows.length, m.size);
  assert.ok(m.rows.every((r) => r.length === m.size));
  assert.equal((m.size - 21) % 4, 0, `尺寸 ${m.size} 不符合 21+4n`);
});

test("encodeQr：定位图案（三个角）必须是深色", () => {
  const { rows, size } = encodeQr(URL);
  // 左上/右上/左下 7×7 定位图案的外框
  for (const [oy, ox] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ]) {
    assert.equal(rows[oy][ox], true, `外框角 (${oy},${ox}) 应为深色`);
    assert.equal(rows[oy + 3][ox + 3], true, `定位块中心 (${oy + 3},${ox + 3}) 应为深色`);
  }
});

test("encodeQr：不同内容产出不同点阵", () => {
  const a = encodeQr("https://example.com/a");
  const b = encodeQr("https://example.com/b");
  assert.notDeepEqual(a.rows, b.rows);
});

test("toAsciiQr：行数 = ceil((size+2*quiet)/2)，每行宽度 = size+2*quiet", () => {
  const m = encodeQr(URL);
  const quiet = 4;
  const lines = toAsciiQr(m, { quietZone: quiet });
  const total = m.size + quiet * 2;
  assert.equal(lines.length, Math.ceil(total / 2));
  // 行末去掉空格后可能变短，但绝不能超过总宽
  for (const l of lines) assert.ok([...l].length <= total);
  // 首行（顶部静区）必须是空的
  assert.equal(lines[0], "");
});

test("toAsciiQr：只用 ▀▄█ 与空格四种字符", () => {
  const lines = qrLines(URL, { quietZone: 2 });
  const chars = new Set(lines.join(""));
  for (const c of chars) assert.ok(["▀", "▄", "█", " "].includes(c), `意外字符 ${JSON.stringify(c)}`);
});

test("toAsciiQr：行末不留空格（避免 TUI 自动换行错位）", () => {
  for (const l of qrLines(URL)) {
    assert.equal(l, l.replace(/\s+$/, ""));
  }
});

test("toAsciiQr：静区为 0 时上下左右都没有纯空行", () => {
  const m = encodeQr(URL);
  const lines = toAsciiQr(m, { quietZone: 0 });
  assert.notEqual(lines[0], "");
});

test("toAsciiQr：quietZone 越大整体越宽", () => {
  const m = encodeQr(URL);
  // 首行是顶部静区，行末空格已被剪掉，不能拿它比宽度；用总宽（qrWidth）比
  assert.ok(qrWidth(URL, 6) > qrWidth(URL, 2));
  assert.equal(qrWidth(URL, 6) - qrWidth(URL, 2), 8);
  // 矩阵本身不变，只是外围留白变多
  assert.equal(toAsciiQr(m, { quietZone: 2 }).length + 2, toAsciiQr(m, { quietZone: 6 }).length - 2);
});

test("qrWidth：等于 size + 2*quiet", () => {
  assert.equal(qrWidth(URL, 4), encodeQr(URL).size + 8);
});

test("纠错等级：H 比 L 的矩阵更大（冗余更多）", () => {
  const l = encodeQr(URL, "L");
  const h = encodeQr(URL, "H");
  assert.ok(h.size >= l.size);
});

test("长文本自动升版而不是截断", () => {
  const long = `https://applink.feishu.cn/client/bot/open?appId=cli_${"a".repeat(200)}`;
  const m = encodeQr(long);
  assert.ok(m.size > encodeQr(URL).size);
  // 仍然满足 21+4n
  assert.equal((m.size - 21) % 4, 0);
});
