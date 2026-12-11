// runtime.ts —— 工具背后的执行。选主机、确认、审计，然后交给连接池。
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit, defaultAuditPath } from "./core/audit.js";
import { backupLocation, checkReleaseId, discardPartialCommand, healthLoopCommand, planRelease, rejectArchiveMembers, releaseIdNow, staleBackups } from "./core/deploy.js";
import { waitCommand, type WaitFor } from "./core/wait.js";
import { idleTimeoutMs } from "./core/timeout.js";
import { loadHosts } from "./core/config.js";
import { formatBytes, formatProgress } from "./core/format.js";
import { shellQuote, withinRoot } from "./core/guard.js";
import { getSecret, platformKeychain } from "./core/secrets.js";
import { appendKnownHost, checkHostKey, hostKeyFingerprint } from "./core/known-hosts.js";
import { classify, decide, isProdHost, type Policy } from "./core/policy.js";
import {
  AuthFailedError,
  BoundsError,
  ConfirmRejectedError,
  HostKeyChangedError,
  HostKeyUnknownError,
  PolicyDeniedError,
  UnsupportedError,
  type HostFile,
  type HostProfile,
} from "./core/types.js";
import { Ssh2Pool, type ConnectHooks } from "./transports/ssh2.js";
import { chooseTransport } from "./scan/auto.js";
import { copyOpenSsh, execOpenSsh, getOpenSsh, listOpenSsh, putOpenSsh, readOpenSsh, scanHostKeyFingerprint, scpPutVerified } from "./transports/openssh.js";
import { ftpExecRejected, ftpExists, ftpGet, ftpList, ftpPut } from "./transports/ftp.js";
import type { RemoteConfirmInfo } from "./ui/confirm.js";

const OUTPUT_LIMIT = 50_000;

export interface ConfirmUi {
  confirm(title: string, message: string): Promise<boolean>;
  /**
   * 结构化确认（可选）。宿主提供时走 Markdown 弹窗：理由、分级、命令分块高亮。
   * 不提供时 ask() 退回 confirm(title, message) 的纯文本路径。
   */
  confirmAction?(info: RemoteConfirmInfo): Promise<boolean>;
  secret?(title: string, prompt: string): Promise<string | undefined>;
  /**
   * 可中断的掩码输入。宿主把 tool 的 signal 传进来，用户点「停止」时立刻收尾，
   * 而不是等一个永远不回来的终端按键。不提供时退回 secret()。
   */
  secretWithSignal?(title: string, prompt: string, signal?: AbortSignal): Promise<string | undefined>;
}

export interface RuntimeOptions {
  pool?: Ssh2Pool;
  hosts?: () => HostFile;
  auditPath?: string;
  knownHostsPath?: string;
}

export function selectHost(file: HostFile, name?: string, allowActive = false): HostProfile {
  const names = Object.keys(file.hosts);
  if (name) {
    const found = file.hosts[name];
    if (!found) throw new PolicyDeniedError(`没有名为 ${name} 的主机。已有：${names.join("、") || "无"}`);
    return found;
  }
  if (names.length === 1) return file.hosts[names[0]];
  if (allowActive && file.activeHost && file.hosts[file.activeHost]) return file.hosts[file.activeHost];
  if (names.length === 0) throw new PolicyDeniedError("还没有主机。先用 /ssh add 添加。");
  throw new PolicyDeniedError(`已配置 ${names.length} 台主机，调用必须传 host：${names.join("、")}`);
}

function policyOf(file: HostFile): Policy {
  return {
    readonly: file.policy?.readonly === true,
    confirm: file.policy?.confirm ?? "destructive",
  };
}

function withPassword(profile: HostProfile): HostProfile {
  const ref = profile.auth.secretRef;
  let next = profile;
  if (profile.auth.kind === "password" && ref?.startsWith("file:")) {
    const [file, name] = ref.slice("file:".length).split("#");
    next = { ...next, auth: { ...next.auth, password: getSecret(file, name) } };
  }
  return next;
}

function keyType(blob: Buffer): string {
  if (blob.length < 4) return "unknown";
  const length = blob.readUInt32BE(0);
  return blob.subarray(4, 4 + length).toString("utf8");
}

function tail(text: string, spillPath?: string): { text: string; truncated: boolean; spillPath?: string } {
  const lines = text.split("\n");
  if (!spillPath && text.length <= OUTPUT_LIMIT && lines.length <= 2000) return { text, truncated: false };
  const path = spillPath ?? join(tmpdir(), `pi-ssh-${Date.now()}.log`);
  if (!spillPath) {
    mkdirSync(tmpdir(), { recursive: true });
    writeFileSync(path, text);
  }
  const clipped = lines.slice(-2000).join("\n").slice(-OUTPUT_LIMIT);
  return {
    text: `${clipped}\n\n[输出已截断，全文在 ${path}]`,
    truncated: true,
    spillPath: path,
  };
}

function boundedTimeoutMs(requested: number | undefined, fallback: number | undefined): number {
  // 语义是「空闲超时」而非总时长，收口逻辑统一在 core/timeout.ts。
  return idleTimeoutMs(requested, fallback);
}

export function createRuntime(options: RuntimeOptions = {}) {
  const pool = options.pool ?? new Ssh2Pool();
  const hosts = options.hosts ?? loadHosts;
  const auditPath = options.auditPath ?? defaultAuditPath();
  const tunnels: Array<{ close: () => Promise<void> }> = [];
  const grants = new Map<string, number>();

  async function resolveProfile(profile: HostProfile): Promise<HostProfile> {
    const ready = withPassword(profile);
    const auth = ready.auth;
    if (auth.passphraseRef?.startsWith("keychain:")) {
      const passphrase = await platformKeychain().get("pi-ssh", auth.passphraseRef.slice("keychain:".length));
      ready.auth = { ...ready.auth, passphrase };
    } else if (auth.passphraseRef?.startsWith("file:")) {
      const [file, name] = auth.passphraseRef.slice("file:".length).split("#");
      ready.auth = { ...ready.auth, passphrase: getSecret(file, name) };
    }
    if (!auth.secretRef?.startsWith("keychain:")) return ready;
    const account = auth.secretRef.slice("keychain:".length);
    const secret = await platformKeychain().get("pi-ssh", account);
    return { ...ready, auth: { ...ready.auth, password: secret } };
  }

  async function connect(profile: HostProfile, acceptNewHostKey = false): Promise<{ fingerprint: string; keyType: string; auth: string }> {
    const ready = await resolveProfile(profile);
    const knownFile = options.knownHostsPath ?? join(process.env.HOME ?? "", ".ssh", "known_hosts");
    let keyError: Error | undefined;
    const identity = { fingerprint: "", keyType: "", auth: ready.auth.kind };
    const hooks: ConnectHooks = {
      verifyHostKey: (key) => {
        const type = keyType(key);
        const encoded = key.toString("base64");
        identity.fingerprint = hostKeyFingerprint(key);
        identity.keyType = type;
        if (ready.strictHostKey === false) return true;
        const status = checkHostKey(knownFile, ready.host, ready.port ?? 22, type, encoded);
        if (status === "match") return true;
        if (status === "unknown" && acceptNewHostKey) {
          appendKnownHost(knownFile, ready.host, ready.port ?? 22, type, encoded);
          return true;
        }
        keyError = status === "changed" || status === "revoked"
          ? new HostKeyChangedError(`主机密钥已变化或被吊销（${identity.fingerprint}）。确认后用 ssh-keygen -R 删除旧记录。`)
          : new HostKeyUnknownError(`主机密钥不在 known_hosts（${identity.fingerprint}）。先用 ssh_hosts 的 test 并带 acceptNewHostKey 核对指纹。`);
        return false;
      },
    };
    await pool.connect(ready, hooks).catch((error: Error) => {
      throw keyError ?? error;
    });
    // 连接复用时 hostVerifier 不会再跑，指纹要从池里取回来。
    if (!identity.fingerprint) identity.fingerprint = pool.fingerprintOf(ready.id);
    return identity;
  }

  async function testProfile(host: HostProfile, acceptNewHostKey: boolean) {
    const started = Date.now();
    const latencyMs = () => Date.now() - started;
    // FTP/FTPS 没有主机密钥，只能验证能不能登录，不报指纹。
    if (host.transport === "ftp" || host.transport === "ftps") {
      await ftpList(await resolveProfile(host), ".");
      return { ok: true, auth: host.auth.kind, fingerprint: "", keyType: "", latencyMs: latencyMs(), transport: host.transport };
    }
    // openssh 的主机密钥校验交给系统 ssh 与 known_hosts，但指纹仍要报出来供人核对：
    // 用 ssh-keyscan 取密钥原文再算同一个 SHA256。取不到就如实留空（不假装已知）。
    if (host.transport === "openssh") {
      const result = await execOpenSsh(await resolveProfile(host), { command: "echo ok" });
      if (result.exitCode !== 0) throw new AuthFailedError(result.stderr || `ssh 退出码 ${result.exitCode}`);
      const key = await scanHostKeyFingerprint(host.host, host.port ?? 22).catch(() => undefined);
      return {
        ok: true,
        auth: host.auth.kind,
        fingerprint: key?.fingerprint ?? "",
        keyType: key?.keyType ?? "",
        latencyMs: latencyMs(),
        transport: host.transport,
      };
    }
    const identity = await connect(host, acceptNewHostKey);
    const result = await pool.exec(host.id, { command: "echo ok" });
    if (result.exitCode !== 0) throw new AuthFailedError(result.stderr || `echo ok 退出码 ${result.exitCode}`);
    return {
      ok: true,
      auth: identity.auth,
      fingerprint: identity.fingerprint,
      keyType: identity.keyType,
      latencyMs: latencyMs(),
      transport: host.transport,
    };
  }

  function requireReason(host: HostProfile, danger: string, reason?: string): void {
    if (isProdHost(host) && danger === "destructive" && !reason?.trim()) {
      throw new PolicyDeniedError("生产主机的破坏性操作必须填写 reason，说明动机和影响范围。");
    }
  }

  /** 同一个备份修剪逻辑要在 ssh2 和 openssh 两条路上都能跑，所以只依赖这两个动作。 */
  interface RemoteRunner {
    lines(command: string): Promise<string[]>;
    checked(command: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
    /** 不抛错的版本：调用方要自己看退出码（健康检查、重启这类需要分支处理的）。 */
    tryRun(command: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
  }

  function poolRunner(profileId: string, signal?: AbortSignal): RemoteRunner {
    const run = (command: string) => pool.exec(profileId, { command, timeoutMs: 120_000, signal });
    return {
      async lines(command) {
        const listed = await run(command);
        return listed.stdout.split(/\n/).map((item) => item.trim()).filter(Boolean);
      },
      async checked(command) {
        const result = await run(command);
        if (result.exitCode !== 0) {
          throw new PolicyDeniedError(`远端命令失败（退出码 ${result.exitCode}）：${result.stderr || result.stdout || command}`);
        }
        return result;
      },
      async tryRun(command) {
        return run(command).catch((error: Error) => ({ stdout: "", stderr: error.message, exitCode: 1 }));
      },
    };
  }

  function opensshRunner(profile: HostProfile, signal?: AbortSignal): RemoteRunner {
    const run = (command: string) => execOpenSsh(profile, { command, signal });
    return {
      async lines(command) {
        const listed = await run(command);
        return listed.stdout.split(/\n/).map((item) => item.trim()).filter(Boolean);
      },
      async checked(command) {
        const result = await run(command);
        if (result.exitCode !== 0) {
          throw new PolicyDeniedError(`远端命令失败（退出码 ${result.exitCode}）：${result.stderr || result.stdout || command}`);
        }
        return result;
      },
      async tryRun(command) {
        return run(command).catch((error: Error) => ({ stdout: "", stderr: error.message, exitCode: 1 }));
      },
    };
  }

  /**
   * 按主机的 transport 选执行/上传路径。部署与回滚都走这里，
   * 不能无条件 `connect()` + `pool.*`：那会把 openssh 主机（ProxyJump/agent/证书）
   * 静默改走 ssh2 直连，把 FTP 主机错报成 ECONNREFUSED。
   */
  async function runnerFor(host: HostProfile, signal?: AbortSignal) {
    if (host.transport === "ftp" || host.transport === "ftps") {
      throw new UnsupportedError(`${host.name} 是 FTP/FTPS，只能传文件，不能部署或回滚。请用 SSH/SFTP 主机。`);
    }
    if (host.transport === "openssh") {
      const ready = await resolveProfile(host);
      // scp 不提供进度回调，_onProgress 形参占位忽略
      return {
        runner: opensshRunner(ready, signal),
        put: (localPath: string, remotePath: string, _onProgress?: (sent: number, total: number) => void) => scpPutVerified(ready, localPath, remotePath, signal),
      };
    }
    await connect(host);
    return {
      runner: poolRunner(host.id, signal),
      put: (localPath: string, remotePath: string, onProgress?: (sent: number, total: number) => void) => pool.put(host.id, { localPath, remotePath, signal, onProgress }),
    };
  }

  async function remoteLines(profileId: string, command: string, signal?: AbortSignal): Promise<string[]> {
    const listed = await pool.exec(profileId, { command, timeoutMs: 120_000, signal });
    return listed.stdout.split(/\n/).map((item) => item.trim()).filter(Boolean);
  }

  async function checked(profileId: string, command: string, signal?: AbortSignal) {
    const result = await pool.exec(profileId, { command, timeoutMs: 120_000, signal });
    if (result.exitCode !== 0) {
      throw new PolicyDeniedError(`远端命令失败（退出码 ${result.exitCode}）：${result.stderr || result.stdout || command}`);
    }
    return result;
  }

  /** 同一路径只留最近 3 份备份。删的范围限制在备份所在目录。 */
  async function pruneBackups(runner: RemoteRunner, backupPath: string): Promise<void> {
    const slash = backupPath.lastIndexOf("/");
    if (slash < 0) return;
    const dir = backupPath.slice(0, slash);
    const name = backupPath.slice(slash + 1);
    const stamp = name.lastIndexOf(".");
    const stem = stamp > 0 ? name.slice(0, stamp) : name;
    const names = await runner.lines(`ls -1 ${shellQuote(dir)} 2>/dev/null || true`);
    for (const old of staleBackups(names, stem)) {
      await runner.checked(`rm -f ${shellQuote(`${dir}/${old}`)}`);
    }
  }

function concrete(profile: HostProfile): HostProfile {
  if (profile.transport !== "auto") return profile;
  let text = "";
  try {
    text = readFileSync(join(homedir(), ".ssh", "config"), "utf8");
  } catch {
    text = "";
  }
  return { ...profile, transport: chooseTransport(profile, text) };
}

/** confirm 回退路径的纯文本正文：reason 在最前，命令保留换行（SelectList 会折叠，但至少不丢信息） */
  function plainMessage(info: RemoteConfirmInfo): string {
    const lines: string[] = [];
    if (info.reason) lines.push(`执行理由：${info.reason}`);
    if (info.danger) lines.push(`分级：${info.danger}`);
    if (info.summary) lines.push(`影响：${info.summary}`);
    for (const note of info.notes ?? []) lines.push(note);
    if (info.command) {
      lines.push("");
      lines.push(info.command);
    }
    if (info.warning) lines.push("", `注意：${info.warning}`);
    return lines.join("\n");
  }

/**
   * 确认的唯一入口。宿主提供 confirmAction 时走结构化弹窗（理由 + 分级 + 分块命令），
   * 否则退回 confirm 纯文本。两条路径都保证 reason 出现在正文里——此前 reason 只进审计，
   * 用户在确认框里看不到「为什么执行这条命令」。
   */
  async function ask(ui: ConfirmUi | undefined, info: RemoteConfirmInfo): Promise<void> {
    if (!ui) throw new PolicyDeniedError("这次操作需要确认，但当前没有界面。");
    const accepted = ui.confirmAction
      ? await ui.confirmAction(info)
      : await ui.confirm(`${info.host}：${info.action}`, plainMessage(info));
    if (!accepted) throw new ConfirmRejectedError("用户拒绝了这次操作，停止，不要换一种写法重试。");
  }

  return {
    pool,
    async closeTunnels() {
      const open = tunnels.splice(0);
      grants.clear();
      await Promise.all(open.map((item) => item.close()));
      await pool.close();
    },
    grantWrite(hostName: string, minutes: number) {
      const host = selectHost(hosts(), hostName);
      if (isProdHost(host)) throw new PolicyDeniedError("生产主机不能授予会话级写授权。");
      grants.set(host.id, Date.now() + minutes * 60_000);
    },
    async testHost(input: { host?: string; acceptNewHostKey?: boolean; allowActive?: boolean }) {
      const host = concrete(selectHost(hosts(), input.host, input.allowActive === true));
      return testProfile(host, input.acceptNewHostKey === true);
    },
    /** 测一个还没入库的候选。建连必须发生在写盘之前。 */
    async testProfile(candidate: HostProfile, acceptNewHostKey = false) {
      return testProfile(concrete(candidate), acceptNewHostKey);
    },
    async exec(input: { host?: string; command: string; cwd?: string; timeoutSec?: number; signal?: AbortSignal; reason?: string; waitFor?: WaitFor; onData?: (chunk: string) => void; allowActive?: boolean; ui?: ConfirmUi }) {
      const file = hosts();
      const host = concrete(selectHost(file, input.host, input.allowActive === true));
      const verdict = classify(input.command);
      requireReason(host, verdict.danger, input.reason);
      const grant = grants.get(host.id);
      const decision = decide(verdict, policyOf(file), host, grant ? { hostId: host.id, untilMs: grant } : null);
      if (decision === "deny") throw new PolicyDeniedError(`只读模式拒绝这条${verdict.danger === "destructive" ? "破坏性" : "写"}命令：${verdict.summary}`);
      if (host.transport === "ftp" || host.transport === "ftps") ftpExecRejected();
      if (decision === "confirm") {
        await ask(input.ui, {
          host: host.name,
          action: verdict.summary,
          danger: verdict.danger,
          reason: input.reason,
          summary: input.cwd ? `工作目录 ${input.cwd}` : undefined,
          command: input.command,
          notes: [
            `传输：${host.transport}${isProdHost(host) ? "（生产主机）" : ""}`,
            `空闲超时：${Math.round(boundedTimeoutMs(input.timeoutSec, host.defaults?.timeoutSec) / 1000)}s 无输出才杀（不是总时长）`,
          ].filter((item): item is string => Boolean(item)),
        });
      }
      if (isProdHost(host) && verdict.danger === "destructive") {
        appendAudit(auditPath, {
          host: host.name,
          tool: "ssh_exec",
          danger: verdict.danger,
          summary: verdict.summary,
          command: input.command,
          reason: input.reason,
          confirmed: decision === "confirm",
        }, { required: true });
      }
      const command = input.waitFor ? `${input.command} && ${waitCommand(input.waitFor)}` : input.command;
      const idleMs = boundedTimeoutMs(input.timeoutSec, host.defaults?.timeoutSec);
      const request = {
        command,
        cwd: input.cwd,
        timeoutMs: idleMs,
        signal: input.signal,
        onData: input.onData,
      };
      let result;
      if (host.transport === "openssh") {
        result = await execOpenSsh(host, request);
      } else {
        try {
          await connect(host);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/Not connected|ECONNRESET|EPIPE|closed/i.test(message)) throw error;
          pool.discard(host.id);
          await connect(host);
        }
        result = await pool.exec(host.id, request);
      }
      const spill = result && typeof result === "object" && "spillPath" in result && typeof result.spillPath === "string"
        ? result.spillPath
        : undefined;
      const output = tail(`${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`, spill);
      // 生产主机的 destructive 已经在动作之前写过一条（fail-closed），
      // 这里再写会变成一次动作两条记录，`/ssh log` 会双计。
      const alreadyAudited = isProdHost(host) && verdict.danger === "destructive";
      if (!alreadyAudited) {
        appendAudit(auditPath, {
          host: host.name,
          tool: "ssh_exec",
          danger: verdict.danger,
          summary: verdict.summary,
          command: input.command,
          reason: input.reason,
          confirmed: decision === "confirm",
          // 通道异常关闭时 exitCode 已归一为 null；?? null 是双保险，
          // 避免 undefined 被 JSON.stringify 静默丢字段。
          exitCode: result.exitCode ?? null,
          durationMs: result.durationMs,
          timeoutReason: result.timeoutReason,
        });
      }
      return { ...result, text: output.text, truncated: output.truncated, spillPath: output.spillPath };
    },
    async sudo(input: { host?: string; command: string; reason?: string; ui?: ConfirmUi; signal?: AbortSignal }) {
      const file = hosts();
      const host = concrete(selectHost(file, input.host));
      if (policyOf(file).readonly) throw new PolicyDeniedError("只读模式拒绝 sudo。");
      if (host.transport === "openssh") throw new PolicyDeniedError("sudo 目前只走 ssh2 连接。");
      const verdict = classify(input.command);
      requireReason(host, verdict.danger, input.reason);
      await ask(input.ui, {
        host: host.name,
        action: `sudo ${verdict.summary}`,
        danger: verdict.danger,
        reason: input.reason,
        command: input.command,
        notes: ["以 root 执行（sudo -S）；密码走本地掩码输入，不进命令文本"],
      });
      const askSecret = input.ui?.secretWithSignal ?? input.ui?.secret;
      const password = await askSecret?.call(input.ui, `${host.name} 的 sudo 密码`, "密码不进入对话记录", input.signal);
      if (!password) throw new ConfirmRejectedError("没有拿到 sudo 密码，已停止。");
      appendAudit(auditPath, {
        host: host.name,
        tool: "ssh_sudo",
        danger: verdict.danger,
        summary: verdict.summary,
        command: input.command,
        stdin: password,
        confirmed: true,
      }, { required: isProdHost(host) && verdict.danger === "destructive" });
      await connect(host);
      const result = await pool.exec(host.id, {
        command: input.command,
        sudo: true,
        stdin: password,
        timeoutMs: boundedTimeoutMs(undefined, host.defaults?.timeoutSec),
      });
      const output = tail(`${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`, result.spillPath);
      return { ...result, text: output.text, truncated: output.truncated, spillPath: output.spillPath };
    },
    async put(input: { host?: string; localPath: string; remotePath: string; ui?: ConfirmUi; onProgress?: (sent: number, total: number) => void }) {
      const file = hosts();
      const host = concrete(selectHost(file, input.host));
      if (policyOf(file).readonly) throw new PolicyDeniedError("只读模式拒绝上传。");
      const backupPath = backupLocation(input.remotePath, host.deploy?.root);
      let exists = false;
      if (host.transport === "ftp" || host.transport === "ftps") {
        // FTP 也要走 resolveProfile：`file:...#name` 与 keychain 引用必须先换成明文。
        const ready = await resolveProfile(host);
        exists = await ftpExists(ready, input.remotePath);
        if (isProdHost(host) || exists) {
          await ask(input.ui, {
            host: host.name,
            action: `FTP 上传${exists ? "并覆盖" : ""}`,
            danger: "write",
            summary: exists ? "目标已存在，原文件会先备份再替换" : "目标不存在，直接写入",
            command: `${input.localPath}\n  -> ${input.remotePath}`,
            lang: "text",
            notes: [
              "传输：ftp/ftps（只有字节数核对，没有远端 sha256）",
              isProdHost(host) ? "生产主机：一律确认" : undefined,
            ].filter((item): item is string => Boolean(item)),
          });
        }
        const result = await ftpPut(ready, input.localPath, input.remotePath, exists);
        appendAudit(auditPath, {
          host: host.name,
          tool: "ssh_put",
          danger: "write",
          summary: exists ? "FTP 覆盖上传" : "FTP 上传",
          command: `${input.localPath} -> ${input.remotePath}`,
          confirmed: isProdHost(host) || exists,
          bytes: result.bytes,
          sha256: "local-only",
          backupPath: result.backupPath,
        });
        return { bytes: result.bytes, sha256: "local-only", backupPath: result.backupPath };
      }
      if (host.transport === "openssh") {
        exists = (await execOpenSsh(host, { command: `if [ -e ${shellQuote(input.remotePath)} ]; then echo yes; fi` })).stdout.includes("yes");
        if (isProdHost(host) || exists) {
          await ask(input.ui, {
            host: host.name,
            action: `scp 上传${exists ? "并覆盖" : ""}`,
            danger: "write",
            summary: exists ? "目标已存在，原文件会先备份再替换" : "目标不存在，直接写入",
            command: `${input.localPath}\n  -> ${input.remotePath}`,
            lang: "text",
            notes: [
              "传输：openssh/scp（双端 sha256 校验）",
              isProdHost(host) ? "生产主机：一律确认" : undefined,
            ].filter((item): item is string => Boolean(item)),
          });
        }
        const result = await putOpenSsh(host, input.localPath, input.remotePath, exists ? backupPath : undefined);
        if (exists && result.backupPath) await pruneBackups(opensshRunner(host), result.backupPath);
        appendAudit(auditPath, {
          host: host.name,
          tool: "ssh_put",
          danger: "write",
          summary: exists ? "scp 覆盖上传" : "scp 上传",
          command: `${input.localPath} -> ${input.remotePath}`,
          confirmed: isProdHost(host) || exists,
          bytes: result.bytes,
          sha256: result.sha256,
          backupPath: result.backupPath,
        });
        return result;
      }
      await connect(host);
      const listed = await pool.exec(host.id, { command: `if [ -e ${shellQuote(input.remotePath)} ]; then echo yes; fi` });
      const overwrite = listed.stdout.includes("yes");
      if (isProdHost(host) || overwrite) {
        await ask(input.ui, {
          host: host.name,
          action: `上传${overwrite ? "并覆盖" : ""}`,
          danger: "write",
          summary: overwrite ? "目标已存在，原文件会先备份再替换" : "目标不存在，直接写入",
          command: `${input.localPath}\n  -> ${input.remotePath}`,
          lang: "text",
          notes: [
            "传输：ssh2/sftp（.part 转正 + 双端 sha256）",
            isProdHost(host) ? "生产主机：一律确认" : undefined,
          ].filter((item): item is string => Boolean(item)),
        });
      }
      const result = await pool.put(host.id, { localPath: input.localPath, remotePath: input.remotePath, backupPath: overwrite ? backupPath : undefined, onProgress: input.onProgress });
      if (overwrite && result.backupPath) await pruneBackups(poolRunner(host.id), result.backupPath);
      appendAudit(auditPath, {
        host: host.name,
        tool: "ssh_put",
        danger: "write",
        summary: overwrite ? "覆盖远端文件" : "上传新文件",
        command: `${input.localPath} -> ${input.remotePath}`,
        confirmed: isProdHost(host) || overwrite,
        bytes: result.bytes,
        sha256: result.sha256,
        backupPath: result.backupPath,
      });
      return result;
    },
    async list(input: { host?: string; path: string }) {
      const host = concrete(selectHost(hosts(), input.host));
      if (host.transport === "ftp" || host.transport === "ftps") {
        const entries = await ftpList(await resolveProfile(host), input.path);
        return entries.map((entry) => `${entry.directory ? "d" : "-"} ${entry.size}\t${entry.name}`).join("\n");
      }
      if (host.transport === "openssh") {
        const entries = await listOpenSsh(await resolveProfile(host), input.path);
        return entries.map((entry) => `${entry.directory ? "d" : "-"} ${entry.size}\t${entry.name}`).join("\n");
      }
      await connect(host);
      const entries = await pool.list(host.id, input.path);
      return entries.map((entry) => `${entry.directory ? "d" : "-"} ${entry.size}\t${entry.name}`).join("\n");
    },
    async read(input: { host?: string; path: string; offset?: number; limit?: number }) {
      const host = concrete(selectHost(hosts(), input.host));
      if (host.transport === "ftp" || host.transport === "ftps") {
        throw new UnsupportedError("FTP 不能按行读，请用 ssh_get 拉回本地再读。");
      }
      if (host.transport === "openssh") {
        return readOpenSsh(await resolveProfile(host), input.path, input.offset, input.limit);
      }
      await connect(host);
      return pool.read(host.id, input.path, input.offset, input.limit);
    },
    async deploy(input: {
      host?: string;
      localPath: string;
      kind?: "file" | "tar";
      releaseId?: string;
      dryRun?: boolean;
      reason?: string;
      signal?: AbortSignal;
      onStep?: (message: string) => void;
      ui?: ConfirmUi;
    }) {
      const file = hosts();
      const host = concrete(selectHost(file, input.host));
      if (policyOf(file).readonly) throw new PolicyDeniedError("只读模式拒绝部署。");
      const layout = host.deploy;
      if (!layout?.root) throw new PolicyDeniedError(`${host.name} 没有 deploy 布局。先在主机配置里写 root，不接受调用时临时给路径。`);
      const signal = input.signal;
      const releaseId = input.releaseId ?? releaseIdNow();
      checkReleaseId(releaseId);
      const fileName = input.localPath.split(/[\\/]/).pop() || "artifact";
      const plan = planRelease(layout, releaseId, fileName);
      const kind = input.kind ?? "tar";
      const restartCmd = layout.restartCmd;
      const healthCmd = layout.healthCmd;
      requireReason(host, "destructive", input.reason);
      if (input.dryRun) return { releaseId, current: plan.releaseDir, rolledBack: false, dryRun: true, plan };
      const remote = await runnerFor(host, signal);
      const step = (message: string) => input.onStep?.(message);
      step("读当前版本与磁盘空间");
      // 先读到上一版，确认框里列的「将删除」才不会把回滚点算进去。
      const previous = (await remote.runner.lines(`readlink ${shellQuote(plan.currentLink)} || true`))[0] ?? "";
      const existing = await remote.runner.lines(`ls -1 ${shellQuote(plan.releasesDir)} 2>/dev/null || true`);
      const keep = layout.keepReleases ?? 5;
      const doomed = existing
        .filter((item) => item !== releaseId && !previous.endsWith(`/${item}`))
        .sort()
        .slice(0, Math.max(0, existing.length + 1 - keep));
      await ask(input.ui, {
        host: host.name,
        action: `部署 ${releaseId}`,
        danger: "destructive",
        reason: input.reason,
        summary: `${kind === "tar" ? "压缩包" : "单文件"}发布到 ${plan.releaseDir}`,
        command: [
          `${input.localPath}`,
          `  -> ${plan.releaseDir}`,
          `ln -sfn ${releaseId} ${plan.currentLink}`,
          restartCmd ? restartCmd : "# 没有重启命令",
          healthCmd ? `# 健康检查：${healthCmd}` : "# 没有健康检查",
        ].join("\n"),
        lang: "bash",
        notes: [
          `切换点：${plan.currentLink} -> ${releaseId}`,
          restartCmd ? `重启：\`${restartCmd}\`` : "没有重启命令",
          doomed.length > 0 ? `将删除旧版本：${doomed.join("、")}` : "没有旧版本需要删除",
          "shared/ 不写入",
        ],
        warning: healthCmd
          ? "健康检查失败会自动切回上一版，这一步不再次确认；重启失败同样会回退。"
          : "没有健康检查，失败不会自动回滚。",
      });
      appendAudit(auditPath, {
        host: host.name,
        tool: "ssh_deploy",
        danger: "destructive",
        summary: "部署开始",
        command: `${input.localPath} -> ${plan.releaseDir}`,
        confirmed: true,
      }, { required: isProdHost(host) });
      const bytes = statSync(input.localPath).size;
      const factor = kind === "tar" ? 3 : 2;
      const space = await remote.runner.checked(`df -Pk ${shellQuote(layout.root)} | awk 'NR==2 { print $4 }'`);
      const freeKb = Number(space.stdout.trim());
      if (!Number.isFinite(freeKb)) throw new PolicyDeniedError(`读不到 ${layout.root} 的剩余空间，取消部署。`);
      if (freeKb * 1024 < bytes * factor) {
        throw new PolicyDeniedError(`${layout.root} 剩余 ${freeKb}KB，小于制品的 ${factor} 倍，取消部署。`);
      }
      step("创建目录");
      await remote.runner.checked(`mkdir -p ${shellQuote(plan.sharedDir)} ${shellQuote(plan.releaseDir)}`);
      step(`上传 ${formatBytes(bytes)}`);
      /**
       * 上传后到切软链之间任何一步失败（成员越界、解包失败、tar 读不出成员），
       * 都必须把刚建的 release 目录与 .part 清掉：否则远端留下一个半成品目录，
       * 下次 `ssh_rollback` 会把它当成候选（虽然 .part 已过滤，但空的 release 目录
       * 会被当成有效版本），`keepReleases` 也会把它算进配额。
       * 清理只针对本次 releaseId 的两个路径，不碰 releases/ 里的其他版本。
       */
      const discardPartial = async (error: unknown) => {
        try {
          await remote.runner.tryRun(discardPartialCommand(plan));
        } catch {
          // 清理失败不掩盖原始错误
        }
        throw error;
      };
      try {
        if (kind === "tar") {
          // 上传进度每 5% 一步，避免大制品长时间静默；文案与 ssh_put 统一（含体积与百分比）
          let lastPct = -1;
          await remote.put(input.localPath, plan.partPath, (sent, total) => {
            const pct = total > 0 ? Math.floor((sent / total) * 20) : 0;
            if (pct !== lastPct) {
              lastPct = pct;
              step(`上传 ${formatProgress(sent, total).replace(/^已传 /, "")}`);
            }
          });
          const listed = await remote.runner.checked(`tar -tzf ${shellQuote(plan.partPath)}`);
          const rejected = rejectArchiveMembers(listed.stdout.split(/\n/), plan.releaseDir);
          if (rejected.length > 0) throw new BoundsError(`压缩包成员越界：${rejected.join(", ")}`);
          await remote.runner.checked(`tar -xzf ${shellQuote(plan.partPath)} -C ${shellQuote(plan.releaseDir)} && rm -f ${shellQuote(plan.partPath)}`);
        } else {
          await remote.put(input.localPath, `${plan.releaseDir}/${fileName}`);
        }
      } catch (error) {
        await discardPartial(error);
      }
      step("切换 current");
      await remote.runner.checked(`ln -sfn ${shellQuote(plan.releaseDir)} ${shellQuote(plan.currentLink)}`);
      let rolledBack = false;
      /**
       * 切回上一版并重启、复检。重启失败与健康检查失败走同一条回退路径。
       * 回退时的重启用 tryRun：重启命令本身坏了（比如写错了 systemctl 服务名），
       * 再抛一次只会把「已回退」这个关键信息盖掉。
       */
      const fallback = async (why: string, detail: string) => {
        if (!previous) throw new PolicyDeniedError(`${why}，而且没有上一版可切回。当前停在 ${plan.releaseDir}\n${detail}`);
        step(`${why}，切回上一版`);
        await remote.runner.checked(`ln -sfn ${shellQuote(previous)} ${shellQuote(plan.currentLink)}`);
        const restartAgain = restartCmd ? await remote.runner.tryRun(restartCmd) : undefined;
        if (restartAgain && restartAgain.exitCode !== 0) {
          step(`回退后的重启命令也失败了：${restartAgain.stderr || restartAgain.stdout}`);
        }
        if (healthCmd) {
          const again = await remote.runner.tryRun(healthLoopCommand(healthCmd));
          if (again.exitCode !== 0) {
            const state = await remote.runner.tryRun(`readlink ${shellQuote(plan.currentLink)}`);
            throw new PolicyDeniedError(
              `已切回 ${previous}，但健康检查仍然失败，两个版本都不健康。\n` +
              `current -> ${state.stdout.trim() || "未知"}\n` +
              `新版本 ${plan.releaseDir}：${detail}\n` +
              `上一版本 ${previous}：${again.stdout}${again.stderr}` +
              (restartAgain && restartAgain.exitCode !== 0 ? `\n回退时的重启命令也失败：${restartAgain.stderr || restartAgain.stdout}` : ""),
            );
          }
        }
        rolledBack = true;
      };
      if (restartCmd) {
        // 重启失败不能再往下走：新版本没生效，current 已经指向它。
        step(`重启：${restartCmd}`);
        const restarted = await remote.runner.tryRun(restartCmd);
        if (restarted.exitCode !== 0) {
          await fallback("重启失败", `${restarted.stdout}${restarted.stderr}`);
          return { releaseId, current: previous, rolledBack };
        }
      }
      if (healthCmd) {
        step("健康检查");
        const health = await remote.runner.tryRun(healthLoopCommand(healthCmd));
        if (health.exitCode !== 0) await fallback("健康检查失败", `${health.stdout}${health.stderr}`);
      }
      if (doomed.length > 0) {
        step(`清理旧版本：${doomed.join("、")}`);
        for (const old of doomed) {
          checkReleaseId(old);
          await remote.runner.checked(`rm -rf ${shellQuote(`${plan.releasesDir}/${old}`)}`);
        }
      }
      return { releaseId, current: rolledBack ? previous : plan.releaseDir, rolledBack };
    },
    async rollback(input: { host?: string; to?: string; file?: string; reason?: string; ui?: ConfirmUi }) {
      const file = hosts();
      const host = concrete(selectHost(file, input.host));
      if (policyOf(file).readonly) throw new PolicyDeniedError("只读模式拒绝回滚。");
      requireReason(host, "destructive", input.reason);
      if (input.file) {
        await ask(input.ui, {
          host: host.name,
          action: "恢复文件",
          danger: "destructive",
          reason: input.reason,
          summary: `把 ${input.file} 最近一次备份移回原位`,
          command: `mv <最近一次备份> ${input.file}`,
          lang: "bash",
          notes: [
            "查找位置：同目录 .bak.*，以及部署根内 .pi-ssh-backup/",
            "找不到备份会报错并列出找过的位置",
          ],
        });
        const remote = await runnerFor(host);
        const quoted = shellQuote(input.file);
        // 备份可能在两个位置：部署根内的 <root>/.pi-ssh-backup/<rel>.<ts>，
        // 或同目录的 <path>.bak.<ts>。两处都要找，否则部署根内的文件永远回滚不了。
        const root = host.deploy?.root;
        const candidates: string[] = [`${quoted}.bak.*`];
        if (root && withinRoot(root, input.file)) {
          candidates.push(shellQuote(`${root}/.pi-ssh-backup/${input.file.slice(root.length + 1)}.*`));
        }
        const find = `for pat in ${candidates.join(" ")}; do latest=$(ls -1t $pat 2>/dev/null | head -1); [ -n "$latest" ] && break; done`;
        const moved = await remote.runner.checked(`${find}; test -n "$latest" && mv "$latest" ${quoted}`)
          .catch((error: Error) => {
            throw new PolicyDeniedError(`没有可用备份，或恢复 ${input.file} 失败。找过：${candidates.join("、")}\n${error.message}`);
          });
        void moved;
        return { releaseId: "", current: input.file };
      }
      const root = host.deploy?.root;
      if (!root) throw new PolicyDeniedError(`${host.name} 没有 deploy 布局，不能回滚 release。`);
      const restartCmd = host.deploy?.restartCmd;
      const healthCmd = host.deploy?.healthCmd;
      const plan = planRelease(host.deploy!, input.to && input.to !== "previous" ? input.to : "placeholder", "artifact");
      const remote = await runnerFor(host);
      const current = (await remote.runner.lines(`readlink ${shellQuote(plan.currentLink)} || true`))[0] ?? "";
      const listed = await remote.runner.lines(`ls -1 ${shellQuote(plan.releasesDir)}`);
      const releases = listed.filter(Boolean).sort();
      let target = input.to && input.to !== "previous" ? input.to : undefined;
      if (!target) {
        // 只认目录。部署中断会留下 `<id>.part`，它排序靠后，当 release 切上去就是 404。
        const dirs = releases.filter((item) => !item.endsWith(".part") && !current.endsWith(`/${item}`));
        target = dirs.at(-1);
      }
      if (!target) throw new PolicyDeniedError("没有可回滚的上一版。");
      if (target.endsWith(".part")) throw new PolicyDeniedError(`${target} 是上传中的 .part 残留，不是发布目录，不能回滚到它。`);
      checkReleaseId(target);
      const releaseDir = `${plan.releasesDir}/${target}`;
      await ask(input.ui, {
        host: host.name,
        action: `回滚到 ${target}`,
        danger: "destructive",
        reason: input.reason,
        summary: `当前 ${current || "(未指向)"} → ${releaseDir}`,
        command: [
          `ln -sfn ${releaseDir} ${plan.currentLink}`,
          restartCmd ? restartCmd : "# 没有重启命令",
          healthCmd ? `# 健康检查：${healthCmd}` : "# 没有健康检查",
        ].join("\n"),
        lang: "bash",
        notes: [
          `重启：${restartCmd ? `\`${restartCmd}\`` : "无"}`,
        ],
        warning: healthCmd
          ? "回滚后会跑健康检查；不通过会报出两个版本的状态，current 不会自动再切。"
          : "没有健康检查，回滚后不会自动验证。",
      });
      appendAudit(auditPath, {
        host: host.name,
        tool: "ssh_rollback",
        danger: "destructive",
        summary: `回滚到 ${target}`,
        command: releaseDir,
        confirmed: true,
      }, { required: isProdHost(host) });
      await remote.runner.checked(`ln -sfn ${shellQuote(releaseDir)} ${shellQuote(plan.currentLink)}`);
      if (restartCmd) await remote.runner.checked(restartCmd);
      if (healthCmd) {
        const health = await remote.runner.checked(healthLoopCommand(healthCmd))
          .catch((error: Error) => ({ stdout: "", stderr: error.message, exitCode: 1 }));
        if (health.exitCode !== 0) {
          throw new PolicyDeniedError(
            `已切到 ${target} 但健康检查未通过。current 仍指向 ${releaseDir}，需要人工处理。\n` +
            `${health.stdout}${health.stderr}`,
          );
        }
      }
      return { releaseId: target, current: releaseDir };
    },
    async tunnel(input: { host?: string; listenPort: number; destHost: string; destPort: number; direction?: "local" | "remote"; ui?: ConfirmUi }) {
      const host = concrete(selectHost(hosts(), input.host));
      if (host.transport !== "ssh2") {
        throw new PolicyDeniedError("端口转发目前只走 ssh2。");
      }
      if (!Number.isInteger(input.listenPort) || input.listenPort < 0 || input.listenPort > 65535) {
        throw new PolicyDeniedError("listenPort 必须是 0 到 65535 的整数。0 表示由系统选空闲端口。");
      }
      await ask(input.ui, {
        host: host.name,
        action: "端口转发",
        danger: "write",
        summary: `${input.direction === "remote" ? "远端" : "本机"}回环 ${input.listenPort || "自动选端口"} → ${input.destHost}:${input.destPort}`,
        command: `ssh -L 127.0.0.1:${input.listenPort || "<自动>"}:${input.destHost}:${input.destPort} ${host.user}@${host.host}`,
        lang: "bash",
        notes: [
          "只监听 127.0.0.1，不对外网卡开放",
          "会话结束自动关闭",
        ],
      });
      await connect(host);
      const opened = input.direction === "remote"
        ? await pool.tunnelRemote(host.id, input.listenPort, input.destHost, input.destPort)
        : await pool.tunnel(host.id, input.listenPort, input.destHost, input.destPort);
      tunnels.push(opened);
      appendAudit(auditPath, {
        host: host.name,
        tool: "ssh_tunnel",
        danger: "write",
        summary: "本地端口转发",
        command: `127.0.0.1:${opened.port} -> ${input.destHost}:${input.destPort}`,
        confirmed: true,
      });
      return opened;
    },
    async get(input: { host?: string; remotePath: string; localPath: string; onProgress?: (transferred: number, total: number) => void }) {
      const host = concrete(selectHost(hosts(), input.host));
      if (host.transport === "ftp" || host.transport === "ftps") {
        const result = await ftpGet(await resolveProfile(host), input.remotePath, input.localPath);
        appendAudit(auditPath, {
          host: host.name,
          tool: "ssh_get",
          danger: "read",
          summary: "FTP 下载",
          command: `${input.remotePath} -> ${input.localPath}`,
          bytes: result.bytes,
          sha256: "local-only",
        });
        return { bytes: result.bytes, sha256: "local-only" };
      }
      if (host.transport === "openssh") {
        // 下载也要双端校验：scp 成功不代表内容一致（截断、磁盘满、编码问题）。
        const result = await getOpenSsh(host, input.remotePath, input.localPath);
        appendAudit(auditPath, {
          host: host.name,
          tool: "ssh_get",
          danger: "read",
          summary: "scp 下载",
          command: `${input.remotePath} -> ${input.localPath}`,
          bytes: result.bytes,
          sha256: result.sha256,
        });
        return result;
      }
      await connect(host);
      const result = await pool.get(host.id, { remotePath: input.remotePath, localPath: input.localPath, onProgress: input.onProgress });
      appendAudit(auditPath, {
        host: host.name,
        tool: "ssh_get",
        danger: "read",
        summary: "下载远端文件",
        command: `${input.remotePath} -> ${input.localPath}`,
        bytes: result.bytes,
        sha256: result.sha256,
      });
      return result;
    },
  };
}
