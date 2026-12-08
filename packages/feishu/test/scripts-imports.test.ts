import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

/**
 * 脚本的 import 必须都能解析。
 *
 * 真实事故：package.json 把 `qrcode-terminal` 换成 `qrcode-generator` 后，
 * scripts/register-app.mjs 与 grant-scopes.mjs 还在 import 已删除的包，
 * `pi-feishu register-app` 一跑就 ERR_MODULE_NOT_FOUND；而这两个脚本随包发布
 * （files 里含 scripts/），单测又完全覆盖不到。这条用例就是那道闸。
 */
const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
const builtins = new Set(builtinModules);

/** 从源码里抠出裸 import/export-from 的模块名（够用即可，不追求完整解析） */
function importsOf(source: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:[^"'`\n]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const m of source.matchAll(re)) out.push(m[1]);
  // 动态 import("x")
  for (const m of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]);
  return out;
}

test("scripts/*.mjs 的每个 import 都能解析（内置/相对文件/已声明依赖）", () => {
  const dir = join(pkgRoot, "scripts");
  const files = readdirSync(dir).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length >= 3, "脚本目录不该空");
  const problems: string[] = [];
  for (const f of files) {
    const src = readFileSync(join(dir, f), "utf8");
    for (const spec of importsOf(src)) {
      if (spec.startsWith("node:") || builtins.has(spec.split("/")[0])) continue;
      if (spec.startsWith(".")) {
        const target = join(dir, spec);
        if (!existsSync(target)) problems.push(`${f}: 相对导入不存在 → ${spec}`);
        continue;
      }
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (!declared.has(name)) problems.push(`${f}: 依赖未在 package.json 声明 → ${spec}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("scripts/*.mjs 不得 import 已删除的 qrcode-terminal（回归）", () => {
  const dir = join(pkgRoot, "scripts");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".mjs"))) {
    // 只看 import 语句：注释里提到这个名字是用来解释历史的，不算
    for (const spec of importsOf(readFileSync(join(dir, f), "utf8"))) {
      assert.notEqual(spec, "qrcode-terminal", `${f} 还在 import qrcode-terminal`);
    }
  }
});

test("scripts/qr.mjs 打出的是半块字符画（每行等宽，无尾随空格）", async () => {
  const mod = await import(new URL("../scripts/qr.mjs", import.meta.url).href);
  const lines: string[] = mod.qrLines("https://open.feishu.cn/page/launcher?x=1");
  assert.ok(lines.length > 8, "二维码行数过少");
  for (const line of lines) {
    assert.equal(/\s$/.test(line), false, "行末不能有空格（终端会错位）");
    assert.match(line, /^[▀▄█ ]*$/, "只允许半块字符与空格（静区行会是空串）");
  }
  // 同一输入稳定
  assert.deepEqual(mod.qrLines("https://a.b/c"), mod.qrLines("https://a.b/c"));
});
