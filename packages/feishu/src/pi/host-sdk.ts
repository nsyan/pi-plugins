/**
 * 宿主 pi 包的定位与加载（daemon 是独立进程，必须能找到「宿主那一份」SDK）。
 *
 * 背景（pi docs/packages.md:112-116 的硬规则）：
 * `@earendil-works/pi-coding-agent` 属于 **host-provided** 包，扩展包里**只能**放在
 * `peerDependencies` 且范围写 `"*"`，**不许**放 `dependencies`——
 *   ① 放进 dependencies 会被 pi 报扩展警告（"Installed copies can bypass the extension
 *      loader and create duplicate runtime modules"）；
 *   ② pi 安装插件时用的是 `npm install --omit=dev --omit=peer`，peer 永远不会被装。
 * 两个约束合起来意味着：**node_modules 里永远不会有这一份**，扩展本体只用 `import type`
 * 所以没事，但 daemon 是独立 node 进程，值导入会 `ERR_MODULE_NOT_FOUND`。
 *
 * 解法：不靠 node_modules，按「宿主实际装在哪」去定位：
 *   ① `PI_PACKAGE_DIR`（pi 自己认的覆盖开关，向导/CLI 起 daemon 时会传）
 *   ② 能直接解析（仓库开发、插件与 pi 同树）就用解析结果
 *   ③ 全局 npm root（npm i -g @earendil-works/pi-coding-agent）
 *   ④ PATH 上的 `pi` → 真实路径 → 向上找 package.json（npx 缓存/软链都覆盖）
 * 找不到时抛出可执行的修复提示，而不是一个光秃秃的 ERR_MODULE_NOT_FOUND。
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const HOST_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/** 宿主包目录（含 dist/ 与 package.json）；找不到返回 undefined */
export function resolveHostPackageDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  // ① 显式覆盖
  const fromEnv = env.PI_PACKAGE_DIR;
  if (fromEnv && isHostPackageDir(fromEnv)) return fromEnv;

  // ② 直接解析（仓库/同树安装）
  const resolved = tryResolveEntry(env);
  if (resolved) {
    const dir = packageDirOf(resolved);
    if (dir) return dir;
  }

  return discoverHostPackageDir(env);
}

/**
 * 不依赖模块解析的定位（全局 npm root → PATH 上的 `pi`）。
 * 单独导出是为了可测：仓库/同树环境下 `import.meta.resolve` 总会先命中，
 * 走不到这两步，但真实安装（插件在 ~/.pi/agent/npm 下）只能靠它们。
 */
export function discoverHostPackageDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of globalCandidates(env)) if (isHostPackageDir(dir)) return dir;
  return fromPiBinary(env);
}

/** 宿主包的 dist/index.js（ESM 入口绝对路径）；找不到返回 undefined */
export function resolveHostEntry(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = resolveHostPackageDir(env);
  if (dir) {
    const entry = join(dir, "dist", "index.js");
    if (existsSync(entry)) return entry;
  }
  return tryResolveEntry(env);
}

export type HostSdk = typeof import("@earendil-works/pi-coding-agent");
/** 宿主的 pi-ai 包（session-title 的 normalizeContext/getSupportedThinkingLevels 用） */
type PiAiModule = typeof import("@earendil-works/pi-ai");
const PI_AI_PACKAGE_NAME = "@earendil-works/pi-ai";

/**
 * 加载宿主 SDK。优先裸标识符（pi 的扩展 module mapping / 同树安装都能命中），
 * 失败再按上面定位到的绝对路径 import。
 */
export async function loadHostSdk(env: NodeJS.ProcessEnv = process.env): Promise<HostSdk> {
  // 显式覆盖优先级最高：向导/CLI 起 daemon 时会传宿主目录，别再猜
  if (env.PI_PACKAGE_DIR) {
    const explicit = join(env.PI_PACKAGE_DIR, "dist", "index.js");
    if (existsSync(explicit)) return (await import(pathToFileURL(explicit).href)) as HostSdk;
  }
  try {
    return (await import(HOST_PACKAGE_NAME)) as HostSdk;
  } catch {
    // 落到绝对路径
  }
  const entry = resolveHostEntry(env);
  if (entry) return (await import(pathToFileURL(entry).href)) as HostSdk;

  throw new Error(
    `找不到宿主 pi 包 ${HOST_PACKAGE_NAME}。\n` +
      `修复：\n` +
      `  · 设置 PI_PACKAGE_DIR 指向 pi 安装目录（例如 \`npm root -g\`/@earendil-works/pi-coding-agent）\n` +
      `  · 或先 \`npm i -g @earendil-works/pi-coding-agent\`\n` +
      `  · 或从 pi 里执行 \`/feishu start\`（向导会把 PI_PACKAGE_DIR 传给 daemon）`,
  );
}

/** 宿主版本（doctor 用）；拿不到返回 undefined */
export function hostVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = resolveHostPackageDir(env);
  if (!dir) return undefined;
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

/**
 * 加载宿主的 pi-ai 包（host-provided，只声明在 devDependencies，绝不自带一份）。
 * 定位顺序与 loadHostSdk 一致：
 *   ① 裸标识符（仓库 devDependencies / npm 扁平化安装树里与宿主同层，都能命中）
 *   ② 宿主包目录的**同层** pi-ai（npm 扁平树与 pnpm virtual store 里，pi-ai 都是
 *      pi-coding-agent 的邻居）；宿主路径按 realpath 解析，覆盖软链
 * 找不到时抛出可执行的修复提示。
 */
export async function loadPiAi(env: NodeJS.ProcessEnv = process.env): Promise<PiAiModule> {
  try {
    return (await import(PI_AI_PACKAGE_NAME)) as PiAiModule;
  } catch {
    // 落到宿主同层定位
  }
  const hostDir = resolveHostPackageDir(env);
  if (hostDir) {
    const bases = new Set<string>([hostDir]);
    try {
      bases.add(realpathSync(hostDir));
    } catch {}
    for (const base of bases) {
      // <…>/node_modules/@earendil-works/pi-ai 与 <host>/node_modules/@earendil-works/pi-ai 两种布局
      const candidates = [join(dirname(base), "pi-ai"), join(base, "node_modules", "pi-ai")];
      for (const dir of candidates) {
        const entry = join(dir, "dist", "index.js");
        if (existsSync(entry)) return (await import(pathToFileURL(entry).href)) as PiAiModule;
      }
    }
  }
  throw new Error(
    `找不到宿主 AI 包 ${PI_AI_PACKAGE_NAME}（自动命名功能需要它）。\n` +
      `修复：\n` +
      `  · 设置 PI_PACKAGE_DIR 指向 pi 安装目录（例如 \`npm root -g\`/@earendil-works/pi-coding-agent）\n` +
      `  · 或从 pi 里执行 \`/feishu start\`（向导会把 PI_PACKAGE_DIR 传给 daemon）`,
  );
}

// ---------------- 内部 ----------------

function isHostPackageDir(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return pkg?.name === HOST_PACKAGE_NAME;
  } catch {
    return false;
  }
}

/** 入口文件 → 包根（dist/index.js → 上两级） */
function packageDirOf(entry: string): string | undefined {
  const dir = dirname(dirname(entry));
  return isHostPackageDir(dir) ? dir : undefined;
}

function tryResolveEntry(env: NodeJS.ProcessEnv): string | undefined {
  void env;
  try {
    // import.meta.resolve 在打包产物里可用；Node ≥ 20 同步返回字符串
    const meta = (import.meta as { resolve?: (s: string) => string }).resolve;
    if (typeof meta === "function") {
      const url = meta(HOST_PACKAGE_NAME);
      if (url?.startsWith("file:")) return realpathSync(new URL(url));
    }
  } catch {
    // 解析不到就继续走别的分支
  }
  return undefined;
}

function globalCandidates(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  // nvm/系统 node 布局：<prefix>/lib/node_modules
  const execDir = dirname(process.execPath); // …/bin
  out.push(join(dirname(execDir), "lib", "node_modules", ...HOST_PACKAGE_NAME.split("/")));
  out.push(join(execDir, "node_modules", ...HOST_PACKAGE_NAME.split("/")));
  // npm root -g（兜底，慢一点）
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 5000, env }).trim();
    if (root) out.push(join(root, ...HOST_PACKAGE_NAME.split("/")));
  } catch {}
  return out;
}

/** PATH 上的 pi → 真实文件 → 向上找 package.json（覆盖 npx 缓存与软链） */
function fromPiBinary(env: NodeJS.ProcessEnv): string | undefined {
  const bins = findOnPath("pi", env);
  for (const bin of bins) {
    let real = bin;
    try {
      real = realpathSync(bin);
    } catch {}
    const dir = findPackageRoot(dirname(real));
    if (dir) return dir;
  }
  return undefined;
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string[] {
  const path = env.PATH ?? env.Path ?? "";
  const exts = process.platform === "win32" ? [".cmd", ".exe", ""] : [""];
  const out: string[] = [];
  for (const dir of path.split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = resolve(dir, name + ext);
      if (existsSync(candidate)) out.push(candidate);
    }
  }
  return out;
}

function findPackageRoot(start: string): string | undefined {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (isHostPackageDir(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * 定位宿主的 `dist/bundle/cli.js`（起子进程用，如 `pi --export`）。
 * 与 hostVersion 同源：都从 resolveHostPackageDir 出发，保证与 SDK 同版。
 */
export function resolvePiCli(env: NodeJS.ProcessEnv = process.env): string {
  const dir = resolveHostPackageDir(env);
  if (!dir) throw new Error("找不到宿主 pi 包（设置 PI_PACKAGE_DIR 或 npm i -g @earendil-works/pi-coding-agent）");
  const p = join(dir, "dist", "bundle", "cli.js");
  accessSync(p, constants.F_OK);
  return p;
}
