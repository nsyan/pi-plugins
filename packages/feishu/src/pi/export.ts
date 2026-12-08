/**
 * HTML 导出（P1 #12）：只走 pi --export 子进程。
 * 同版解析：daemon 已依赖钉版包，bin 指向 dist/bundle/cli.js——ESM import.meta.resolve
 * 定位包入口再取 ../bundle/cli.js，天然与 SDK 同版（§4.9 定案）。
 * 注意：require.resolve 会因包 exports 只有 import 条件而报 ERR_PACKAGE_PATH_NOT_EXPORTED（已实测）。
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveHostPackageDir } from "./host-sdk.js";

/**
 * 定位宿主的 dist/bundle/cli.js。
 * 不能用 `import.meta.resolve` 一家包打：宿主包是 host-provided（peer + `--omit=peer`），
 * 真实安装后从插件目录根本解析不到 —— 见 host-sdk.ts。
 */
export function resolvePiCli(): string {
  const dir = resolveHostPackageDir();
  if (!dir) throw new Error("找不到宿主 pi 包（设置 PI_PACKAGE_DIR 或 npm i -g @earendil-works/pi-coding-agent）");
  const p = join(dir, "dist", "bundle", "cli.js");
  accessSync(p, constants.F_OK);
  return p;
}

/** 宿主包的 package.json 路径（doctor 比对版本用） */
export function resolvePiPackageJson(): string {
  const dir = resolveHostPackageDir();
  if (!dir) throw new Error("找不到宿主 pi 包（设置 PI_PACKAGE_DIR 或 npm i -g @earendil-works/pi-coding-agent）");
  return join(dir, "package.json");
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
