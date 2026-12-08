import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverHostPackageDir, loadHostSdk, resolveHostEntry, resolveHostPackageDir } from "../src/pi/host-sdk.js";

/**
 * 宿主 pi 包是 host-provided：只能声明在 peerDependencies，pi 安装时又用 --omit=peer，
 * 所以从插件目录**永远解析不到**。daemon 靠这里的三级定位找到「宿主那一份」。
 * 真实事故见 src/pi/host-sdk.ts 顶部注释（0.1.0/0.1.1 daemon 起不来）。
 */

/** 造一个假的宿主包：<root>/@earendil-works/pi-coding-agent/{package.json,dist/index.js} */
function fakeHost(root: string): string {
  const dir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "9.9.9" }));
  writeFileSync(join(dir, "dist", "index.js"), "export const FAKE = 'from-fake-host';\nexport function getPackageDir(){ return 'x'; }\n");
  return dir;
}

test("host-sdk：PI_PACKAGE_DIR 优先，指向谁就用谁", () => {
  const root = mkdtempSync(join(tmpdir(), "hostdir-"));
  try {
    const dir = fakeHost(root);
    const env = { PI_PACKAGE_DIR: dir } as unknown as NodeJS.ProcessEnv;
    assert.equal(resolveHostPackageDir(env), dir);
    assert.equal(resolveHostEntry(env), join(dir, "dist", "index.js"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host-sdk：loadHostSdk 在显式覆盖时真的加载那一份（不是仓库里解析到的那份）", async () => {
  const root = mkdtempSync(join(tmpdir(), "hostdir-"));
  try {
    const dir = fakeHost(root);
    const mod: any = await loadHostSdk({ PI_PACKAGE_DIR: dir } as unknown as NodeJS.ProcessEnv);
    assert.equal(mod.FAKE, "from-fake-host");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host-sdk：无环境变量时靠 discovery 定位（全局 npm root 优先，其次 PATH 上的 pi）", () => {
  const root = mkdtempSync(join(tmpdir(), "hostpath-"));
  try {
    const fakeDir = fakeHost(root);
    const binDir = join(root, "node_modules", ".bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const found = discoverHostPackageDir({ PATH: binDir } as unknown as NodeJS.ProcessEnv);
    assert.ok(found, "应当能定位到某个宿主包");
    // 本机装了全局 pi 时全局优先；没装才会落到 PATH 上的 pi（这里两者都是合法宿主）
    assert.ok(found === fakeDir || /@earendil-works[\\/]pi-coding-agent$/.test(found), `实际 ${found}`);
    const pkg = JSON.parse(readFileSync(join(found, "package.json"), "utf8"));
    assert.equal(pkg.name, "@earendil-works/pi-coding-agent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host-sdk：PI_PACKAGE_DIR 指向不存在的目录时不要当成命中", () => {
  const env = { PI_PACKAGE_DIR: "/definitely/not/a/pi/install" } as unknown as NodeJS.ProcessEnv;
  // 允许解析到别的合法来源（仓库/全局），但绝不能原样返回这个坏路径
  assert.notEqual(resolveHostPackageDir(env), "/definitely/not/a/pi/install");
});
