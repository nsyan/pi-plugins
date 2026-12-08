/**
 * 打开浏览器 / 打开系统文件（跨平台，纯 node，无依赖）。
 * 失败不抛错：拿不到 GUI 的环境（服务器、CI、SSH 无 X）应该优雅退化成
 * 「把链接打印出来让用户自己点」，而不是让整个向导崩掉。
 */
import { spawn } from "node:child_process";

export interface OpenOptions {
  /** 不真的执行（测试/预览用） */
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** 按平台拼打开命令（导出便于单测，不真的执行） */
export function openCommand(url: string, platform: NodeJS.Platform = process.platform): { cmd: string; args: string[] } {
  switch (platform) {
    case "darwin":
      return { cmd: "open", args: [url] };
    case "win32":
      // start 是 cmd 内建命令，必须经 cmd /c
      return { cmd: "cmd", args: ["/c", "start", "", url] };
    default:
      return { cmd: "xdg-open", args: [url] };
  }
}

/** 是否「大概能开图形界面」：无 DISPLAY 的 Linux 直接判定不能 */
export function canOpenBrowser(opts: OpenOptions = {}): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform === "darwin" || platform === "win32") return true;
  const env = opts.env ?? process.env;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * 打开链接。返回 true 表示已成功交给系统，false 表示做不到（调用方应退化成打印链接）。
 * detached + unref：不阻塞向导，也不把子进程生命周期绑到 pi 上。
 */
export function openInBrowser(url: string, opts: OpenOptions = {}): boolean {
  if (opts.dryRun) return true;
  if (!canOpenBrowser(opts)) return false;
  try {
    const { cmd, args } = openCommand(url, opts.platform ?? process.platform);
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** 打开本地文件（导出的 HTML 等） */
export function openPath(path: string, opts: OpenOptions = {}): boolean {
  return openInBrowser(path, opts);
}
