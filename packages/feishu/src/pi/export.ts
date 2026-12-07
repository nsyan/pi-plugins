/**
 * HTML 导出（P1 #12）：只走 pi --export 子进程。
 * 同版解析：daemon 已依赖钉版包，bin 指向 dist/bundle/cli.js——ESM import.meta.resolve
 * 定位包入口再取 ../bundle/cli.js，天然与 SDK 同版（§4.9 定案）。
 * 注意：require.resolve 会因包 exports 只有 import 条件而报 ERR_PACKAGE_PATH_NOT_EXPORTED（已实测）。
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 定位钉版包内的 dist/bundle/cli.js */
export function resolvePiCli(): string {
  // entry = <pkg>/dist/index.js → <pkg>/dist/bundle/cli.js
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const cli = new URL("./bundle/cli.js", entry);
  const p = fileURLToPath(cli);
  accessSync(p, constants.F_OK);
  return p;
}

/** 钉版包的 package.json 路径（doctor 比对版本用） */
export function resolvePiPackageJson(): string {
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent"); // dist/index.js
  return fileURLToPath(new URL("../package.json", entry));
}

export interface ExportOptions {
  cliPath?: string;
  timeoutMs?: number;
}

/** 导出会话 HTML，返回输出文件路径 */
export async function exportSessionToHtml(jsonlPath: string, outPath?: string, opts: ExportOptions = {}): Promise<string> {
  const cli = opts.cliPath ?? resolvePiCli();
  const out = outPath ?? join(dirname(jsonlPath), basename(jsonlPath).replace(/\.jsonl$/i, "") + ".html");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "--export", jsonlPath, out], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("pi --export 超时"));
    }, opts.timeoutMs ?? 60_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`pi --export 退出码 ${code}：${err.slice(0, 400)}`));
    });
  });
  return out;
}
