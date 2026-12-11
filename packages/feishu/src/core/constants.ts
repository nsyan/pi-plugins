/**
 * 平台硬约束推导出的常量（飞书开放平台 + pi SDK）。
 * 改这里之前先看推导依据；「策略/资源/体验」类可调参数在 config.ts，不要加到这里。
 * 依据文档：docs/research/2026-12-04-pi-feishu-plugin-design.md §5/§9。
 */

/** 卡片整卡替换（im.v1.message.patch）的节流下限。
 *  官方「更新已发送的消息卡片」原文：单条消息更新频控 5 QPS，超限返回 230020「当前操作触发限频」。
 *  5 QPS = 200ms，取 200ms 而不是贴上限值：patch 与终态卡、回调触发的 patch 共用同一张卡的预算。
 *  注意：这跟 CardKit 流式（10 次/秒、走 card_id）不是一回事——本仓库不开 streaming_mode。 */
export const CARD_PATCH_MIN_INTERVAL_MS = 200;

/** 连点去重窗口：同一张卡 + 同一个动作（相同参数）在这段时间内重复到达只执行第一次。
 *  飞书客户端对「连续点按同一张卡」自己会先弹「操作太频繁了，请稍后再试」（客户端节流，插件管不了），
 *  而那一下我们这边会重算整页回放/列表再 patch 同一张卡——纯烧配额，还容易撞 5 QPS。
 *  取 500ms：真人连点两次的间隔通常 <500ms，而有意义的「翻下一页再翻下一页」必然先拿到新卡（参数不同）。 */
export const CARD_CLICK_DEDUPE_MS = 500;

/** 卡片消息上限 30KB（官方：卡片及富文本消息最大 30KB，230025）。正文按 28KB 截断，
 *  余量给 header、按钮行与 JSON 转义膨胀。截断后引导到 /replay 回放。 */
export const STREAM_BODY_BUDGET_BYTES = 28 * 1024;

/** 占用卡暂存未发送文本的存活时间（#12）：超时后「重发这条」改为提示重新发送。
 *  不落盘：daemon 重启后丢失是预期（重启时正在跑的那轮也一起没了）。 */
export const BUSY_PREVIEW_TTL_MS = 30 * 60 * 1000;

/**
 * 断线通知的「确认阈值」（#7）：断线持续超过它才值得打扰用户。
 * 比它短的断线（DarkWake 抖动、Wi-Fi 重连）两张卡都不发。
 *
 * ⚠ 不要试图靠调大这个值来解决「整夜刷屏」：macOS 合盖后的 DarkWake 间隔是 15–20 分钟，
 * 断线时长本身就等于这个间隔，任何「按断线时长」的阈值都分不开睡眠与真故障。
 * 睡眠期的断线由 LinkNoticeState 的「睡醒检测」（tick 的实际间隔）判定，与这个值无关。
 */
export const LINK_NOTICE_GRACE_MS = 5 * 60 * 1000;

/** 睡醒检测：sweeper 的实际间隔超过 `LINK_NOTICE_TICK_MS * LINK_NOTICE_SLEEP_FACTOR`
 *  就判定系统睡过（正常 60s，睡一夜后第一次 tick 会隔十几分钟）。 */
export const LINK_NOTICE_TICK_MS = 60 * 1000;
export const LINK_NOTICE_SLEEP_FACTOR = 2;

/** 唤醒后多久之内的断线一律算「睡眠期断线」（不通知） */
export const LINK_NOTICE_SLEEP_WAKE_WINDOW_MS = 2 * 60 * 1000;

/** 飞书事件重推窗口 15s/5min/1h/6h（官方「事件订阅概述/FAQ」）。
 *  去重记录必须覆盖最长重推窗口：配小了 daemon 重启后会重复 prompt——
 *  这是正确性问题，不允许配置。落盘于 ~/.pi/agent/feishu/dedupe.log。 */
export const DEDUPE_TTL_MS = 6 * 60 * 60 * 1000;

/** P0-A select 对话框分页与上限：飞书卡片按钮列数与 200 组件约束的保守值。 */
export const DIALOG_SELECT_PAGE_SIZE = 20;
export const DIALOG_SELECT_MAX = 200;

/**
 * 飞书卡片的**组件数**上限（官方：单卡 ≤ 200 个组件，超出报 230099 / ErrCode 11310
 * "element exceeds the limit"）。这是硬约束，不是建议值。
 *
 * 历史事故：会话列表与项目列表写死 20 行/页。实测一行会话 = 10 个组件（容器 + column_set +
 * 2 column + 3 文本 + 按钮），20 行 = 213 个组件 → **点「进入」后新卡片直接被飞书拒掉**，
 * 用户看到的就是「点了没反应」。之前索引为 0 个会话时永远凑不满一页，所以没暴露。
 */
export const CARD_MAX_COMPONENTS = 200;

/**
 * 列表卡渲染时给「页头 / 翻页按钮」留的组件预算。
 * 实测固定开销约 15，留到 40 安全（两个列表都已改为固定行数，不再用它算页大小）。
 */
export const LIST_CARD_CHROME_COMPONENTS = 40;

/** 列表卡（项目列表 / 会话列表）每页行数：固定 5 行。
 *  以前按组件预算算出 20 行/页、后来又改成 6 行，现在两处统一 5 行：一屏看完不挤压，
 *  剩下的靠「下一页」翻（组件预算远未跑满，不再需要动态算）。 */
export const LIST_PAGE_SIZE = 5;

/** 指纹 resync 前等待文件安静的时长：外部写入方通常秒级连续 append，
 *  静默 ≥ 此值才重新 open，避免 resync 到半截状态。 */
export const FINGERPRINT_QUIET_MS = 3000;

/** 会话索引 fs.watch 防抖（§7.2.4）。pi-web 同款做法。 */
export const INDEX_DEBOUNCE_MS = 2000;

/**
 * 回放每页**行数**预算：一页 ≈ 一屏。
 * 飞书客户端对超屏的消息会折起来——只露顶部 + 一个「展开」按钮，
 * 于是「进入会话默认看最新一页」形同虚设：用户看到的是当页顶部，最新那句藏在折叠下面。
 * 插件侧唯一可控的就是把一页压到一屏内（历史事故：28KB/页 一次 6100 字，整卡被折）。
 * 26 行 ≈ 一屏减去卡头/按钮/页码后剩下的正文高度（44 列/行；页内多条之间还有空行）。
 */
export const REPLAY_PAGE_MAX_ROWS = 26;

/**
 * 单张卡片可用的 markdown 表格数：飞书硬限 5 个 table/卡（富文本组件内 4 个）。
 * 超了整卡被拒（230099 / 11310「card table number over limit」）——用户看到的就是「点了没反应」。
 * 取 4 留余量：页头/副标题也可能带表格。
 */
export const REPLAY_PAGE_MAX_TABLES = 4;

/** 回放每页字节预算：只是**防卡被拒**的硬上限（飞书单卡 30KB），不是页面大小依据（大小看行数）。 */
export const REPLAY_PAGE_BUDGET_BYTES = 8 * 1024;

/**
 * 每页条数上限：配合 26 行预算守住「一页一屏」。短问短答能放 6 条，
 * 长回答由分页器按行数拆成多页（带「续」）。
 */
export const REPLAY_PAGE_MAX_ITEMS = 6;

// ---- 外部会话实时镜像（方案 A：轮询 stat + 节流 patch） ----

/** 镜像轮询间隔：绑定的会话文件只有个位数，stat 成本可忽略 */
export const MIRROR_TICK_MS = 1500;

/** mtime 距今小于该值 = 外部还在输出（提示「输出中…」）；静默后补一次「已更新」终态 */
export const MIRROR_ACTIVE_MS = 3000;

/** 镜像卡 patch 最小间隔：连续变更合并，不撞飞书 QPS */
export const MIRROR_PATCH_MIN_MS = 1200;

/** pi 会话文件指纹字段（pi-web-session-index.json 同款 fp:{size,mtimeMs}）。 */
export interface SessionFingerprint {
  size: number;
  mtimeMs: number;
}

export function fingerprintOf(stat: { size: number; mtimeMs: number }): SessionFingerprint {
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

export function fingerprintEquals(a: SessionFingerprint, b: SessionFingerprint): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}
