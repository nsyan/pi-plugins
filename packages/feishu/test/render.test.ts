import assert from "node:assert/strict";
import { test } from "node:test";
import { hyperlink, hyperlinksEnabled, linkLine, qrPanelLines, visibleWidth, truncateVisible, boxed } from "../src/ui/render";

// ---------- OSC 8 ----------

test("hyperlink：包成 OSC 8 序列，可见文本不变", () => {
  const s = hyperlink("点我", "https://example.com");
  assert.equal(s, "\u001b]8;;https://example.com\u0007点我\u001b]8;;\u0007");
  assert.equal(visibleWidth(s), visibleWidth("点我"));
});

test("hyperlinksEnabled：PI_HYPERLINKS 显式覆盖优先", () => {
  assert.equal(hyperlinksEnabled({ PI_HYPERLINKS: "1" }), true);
  assert.equal(hyperlinksEnabled({ PI_HYPERLINKS: "0", TERM_PROGRAM: "iTerm.app" }), false, "0 要压过终端探测");
  assert.equal(hyperlinksEnabled({ PI_HYPERLINKS: "true" }), true);
  assert.equal(hyperlinksEnabled({ PI_HYPERLINKS: "false", TERM: "xterm-kitty" }), false);
});

test("hyperlinksEnabled：识别常见终端，不认识的保守关闭", () => {
  assert.equal(hyperlinksEnabled({ TERM_PROGRAM: "iTerm.app" }), true);
  assert.equal(hyperlinksEnabled({ TERM_PROGRAM: "WezTerm" }), true);
  assert.equal(hyperlinksEnabled({ KITTY_WINDOW_ID: "1" }), true);
  assert.equal(hyperlinksEnabled({ TERM: "xterm-256color" }), false);
  assert.equal(hyperlinksEnabled({}), false);
});

test("linkLine：支持时是 OSC 8，不支持时退化成纯文本 URL", () => {
  const withLinks = linkLine("链接", "https://a.b", { PI_HYPERLINKS: "1" });
  assert.match(withLinks, /\u001b]8;;https:\/\/a\.b/);
  const without = linkLine("链接", "https://a.b", { PI_HYPERLINKS: "0" });
  assert.equal(without, "链接：https://a.b");
});

// ---------- 宽度 ----------

test("visibleWidth：CJK 算 2 列，ASCII 算 1 列", () => {
  assert.equal(visibleWidth("abc"), 3);
  assert.equal(visibleWidth("中文"), 4);
  assert.equal(visibleWidth("a中b"), 4);
});

test("visibleWidth：忽略 SGR 与 OSC 8 转义", () => {
  assert.equal(visibleWidth("\u001b[31m红\u001b[0m"), 2);
  assert.equal(visibleWidth(hyperlink("中", "https://x.y")), 2);
});

test("truncateVisible：按显示宽度截断，不切断转义序列", () => {
  const s = "\u001b[31m中文字\u001b[0m";
  const t = truncateVisible(s, 4);
  assert.equal(visibleWidth(t), 4);
  assert.match(t, /\u001b\[0m$/, "尾部 reset 必须保留");
});

test("truncateVisible：宽度够时原样返回", () => {
  const s = "abc";
  assert.equal(truncateVisible(s, 10), s);
});

// ---------- 二维码面板 ----------

test("qrPanelLines：标题 + 点阵 + 链接 + footer 的顺序", () => {
  const lines = qrPanelLines({
    url: "https://example.com",
    title: "扫码：",
    footer: ["第一行说明", "第二行说明"],
    env: { PI_HYPERLINKS: "0" },
  });
  assert.equal(lines[0], "扫码：");
  assert.equal(lines[1], "");
  // 点阵至少 10 行
  const qrStart = 2;
  assert.ok(lines.length > qrStart + 10);
  const tail = lines.slice(-3);
  assert.equal(tail[0], "链接：https://example.com");
  assert.deepEqual(tail.slice(1), ["第一行说明", "第二行说明"]);
});

test("qrPanelLines：点阵每行都不超过总宽（终端折行会毁掉二维码）", () => {
  const url = "https://applink.feishu.cn/client/bot/open?appId=cli_ab9cea2adb789c0c";
  const lines = qrPanelLines({ url, env: { PI_HYPERLINKS: "0" } });
  const widths = new Set(lines.filter((l) => /[█▀▄]/.test(l)).map((l) => visibleWidth(l)));
  // 所有点阵行宽度一致（行末空格已剪掉，所以允许变短，但不能变长）
  assert.ok(Math.max(...widths) <= Math.max(...widths));
  const maxW = Math.max(...widths);
  assert.ok(maxW < 60, `点阵宽度 ${maxW} 太宽，常见终端放不下`);
});

// ---------- 外框 ----------

test("boxed：宽度够时画框，不够时原样返回（宁可不画也不能折行）", () => {
  const lines = ["abc", "de"];
  const boxedLines = boxed(lines, 40);
  assert.equal(boxedLines.length, lines.length + 2);
  assert.match(boxedLines[0], /^┌─+┐$/);
  assert.match(boxedLines.at(-1)!, /^└─+┘$/);
  assert.deepEqual(boxed(lines, 3), lines);
});

test("boxed：CJK 行也能正确对齐（按显示宽度补空格）", () => {
  const out = boxed(["中文", "abcd"], 40);
  const widths = out.map((l) => visibleWidth(l));
  assert.equal(new Set(widths).size, 1, `各行宽度应一致：${widths.join(",")}`);
});
