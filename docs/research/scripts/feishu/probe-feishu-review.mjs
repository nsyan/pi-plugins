import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager, createCodemodeExtension, createToolSearchExtension, createMcpExtension } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";

const cwd = "/Users/sny/01_work/02_code/39_pi/pi-plugins";

// 1) SDK 默认（只传 agentDir）：扩展/MCP 加载情况
const loaderA = new DefaultResourceLoader({ cwd, agentDir: getAgentDir() });
await loaderA.reload();
const extA = loaderA.getExtensions();
console.log("[A] 默认 loader 扩展数:", extA.extensions.length, "路径:", extA.extensions.map(e=>e.path?.split("/").slice(-2).join("/")));

// 2) 显式加三个 factory
const loaderB = new DefaultResourceLoader({ cwd, agentDir: getAgentDir(), extensionFactories: [createCodemodeExtension({mode:"on"}), createToolSearchExtension(), createMcpExtension()] });
await loaderB.reload();
const extB = loaderB.getExtensions();
console.log("[B] 加 factory 后扩展数:", extB.extensions.length);

const settings = SettingsManager.create(cwd, getAgentDir());
const { session, extensionsResult } = await createAgentSession({ cwd, agentDir: getAgentDir(), resourceLoader: loaderA, sessionManager: SessionManager.create(cwd) });

// 3) hasUI 状态
const runner = extensionsResult.runtime?.runner ?? session.extensionRunner ?? null;
console.log("[C] runtime keys:", Object.keys(extensionsResult.runtime ?? {}));
console.log("[C] session.bindExtensions 存在:", typeof session.bindExtensions);

// 4) 未 bind 前扩展 ctx 的 ui
let uiProbe = {};
session.subscribe?.(()=>{});
console.log("[D] 未 bindExtensions 直接问 ui：");
const ctx = session.extensionContext ?? null;
console.log("    extensionContext:", ctx ? Object.keys(ctx) : null);

await session.bindExtensions({});
console.log("[E] bindExtensions({}) 后 hasUI:", session.extensionRunner?.hasUI?.());
const c2 = session.extensionRunner?.getUIContext?.();
console.log("[E] confirm 返回:", await c2?.confirm?.("t","m"));
console.log("[E] select 返回:", await c2?.select?.("t",["a","b"]));
console.log("[E] mode:", session.extensionRunner?.getMode?.() ?? session._extensionMode);
await session.dispose?.();
process.exit(0);
