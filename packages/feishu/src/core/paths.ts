/**
 * 路径工具（纯函数）：/new 的路径参数解析。
 * 支持 ~ 与相对路径（相对配置的 defaultCwd），与设计 P0 #2 一致。
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export function expandPath(input: string, baseCwd = ""): string {
  let p = input.trim();
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = joinHome(p.slice(2));
  if (!isAbsolute(p)) p = resolve(baseCwd || process.cwd(), p);
  return p;
}

function joinHome(rest: string): string {
  return `${homedir()}/${rest}`;
}

/** 显示用：把绝对路径缩成 ~ 相对形式 */
export function shortenPath(p: string): string {
  const home = homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}
