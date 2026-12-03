import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatBytes, formatProgress } from "../src/core/format.js";

describe("formatBytes", () => {
  it("小于 1KB 显示整数 B", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1), "1 B");
    assert.equal(formatBytes(1023), "1023 B");
  });

  it("KB / MB / GB 按 1024 进制，保留合理位数", () => {
    assert.equal(formatBytes(1024), "1.0 KB");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(1024 * 1024), "1.0 MB");
    assert.equal(formatBytes(40 * 1024 * 1024), "40.0 MB");
    assert.equal(formatBytes(1.5 * 1024 * 1024), "1.5 MB");
    assert.equal(formatBytes(1024 ** 3), "1.00 GB");
    assert.equal(formatBytes(2.25 * 1024 ** 3), "2.25 GB");
  });

  it("超过 TB 仍封顶在 TB，不越界到 undefined", () => {
    assert.equal(formatBytes(1024 ** 5), "1024.00 TB");
  });

  it("非法输入不抛异常", () => {
    assert.equal(formatBytes(Number.NaN), "0 B");
    assert.equal(formatBytes(-1), "0 B");
    assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
  });
});

describe("formatProgress", () => {
  it("同时给出体积与百分比", () => {
    assert.equal(formatProgress(0, 40 * 1024 * 1024), "已传 0 B / 40.0 MB (0%)");
    assert.equal(formatProgress(12 * 1024 * 1024, 40 * 1024 * 1024), "已传 12.0 MB / 40.0 MB (30%)");
  });

  it("未传完不提前显示 100%", () => {
    // 99.9% 的字节数向下取整必须是 99，否则看起来像传完了
    const total = 1000;
    assert.equal(formatProgress(999, total), "已传 999 B / 1000 B (99%)");
  });

  it("传完（done >= total）才给 100%", () => {
    const total = 40 * 1024 * 1024;
    assert.equal(formatProgress(total, total), "已传 40.0 MB / 40.0 MB (100%)");
    // 上报值偶尔超过 total 也按 100% 收口，不出现 101%
    assert.equal(formatProgress(total + 100, total), "已传 40.0 MB / 40.0 MB (100%)");
  });

  it("total 未知时只报已传量，不编造百分比", () => {
    assert.equal(formatProgress(1024, 0), "已传 1.0 KB");
    assert.equal(formatProgress(1024, Number.NaN), "已传 1.0 KB");
    assert.equal(formatProgress(1024, -1), "已传 1.0 KB");
  });

  it("动词可替换（下载用）", () => {
    assert.equal(formatProgress(1024, 2048, "已下载"), "已下载 1.0 KB / 2.0 KB (50%)");
  });
});
