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
 *
 * ⚠ includeRawEvent 必须开：列表卡的搜索框走 form 提交，`form_value`（用户输入）
 * 被 SDK 的 normalizeCardAction **丢掉**，只能从 evt.raw.action.form_value 取。
 * 关了它 → 搜索框点了没反应（且有 12h 去重，连报错都看不到）。
 */
import { createLarkChannel, type LarkChannel, type LarkChannelOptions, LoggerLevel } from "@larksuiteoapi/node-sdk";

export type { LarkChannel };

export interface TransportOptions {
  appId: string;
  appSecret: string;
  loggerLevel?: LoggerLevel;
  /** Lark 国际版传 Domain.Lark；缺省飞书 */
  domain?: LarkChannelOptions["domain"];
}

export function createTransport(opts: TransportOptions): LarkChannel {
  const channelOpts: LarkChannelOptions = {
    appId: opts.appId,
    appSecret: opts.appSecret,
    transport: "websocket",
    loggerLevel: opts.loggerLevel ?? LoggerLevel.warn,
    ...(opts.domain ? { domain: opts.domain } : {}),
    // 不设的话握手可以永久挂着（官方：“no timeout is enforced … can hang indefinitely
    // on stuck DNS / proxy / NAT paths”），而 daemon 要等 connect() 返回才继续，
    // 结果是进程看起来活着、实际一条事件也没接。
    handshakeTimeoutMs: 15_000,
    // 表单（卡片搜索框）的 form_value 只在 raw 事件里，归一化后会被 SDK 丢弃
    includeRawEvent: true,
    safety: {
      // 关队列：保证「1 条消息 = 1 轮 prompt」的 followUp 语义（也意味着 batch 配置不生效）
      chatQueue: { enabled: false },
    },
    policy: {
      dmMode: "open",
      groupAllowlist: [],
      requireMention: true,
    },
    outbound: {
      // ⚠ 这里**不要**再加 streamThrottleMs：它只影响 SDK 的 channel.stream()，
      // 而本仓库走的是 updateCard（im.v1.message.patch）整卡替换，节流在 runtime 的
      // #schedulePush 里（CARD_PATCH_MIN_INTERVAL_MS）。以前放这里是一份死配置。
      ssrfGuard: true,
    },
  };
  return createLarkChannel(channelOpts);
}
