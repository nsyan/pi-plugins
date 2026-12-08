/**
 * SDK 装配（P0-B）：createAgentSessionServices + createAgentSessionFromServices 共享
 * ModelRuntime/Settings（pi-web 同款，池化首选）；显式补三个内建 factory（SDK 默认不加载 MCP/codemode，
 * docs/sdk.md 原话 "SDK sessions do not"）；bindExtensions({uiContext, mode:"rpc"}) 注入 P0-A 宿主
 * 并触发 session_start（agent-session.js:2816，MCP 在此刻连接）。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type {
  AgentSession,
  AgentSessionServices,
  ExtensionUIContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { loadHostSdk } from "./host-sdk.js";

export const DEFAULT_AGENT_DIR = join(homedir(), ".pi", "agent");

export interface CreateDaemonSessionOptions {
  cwd: string;
  /** 默认 ~/.pi/agent；测试传临时目录保持密闭 */
  agentDir?: string;
  /** 打开已有会话文件（绑定恢复）；缺省新建 */
  sessionPath?: string;
  /** 会话文件目录；缺省 SDK 默认（~/.pi/agent/sessions）。测试必须传临时目录保持密闭 */
  sessionDir?: string;
  uiContext: ExtensionUIContext;
  /** 中止 model runtime 的后台刷新（池 dispose / 测试清理时 abort） */
  modelRuntimeSignal?: AbortSignal;
  /**
   * P0-D 项目信任解析：返回 true 才加载该 cwd 的受保护项目资源。
   * 缺省读 ~/.pi/agent/trust.json（cwd → true 命中放行）；owner 确认卡的「记住」也写这个文件。
   */
  resolveProjectTrust?: (cwd: string) => Promise<boolean>;
  /**
   * 扩展抛错/回调异常的出口。不接的话 SDK 会直接丢掉（runner.emitError 只遍历 listener），
   * daemon 里 db/ssh/MCP 的报错既不入日志也不进 `pi-feishu logs`，排障只能靠猜。
   */
  onExtensionError?: (msg: string) => void;
}

export interface DaemonSession {
  session: AgentSession;
  services: AgentSessionServices;
  sessionManager: SessionManager;
}

export async function createDaemonSession(opts: CreateDaemonSessionOptions): Promise<DaemonSession> {
  const agentDir = opts.agentDir ?? DEFAULT_AGENT_DIR;
  const trust = opts.resolveProjectTrust ?? defaultTrustLookup(agentDir);
  // 宿主 SDK 是 host-provided 包（只能声明在 peerDependencies，pi 安装时 --omit=peer 不会装），
  // 所以这里不能静态 import —— 见 src/pi/host-sdk.ts 的说明。
  const sdk = await loadHostSdk();
  const services = await sdk.createAgentSessionServices({
    cwd: opts.cwd,
    agentDir,
    ...(opts.modelRuntimeSignal ? { modelRuntimeSignal: opts.modelRuntimeSignal } : {}),
    resourceLoaderOptions: {
      extensionFactories: [sdk.createMcpExtension(), sdk.createCodemodeExtension(), sdk.createToolSearchExtension()],
    },
    resourceLoaderReloadOptions: {
      resolveProjectTrust: async () => trust(opts.cwd),
    },
  });
  const sessionManager = opts.sessionPath
    ? sdk.SessionManager.open(opts.sessionPath, opts.sessionDir)
    : sdk.SessionManager.create(opts.cwd, opts.sessionDir);
  const result = await sdk.createAgentSessionFromServices({ services, sessionManager });
  await result.session.bindExtensions({
    uiContext: opts.uiContext,
    mode: "rpc",
    ...(opts.onExtensionError
      ? {
          onError: (e: { extensionPath: string; event: string; error: string }) =>
            opts.onExtensionError?.(`[ext] ${e.extensionPath} ${e.event}: ${e.error}`),
        }
      : {}),
  });
  return { session: result.session, services, sessionManager };
}

/** ~/.pi/agent/trust.json 形如 { [cwd]: true }；命中且为 true 才放行 */
export function defaultTrustLookup(agentDir: string): (cwd: string) => Promise<boolean> {
  return async (cwd) => {
    try {
      const raw = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"));
      return raw?.[cwd] === true;
    } catch {
      return false;
    }
  };
}
