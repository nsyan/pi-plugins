#!/usr/bin/env node
/**
 * 薄启动器。真正的实现在 src/setup/register-cli.ts —— 只有一份：
 * 以前这里手写了一遍注册流程（权限清单与 TS 版漂移），还 import 了已删除的
 * qrcode-terminal，导致 `pi-feishu register-app` 一跑就 ERR_MODULE_NOT_FOUND。
 *
 * 裸 node 不能 import .ts，所以借 tsx（在 dependencies 里）把 TS 入口跑起来。
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const require = createRequire(import.meta.url);

try {
  require.resolve("tsx");
} catch {
  console.error("缺 TS 运行时 tsx：在包目录执行 npm i（或 npm i -g tsx）后重试");
  process.exit(1);
}

const entry = join(pkgRoot, "src", "setup", "register-cli.ts");
const child = spawn(process.execPath, ["--import", "tsx", entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  cwd: pkgRoot,
  env: process.env,
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
