/** `pi-feishu service <install|status|uninstall>` 的实现（bin 用 tsx 起它）。 */
import { defaultConfigDir } from "../core/credentials.js";
import { installService, serviceStatus, uninstallService } from "./service.js";

const dir = process.env.FEISHU_CONFIG_DIR ?? defaultConfigDir();
const sub = (process.argv[2] ?? "status").toLowerCase();
const dryRun = process.argv.includes("--dry-run");

if (sub === "install") {
  const r = installService({ configDir: dir, dryRun });
  console.log(dryRun ? `[dry-run] ${r.kind} 单元内容：\n\n${r.message}` : `✅ ${r.message}`);
} else if (sub === "uninstall") {
  const r = uninstallService({ configDir: dir, dryRun });
  console.log(r.ok ? `✅ ${r.message}` : `! ${r.message}`);
  process.exit(r.ok ? 0 : 1);
} else if (sub === "status") {
  const st = serviceStatus({ configDir: dir });
  console.log(`类型：${st.kind}`);
  console.log(`单元：${st.unitPath}`);
  console.log(`状态：${st.installed ? (st.active ? "已注册并运行" : "已注册未运行") : "未注册"} — ${st.detail}`);
  if (!st.installed) console.log("\n注册：pi-feishu service install");
} else {
  console.log("用法：pi-feishu service <install|status|uninstall> [--dry-run]");
  process.exit(1);
}
