import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

/**
 * 打包/依赖不变量。
 *
 * 真实事故（0.1.1 复核时抓到）：pi 安装插件用的是
 * `npm install --omit=dev --omit=peer`（pi-coding-agent 的 package-manager.js:1627/1637/1655），
 * **peerDependencies 永远不会被安装**。feishu 的 daemon 是独立进程，`src/pi/sdk.ts` 里有
 * 真正的值导入 `@earendil-works/pi-coding-agent`，于是真实 `pi install` 之后：
 *
 *   Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@earendil-works/pi-coding-agent'
 *     imported from …/node_modules/@nsyan/feishu/src/pi/sdk.ts
 *
 * 扩展本体（index.ts 只用 `import type`，运行时被擦除）照常加载，所以表现为
 * 「插件能勾上、/feishu 能打开、daemon 起不来」。单测在仓库里跑（能解析到 workspace 的
 * 依赖）完全发现不了 —— 这条用例把不变量钉在 package.json 上。
 */
const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
const deps = new Set(Object.keys(pkg.dependencies ?? {}));
const devDeps = new Set(Object.keys(pkg.devDependencies ?? {}));
const builtins = new Set(builtinModules);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** 抽取**运行期**裸导入（`import type …` / `export type …` 会被擦除，不算） */
function runtimeImports(source: string): { specifier: string; line: string }[] {
  const out: { specifier: string; line: string }[] = [];
  // 去掉注释，避免把注释里的 import 示例算进来
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  // 跨行的 import/export 声明：import { a,\n b } from "x"
  const re = /(?:^|\n)[ \t]*(import|export)\s+(?!type\b)([\s\S]*?)\bfrom\s*["']([^"']+)["']/g;
  for (const m of code.matchAll(re)) out.push({ specifier: m[3], line: `${m[1]} … from "${m[3]}"` });
  // 副效应导入：import "x"
  for (const m of code.matchAll(/(?:^|\n)[ \t]*import\s*["']([^"']+)["']/g)) out.push({ specifier: m[1], line: `import "${m[1]}"` });
  // 动态导入：import("x")
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push({ specifier: m[1], line: `import("${m[1]}")` });
  return out;
}

function isBare(spec: string): boolean {
  return !spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("node:") && !builtins.has(spec.split("/")[0]);
}

function pkgName(spec: string): string {
  return spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
}

/** pi docs/packages.md:112-116：这些包由宿主提供，只能写进 peerDependencies 且范围 "*" */
const HOST_PROVIDED = new Set([
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@mariozechner/pi-agent-core",
  "@mariozechner/pi-ai",
  "@mariozechner/pi-coding-agent",
  "@mariozechner/pi-tui",
  "@sinclair/typebox",
  "typebox",
]);

test("宿主提供的包只能在 peerDependencies 且写 \"*\"（pi 安装用 --omit=peer，还禁止 dependencies 里的物理副本）", () => {
  for (const name of HOST_PROVIDED) {
    const inDeps = Object.hasOwn(pkg.dependencies ?? {}, name);
    assert.equal(inDeps, false, `${name} 不能出现在 dependencies（pi 会报 duplicate runtime modules 警告）`);
  }
  assert.equal(Object.hasOwn(pkg.dependencies ?? {}, "@earendil-works/pi-coding-agent"), false);
  assert.equal(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"], "*", "peer 范围必须是 \"*\"");
});

test("源码里不得静态值导入宿主包（真实安装后解析不到，动态 import 才走 host-sdk 定位）", () => {
  const files = [...sourceFiles(join(pkgRoot, "src")), join(pkgRoot, "index.ts")];
  const problems: string[] = [];
  for (const file of files) {
    for (const imp of runtimeImports(readFileSync(file, "utf8"))) {
      if (!HOST_PROVIDED.has(pkgName(imp.specifier))) continue;
      // 动态 import() 是允许的（host-sdk.ts 就是靠它兜底）
      if (imp.line.startsWith("import(")) continue;
      problems.push(`${file.replace(`${pkgRoot}/`, "")}: 静态导入宿主包 ${imp.specifier}（应改成 import type 或走 host-sdk）`);
    }
  }
  assert.deepEqual(problems, []);
});

test("非宿主依赖必须声明在 dependencies（daemon 是独立进程，得自带）", () => {
  const files = [...sourceFiles(join(pkgRoot, "src")), join(pkgRoot, "index.ts")];
  const problems: string[] = [];
  for (const file of files) {
    for (const imp of runtimeImports(readFileSync(file, "utf8"))) {
      if (!isBare(imp.specifier)) continue;
      const name = pkgName(imp.specifier);
      if (HOST_PROVIDED.has(name)) continue; // 上一条用例负责
      if (deps.has(name)) continue;
      const where = file.replace(`${pkgRoot}/`, "");
      problems.push(`${where}: 运行期导入了 ${name}，但它在 ${devDeps.has(name) ? "devDependencies" : "peerDependencies/未声明"} 里`);
    }
  }
  assert.deepEqual(problems, []);
});

test("files 覆盖所有运行期入口（index.ts / src / bin / scripts / README / LICENSE）", () => {
  const files: string[] = pkg.files ?? [];
  for (const need of ["index.ts", "src/", "bin/", "scripts/", "README.md", "LICENSE"]) {
    assert.ok(files.includes(need), `package.json files 缺 ${need}`);
  }
  // npm publish 会告警并「cleaned」掉 ./ 前缀，所以允许两种写法
  assert.match(pkg.bin?.["pi-feishu"] ?? "", /^\.?\/?bin\/pi-feishu\.mjs$/, "bin 指向要存在且可执行");
});

test("prepublishOnly 必须跑 tsc + 单测（这轮复核的缺陷全靠它挡）", () => {
  assert.match(pkg.scripts?.prepublishOnly ?? "", /typecheck/);
  assert.match(pkg.scripts?.prepublishOnly ?? "", /test/);
});
