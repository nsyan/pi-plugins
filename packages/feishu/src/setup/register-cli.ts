/**
 * `pi-feishu register-app` 的实现（scripts/register-app.mjs 只是薄启动器）。
 *
 * 为什么搬进 TS：这份流程以前在 scripts/register-app.mjs 里与 src/setup/register-app.ts
 * 各写一遍，权限清单两边漂移（脚本版少了 application:bot.menu:write），而且脚本版还
 * import 了已从依赖里删掉的 qrcode-terminal —— 一跑就 ERR_MODULE_NOT_FOUND。
 * 现在只有一份：
 *   - 权限/事件/回调清单 = src/setup/register-app.ts 的常量
 *   - 二维码/链接渲染 = src/core/qr.ts + src/ui/render.ts
 *   - 凭据落盘 = core/credentials.ts（0600，由 registerAppWithQr 完成）
 */
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfigDir, maskId } from "../core/credentials.js";
import { loadConfig, saveConfig } from "../core/config.js";
import { qrLines } from "../core/qr.js";
import { linkLine } from "../ui/render.js";
import { registerAppWithQr } from "./register-app.js";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const appName = flag("--name") ?? "Pi";
const force = argv.includes("--force");
const dir = process.env.FEISHU_CONFIG_DIR ?? defaultConfigDir();
const credsPath = join(dir, "credentials.json");
const configPath = join(dir, "config.json");

if (existsSync(credsPath)) {
  if (!force) {
    console.error(`已存在 ${credsPath}，避免覆盖；确认要重建请加 --force`);
    process.exit(1);
  }
  // 备份而不是直接删：手滑重建不该把线上应用的凭据弄丢
  const bak = `${credsPath}.${Date.now()}.bak`;
  copyFileSync(credsPath, bak);
  console.log(`已备份旧凭据 → ${bak}`);
}

console.log(`正在发起应用创建流程（名称：${appName}）…`);

try {
  const creds = await registerAppWithQr({
    appName,
    configDir: dir,
    onEvent(e) {
      if (e.type === "qr") {
        console.log("\n──────────────────────────────────────────────");
        console.log("方式一：用飞书 App 扫下面终端二维码（推荐）；");
        console.log("方式二：用浏览器打开链接后确认：");
        console.log(linkLine("链接", e.url));
        console.log(`（expireIn=${e.expireInSec}；过期请重跑本脚本）`);
        for (const line of qrLines(e.url, { quietZone: 2 })) console.log(`  ${line}`);
        if (!e.browserOpened) console.log("（没能自动打开浏览器：把上面的链接复制到浏览器）");
        try {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "register-url.txt"), `${e.url}\n`, { mode: 0o600 });
        } catch {}
        return;
      }
      if (e.type === "status" && e.status === "slow_down") console.log("…请稍候（扫码轮询降速）");
      if (e.type === "error") console.error(`注册失败：${e.message}`);
      if (e.type === "created") console.log(`✅ 应用已创建：${maskId(e.appId)}`);
    },
  });

  const cfg = loadConfig(configPath);
  if (!cfg.ownerOpenId && creds.ownerOpenIdCandidate) {
    saveConfig({ ...cfg, ownerOpenId: creds.ownerOpenIdCandidate }, configPath);
    console.log(`owner 已写入 config.json：${maskId(creds.ownerOpenIdCandidate)}`);
  }
  console.log(`\n凭据已保存：${credsPath}（0600）`);
  console.log("下一步：pi-feishu setup（补默认项目目录）或直接 pi-feishu start --detach");
} catch (e) {
  console.error(`注册流程未完成：${(e as Error)?.message ?? e}`);
  process.exitCode = 1;
}
