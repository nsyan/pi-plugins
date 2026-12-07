/**
 * 传输层：@larksuiteoapi/node-sdk 1.77 的 createLarkChannel（WS 长连接 + 事件归一化 + cardAction 回调
 * + 流式节流 + markdown→卡片）。我们只做业务：policy/ownership/replay/dialogs/cards。
 *
 * ⚠ 两个源码级结论（复核过 lib/index.js，勿改回去）：
 * 1. dmMode 不能用 "allowlist"：SafetyPipeline.evaluateDm 在进 handler **之前**丢消息（只发 reject 事件），
 *    provisioning 期要接收非名单用户的 6 位绑定码——鉴权全部由 core/policy 处理，这里必须 open。
 * 2. staleMessageWindowMs 不能设 0：isStale = `Date.now() - createTime > window`，0 会把**所有**消息
 *    判为过期丢弃（daemon 聋掉）。不配置即用默认 30 分钟。
 * dedup 用 SDK 默认（内存 12h）+ 我们的落盘 DedupeStore 双层（daemon 重启后靠磁盘层兜底）。
 * chatQueue/batch 关闭：保持「1 条消息 = 1 轮 prompt」的 followUp 语义，不做碎句合并。
 */
import { createLarkChannel, type LarkChannel, type LarkChannelOptions, LoggerLevel } from "@larksuiteoapi/node-sdk";
import { STREAM_MIN_INTERVAL_MS } from "../core/constants.js";

export type { LarkChannel };

export interface TransportOptions {
  appId: string;
  appSecret: string;
  loggerLevel?: LoggerLevel;
}

export function createTransport(opts: TransportOptions): LarkChannel {
  const channelOpts: LarkChannelOptions = {
    appId: opts.appId,
    appSecret: opts.appSecret,
    transport: "websocket",
    loggerLevel: opts.loggerLevel ?? LoggerLevel.warn,
    safety: {
      chatQueue: { enabled: false },
      batch: { text: { delayMs: 0 } },
    },
    policy: {
      dmMode: "open",
      groupAllowlist: [],
      requireMention: true,
    },
    outbound: {
      streamThrottleMs: STREAM_MIN_INTERVAL_MS,
      ssrfGuard: true,
    },
  };
  return createLarkChannel(channelOpts);
}
