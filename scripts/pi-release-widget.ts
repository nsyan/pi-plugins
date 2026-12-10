/**
 * 发布进度实时面板（pi 扩展）：tail `release.py` 写的 NDJSON，用 setWidget 渲染一个
 * 3 行进度条。TUI 与 **pi-web 都能显示**（pi-web 的扩展 UI 上下文实现了 setWidget，
 * 把 widgetLines 下发到面板；它默认只展开 3 行，所以这里刻意只输出 3 行）。
 *
 * 安装（一次性）：
 *   ln -sf ~/01_work/02_code/39_pi/pi-plugins/scripts/pi-release-widget.ts \
 *          ~/.pi/agent/extensions/pi-release-widget.ts
 *   # 然后在会话里 /reload
 *
 * 不用手动喂文件：它自动找 `/tmp/*-release-*.ndjson` 里最近 15 分钟内更新过的那个
 * （release.py 每次发布都会写一份）。也可以显式指定：
 *   PI_RELEASE_PROGRESS=/tmp/feishu-release-0.1.100.ndjson pi
 *
 * 命令：
 *   /release-progress        把当前进度渲染成卡片贴到会话里（不依赖面板）
 *   /release-progress off    清掉面板（停止跟踪）
 *   /release-progress <path> 跟踪指定 ndjson
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// pi-web 会把 key 当作面板标题 / 状态栏前缀显示，太长会被截成 "release-pr…"，所以用中文短标签
const WIDGET_KEY = "pi插件发布";
const STATUS_KEY = "pi插件发布";
const TMP = "/tmp";
const SELF_PATH = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return undefined;
  }
})();
const STALE_MS = 15 * 60 * 1000; // 15 分钟前的进度文件不再跟踪
/** 发布结束后多久自动收起面板+状态栏（可用 PI_RELEASE_HIDE_AFTER_MS 覆盖，测试用） */
const CLEAR_AFTER_DONE_MS = Number(process.env.PI_RELEASE_HIDE_AFTER_MS ?? 15_000);
/** 已经结束且超过这个时间的旧记录，会话启动时不显示（避免每次开会话都挂一条「完成」） */
const DONE_HIDE_AFTER_MS = 120_000;

interface Event {
  ts: number;
  elapsed: string;
  pct: number;
  phase: string;
  level: "info" | "ok" | "warn" | "fail";
  indent: number;
  msg: string;
  /** 发起发布的 pi 会话 id（release.py 从 PI_SESSION_ID 写入） */
  session?: string;
  /** 多包发布时的包名（db/ssh/feishu） */
  pkg?: string;
  /** 该包自己的进度（0–100），与总进度区分 */
  pkgPct?: number;
}

export interface ProgressFile {
  path: string;
  mtime: number;
}

/** 所有候选进度文件（新的 run 命名 `pi-release-<ts>-<pkgs>.ndjson`，老的 `<pkg>-release-<ver>.ndjson` 都认） */
export function listProgressFiles(dir = TMP, now = Date.now()): ProgressFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ProgressFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".ndjson") || !name.includes("-release-")) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (!st.isFile() || now - st.mtimeMs > STALE_MS) continue;
      out.push({ path, mtime: st.mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 这份进度属于哪个会话（只读首行，够用且便宜） */
export function sessionOfFile(path: string): { has: boolean; id?: string } {
  try {
    const first = readFileSync(path, "utf8").split("\n").find((l) => l.trim());
    if (!first) return { has: false };
    const e = JSON.parse(first) as Event;
    if (e.session === undefined) return { has: false };
    return { has: true, id: e.session || undefined };
  } catch {
    return { has: false };
  }
}

/** 最近更新过的进度文件（兼容老接口；不看会话） */
export function findProgressFile(dir = TMP, now = Date.now()): string | undefined {
  let best: { path: string; mtime: number } | undefined;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.endsWith(".ndjson") || !name.includes("-release-")) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (!st.isFile() || now - st.mtimeMs > STALE_MS) continue;
      if (!best || st.mtimeMs > best.mtime) best = { path, mtime: st.mtimeMs };
    } catch {
      // 文件在遍历中被删，跳过
    }
  }
  return best?.path;
}

/**
 * 这份进度的发起会话。
 * - `has=false`：老格式（没有 session 字段）→ 无从判断，照常显示
 * - `has=true, id=""`：发布是从普通终端跑的（没有 PI_SESSION_ID）→ 哪个会话都不显示
 * - `has=true, id="…"`：只有这个会话显示
 */
export function ownerSession(events: Event[]): { has: boolean; id?: string } {
  for (const e of events) if (e.session !== undefined) return { has: true, id: e.session || undefined };
  return { has: false };
}

export function readEvents(path: string): Event[] {
  try {
    const raw = readFileSync(path, "utf8");
    const out: Event[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t) as Event);
      } catch {
        // 半行（正在写）忽略
      }
    }
    return out;
  } catch {
    return [];
  }
}

/* ---------------------------------------------------------------- 配色
 *
 * 与 `~/.agents/skills/_shared/pi-report-widget.ts`（日报/周报面板）同一套色板，
 * 两个面板在同一个会话里上下挨着时观感一致。
 *   · 进度条实心用淡绿 #81c784，未填充用暗灰绿 #3c4641（浅色主题下不显重）
 *   · 状态分色：完成绿 / 失败红 / 等待或停滞琥珀 / 进行中灰
 * TUI 的 Text 走 wrapTextWithAnsi 保留颜色，pi-web 走 ansi_to_html 也认。
 */
const C_FILL = "\x1b[38;2;129;199;132m"; // 淡绿 #81c784
const C_EMPTY = "\x1b[38;2;60;70;65m"; // 暗灰绿，只做底色
const C_DIM = "\x1b[38;2;150;150;150m";
const C_WARN = "\x1b[38;2;230;180;80m";
const C_FAIL = "\x1b[38;2;229;115;115m";
const C_OK = "\x1b[38;2;129;199;132m";
const C_BOLD = "\x1b[1m";
const C_RESET = "\x1b[0m";
const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** 上色（空串直接返回，避免留下孤立的重置序列） */
function paint(text: string, color: string): string {
  return text ? `${color}${text}${C_RESET}` : "";
}

function visWidth(s: string): number {
  let w = 0;
  // 先剥 ANSI：着色后的字符串直接量宽度会把转义序列算进去，导致补边/截断全歪
  for (const ch of s.replace(ANSI_RE, "")) {
    const cp = ch.codePointAt(0) ?? 0;
    w += cp >= 0x2e80 && cp <= 0xa4cf ? 2 : 1;
  }
  return w;
}

/** 截断到指定显示宽度，超出补省略号（不切半个汉字；入参请传未着色的纯文本） */
function trunc(s: string, width: number): string {
  const plain = s.replace(ANSI_RE, "");
  if (visWidth(plain) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of plain) {
    const cw = visWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

/** 进度条：实心淡绿 + 未填充暗灰绿（与日报面板同一套字形） */
function paintBar(filled: number, total: number, pct: number, failed = false): string {
  const f = Math.min(total, Math.max(0, filled));
  const fillColor = failed ? C_FAIL : C_FILL;
  const body = paint("▰".repeat(f), fillColor);
  const rest = paint("▱".repeat(Math.max(0, total - f)), C_EMPTY);
  return `${body}${rest}`;
}

function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** 阶段名 → 中文短标签（面板上不再出现 registry / publish 这种裸单词） */
const PHASE_CN: [RegExp, string][] = [
  [/^发布/, "准备"],
  [/^版本/, "计算版本"],
  [/^同步/, "改写版本与文档"],
  [/^类型/, "类型检查"],
  [/^单测/, "运行单测"],
  [/^上传到 npm/, "上传到 npm"],
  [/^npm publish/, "上传到 npm"],
  [/^等 registry/, "等待 npm 生效"],
  [/^等待 registry/, "等待 npm 生效"],
  [/^等 npm/, "等待 npm 生效"],
  [/^等待 npm/, "等待 npm 生效"],
  [/^更新本机/, "更新本机插件"],
  [/^清理/, "清理旧文件"],
  [/^完成/, "收尾"],
];

function shortPhase(name: string): string {
  const bare = (name ?? "").replace(/^([a-z]+):\s*/i, "").replace(/（.*?）$/, "").replace(/@nsyan\/[\w-]+@?[\d.]*/g, "").trim();
  for (const [re, label] of PHASE_CN) if (re.test(bare)) return label;
  return trunc(bare.split(/\s|→/)[0], 10);
}

interface Phase {
  name: string;
  label: string;
  pct: number;
  level: "pending" | "ok" | "warn" | "fail";
  detail: string;
  pkg?: string;
}

/** 把事件流折叠成「阶段 → 状态 + 明细」（同一阶段首个 ok 明细优先，warn/fail 覆盖） */
export function foldPhases(events: Event[]): Phase[] {
  const phases: Phase[] = [];
  for (const e of events) {
    const msg = e.msg ?? "";
    if (e.indent === 0 && msg.startsWith("▸")) {
      const name = msg.replace(/^▸\s*/, "");
      phases.push({ name, label: shortPhase(name), pct: e.pct, level: "pending", detail: "", pkg: e.pkg });
      continue;
    }
    const cur = phases[phases.length - 1];
    if (!cur) continue;
    if (e.level === "fail") cur.level = "fail";
    else if (e.level === "warn" && cur.level !== "fail") cur.level = "warn";
    else if (e.level === "ok" && cur.level === "pending") cur.level = "ok";
    if (e.level === "ok" || e.level === "warn" || e.level === "fail") {
      const detail = msg.replace(/^[✓!✗…]\s*/, "").replace(/^([a-z]+):\s*/i, "").trim();
      const keep = cur.detail && e.level === "ok";
      if (!keep && detail) cur.detail = detail;
    }
  }
  // 整份发布已完成时，停在 pending 的阶段（没发过 ok 的那几个）也算完成，
  // 否则完成态第三行会挂几个 `·`，看起来像还有活没干。
  const lastPct = events[events.length - 1]?.pct ?? 0;
  const allDone = lastPct >= 100 && !phases.some((p) => p.level === "fail");
  if (allDone) for (const p of phases) if (p.level === "pending") p.level = "ok";
  return phases;
}

/** 一句话说清「现在在干什么」 */
/** 兜底：把偶尔残留的英文技术词换成中文，面板上不出现裸单词 */
function cn(text: string): string {
  return (text ?? "")
    .replace(/\bregistry\b/gi, "npm 源")
    .replace(/\bAccepted\b/gi, "已接收")
    .replace(/\bCDN\b/g, "下载站")
    .replace(/\blatest\b/gi, "最新")
    .replace(/\s{2,}/g, " ")          // 「等 下载站」这种替换后的多余空格收一下
    .trim();
}

function currentText(last: Event, phases: Phase[]): string {
  const cur = phases[phases.length - 1];
  if (!cur) return "准备中";
  const pkg = last.pkg ? `${last.pkg} · ` : "";
  const detail = cn((last.msg ?? "").replace(/^[▸✓!✗…]\s*/, "").replace(/^([a-z]+):\s*/i, "")).trim();
  // 明细就是阶段名本身（aria 复读）时不要再拼一次
  const nameCn = cn(cur.name);
  const sameAsPhase =
    detail === nameCn || detail === cur.label || detail.startsWith(cur.label) || nameCn.includes(detail) || cur.label.includes(detail);
  const tail = detail && !sameAsPhase ? ` — ${trunc(detail, 46)}` : "";
  return `${pkg}${cur.label}${tail}`;
}

/** 多包进度：已完成 / 进行中 */
function pkgDone(evs: Event[]): boolean {
  return evs.some((e) => (e.msg ?? "").includes("已安装") || (e.msg ?? "").includes("published")) || (evs[evs.length - 1]?.pkgPct ?? 0) >= 100;
}

/** 轮播：每次只显示一个包的单独进度（`rot` 每 3 秒 +1） */
function rotateLine(events: Event[], rot: number): string {
  const pkgs = [...new Set(events.map((e) => e.pkg).filter(Boolean))] as string[];
  if (pkgs.length === 0) return "";
  if (pkgs.length === 1) {
    const evs = events.filter((e) => e.pkg === pkgs[0]);
    const pct = evs[evs.length - 1]?.pkgPct ?? evs[evs.length - 1]?.pct ?? 0;
    return `当前：${pkgs[0]} ${pct}%`;
  }
  const allDone = pkgs.every((p) => pkgDone(events.filter((e) => e.pkg === p)));
  if (allDone) {
    return trunc(`全部完成：${pkgs.map((p) => `${p} 100%`).join("、")}`, 110);
  }
  const idx = ((rot % pkgs.length) + pkgs.length) % pkgs.length;
  const pkg = pkgs[idx];
  const evs = events.filter((e) => e.pkg === pkg);
  const last = evs[evs.length - 1];
  const pct = pkgDone(evs) ? 100 : last?.pkgPct ?? 0;
  const bad = evs.some((e) => e.level === "fail");
  const done = pkgDone(evs);
  const state = bad ? "失败" : done ? "已完成" : "进行中";
  // 多包轮播这一行也上色：失败红 / 完成绿 / 进行中灰，跟单包的阶段行观感一致
  const head = `${C_DIM}第 ${idx + 1}/${pkgs.length} 个：${C_RESET}${pkg} `;
  const mid = `${String(pct).padStart(3)}% `;
  return trunc(head + mid + paint(state, bad ? C_FAIL : done ? C_OK : C_DIM), 110);
}

function pkgSummary(events: Event[]): string {
  const pkgs = [...new Set(events.map((e) => e.pkg).filter(Boolean))] as string[];
  if (pkgs.length <= 1) return "";
  const finished: string[] = [];
  let running = "";
  for (const pkg of pkgs) {
    const evs = events.filter((e) => e.pkg === pkg);
    const lastPkg = evs[evs.length - 1];
    const bad = evs.some((e) => e.level === "fail");
    const done = /published|安装/.test(lastPkg?.msg ?? "") || evs.some((e) => (e.msg ?? "").includes("✓ published"));
    if (bad) finished.push(`${pkg}(失败)`);
    else if (done) finished.push(pkg);
    else running = `${pkg} ${lastPkg?.pct ?? 0}%`;
  }
  const left = finished.length ? `已完成 ${finished.join("、")}` : "";
  const right = running ? `进行中 ${running}` : "";
  return [left, right].filter(Boolean).join(" · ");
}

function icon(level: string): string {
  // pending 用 `·` 而不是 `…`：`…` 在日报面板里是「等待中」，两个面板挨着看会混。
  return level === "ok" ? "✓" : level === "fail" ? "✗" : level === "warn" ? "!" : "·";
}

/** 阶段状态的配色：完成绿、失败红、警告琥珀、未开始灰 */
function levelColor(level: string): string {
  return level === "fail" ? C_FAIL : level === "warn" ? C_WARN : level === "ok" ? C_OK : C_DIM;
}

/**
 * 每个阶段的「多久没新事件就该说在等」阈值（ms）。
 * release.py 会为浏览器授权与 registry 轮询发 8s 心跳，所以这里主要给
 * 「本来就该慢」的阶段放宽，其余用默认值——停滞要能看出来，
 * 否则和「正在慢慢跑」在屏幕上长得一模一样。
 */
const IDLE_DEFAULT_MS = 20_000;
const PHASE_IDLE: [RegExp, number][] = [
  [/^单测/, 90_000], // 偶发失败会重试一轮
  [/^上传到 npm|^npm publish/, 30_000], // 等人在浏览器点授权
  [/^等|^等待|^重启/, 30_000],
];

function idleLimitMs(phaseName: string): number {
  const bare = (phaseName ?? "").replace(/^([a-z]+):\s*/i, "").trim();
  for (const [re, ms] of PHASE_IDLE) if (re.test(bare)) return ms;
  return IDLE_DEFAULT_MS;
}

/** 「本来就该慢」的阶段：等 npm 生效 / 等浏览器授权 / 等 daemon 连上 —— 显示成「等待 xx」而不是「停在 xx」 */
function isWaitPhase(phaseName: string, detail = ""): boolean {
  const bare = (phaseName ?? "").replace(/^([a-z]+):\s*/i, "").trim();
  if (/^(等|等待|重启)/.test(bare) || /npm 源|registry|授权|连上/.test(bare)) return true;
  // 阶段名看着像在干活，但明细已经是「等」了（例如 publish 阶段卡在浏览器授权）
  return /等待|等待中|授权/.test(detail);
}

/** 阶段名压到 4 个显示宽度内，超了取前 3 个汉字 + …（第三行排版用） */
function compactLabel(label: string): string {
  const bare = label.replace(/与.*$/, "").trim();
  const cjk = [...bare];
  const w = cjk.reduce((a, c) => a + ((c.codePointAt(0) ?? 0) >= 0x2e80 ? 1 : 0.5), 0);
  if (w <= 4) return bare;
  return cjk.slice(0, 3).join("") + "…";
}

/**
 * 3 行面板（pi-web 的 widget 默认只展开 3 行，所以刻意做成 3 行）：
 *   1. 发布 feishu 12-09   ▰▰▰▰▰▰▱▱▱▱ 62%   进行中 · 已用 01:26
 *   2. 正在：上传到 npm — @nsyan/feishu@0.1.111
 *   3. ✓准备  ✓计算版本  ✓类型检查  ✓运行单测  …上传到 npm  ·等待 npm 生效
 * 带 ANSI 淡绿色：与日报/周报面板同一套色板（TUI 与 pi-web 都认）。
 */
export function renderWidget(events: Event[], title: string, barWidth = 22, rot = 0, now = Date.now()): string[] | undefined {
  if (events.length === 0) return undefined;
  const last = events[events.length - 1];
  const phases = foldPhases(events);
  const failed = events.some((e) => e.level === "fail");
  const done = last.pct >= 100 && !failed;
  const status = failed ? "失败" : done ? "完成" : "进行中";
  const statusColor = failed ? C_FAIL : done ? C_OK : C_DIM;
  const filled = Math.round((barWidth * Math.min(100, last.pct)) / 100);
  const bar = paintBar(filled, barWidth, last.pct, failed);

  // 第一行：标题（含日期）+ 进度条 + 百分比 + 状态 + 用时。进度条带 ANSI，不能整行 trunc。
  const day = new Date(events[0]?.ts ? events[0].ts * 1000 : Date.now());
  const dateStr = `${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const line1 =
    `${C_BOLD}发布 ${title}${C_RESET} ${C_DIM}${dateStr}${C_RESET}   ${bar} ` +
    `${C_BOLD}${String(last.pct).padStart(3)}%${C_RESET}   ` +
    `${paint(status, statusColor)} ${C_DIM}· 已用 ${last.elapsed}${C_RESET}`;

  // 第二行：现在在干什么。四种状态分开写，别把「等」装成「进行中」。
  const cur = phases[phases.length - 1];
  const curName = (cur?.name ?? last.phase ?? "").replace(/^([a-z]+):\s*/i, "").trim();
  const curLabel = cur?.label ?? shortPhase(last.phase ?? "");
  const detail = cn((last.msg ?? "").replace(/^[▸✓!✗…]\s*/, "").replace(/^([a-z]+):\s*/i, "")).trim();
  const dup = !detail || detail === curName || detail === curLabel || curName.includes(detail) || curLabel.includes(detail);
  const tail = dup ? "" : ` ${C_DIM}— ${trunc(detail, 46)}${C_RESET}`;
  const idleSec = Math.max(0, (now - (last.ts ?? 0) * 1000) / 1000);

  let line2: string;
  if (failed) {
    line2 = `${C_FAIL}失败：${trunc(currentText(last, phases), 100)}${C_RESET}`;
  } else if (done) {
    line2 = `${C_OK}全部完成${C_RESET}${last.pkg ? `${C_DIM}：${last.pkg} 100%${C_RESET}` : ""}${tail}`;
  } else if (isWaitPhase(curName, detail)) {
    // 等 npm 生效 / 等浏览器授权：本来就慢，报「等了多久」比报「正在」有用。
    // 阶段名本身已带「等待」时不再叠一层（否则「等待 等待 npm 生效 00:30」）。
    const waitLabel = trunc(curLabel.replace(/^(等待|等)\s*/, "") || curLabel, 20);
    line2 = `${C_WARN}等待 ${clock(idleSec)}${C_RESET} ${C_DIM}· ${waitLabel}${C_RESET}${tail}`;
  } else if (idleSec * 1000 > idleLimitMs(curName)) {
    line2 = `${C_WARN}已等待 ${clock(idleSec)}${C_RESET} ${C_DIM}· 停在「${trunc(curLabel, 16)}」${C_RESET}${tail}`;
  } else {
    line2 = `${C_DIM}正在：${C_RESET}${trunc(curLabel, 20)}${tail}`;
  }

  // 第三行：多包时轮播单包进度；单包时按宽度自适应排阶段缩写
  const multi = new Set(events.map((e) => e.pkg).filter(Boolean)).size > 1;
  const line3 = multi
    ? rotateLine(events, rot)
    : fitStages(phases, Math.max(60, barWidth * 3 + 20));
  return [line1, line2, line3];
}

/**
 * 阶段行排版：优先显示**最近几个**阶段，再按宽度选标签详细度。
 *
 * 旧版想一次显示全部阶段，结果一多就必然退化：一次发布有 12 个阶段，
 * 完整标签要 130+ 列，自适应逻辑一路退到「只留符号」，屏幕上剩下 12 个裸 ✓——
 * 等于什么都没说。现在改成先限定数量（最多 6 个、至少 3 个），再决定详细度。
 */
function fitStages(phases: Phase[], maxWidth: number): string {
  const sep = `${C_DIM}  ${C_RESET}`;
  const build = (list: Phase[], mode: "full" | "short") =>
    list.map((p) => {
      const text = `${icon(p.level)}${mode === "full" ? cn(p.label) : compactLabel(cn(p.label))}`;
      return paint(text, levelColor(p.level));
    });
  const widthOf = (parts: string[]) =>
    parts.reduce((a, x) => a + visWidth(x), 0) + 2 * Math.max(0, parts.length - 1);

  // 阶段太多时只保留最近的：用户关心「现在在哪、前面过了哪些」
  for (const mode of ["full", "short"] as const) {
    for (let keep = Math.min(6, phases.length); keep >= 3; keep--) {
      const tail = phases.slice(-keep);
      const parts = build(tail, mode);
      if (widthOf(parts) <= maxWidth) {
        const dropped = phases.length - keep;
        return (dropped > 0 ? `${C_DIM}…${C_RESET}${sep}` : "") + parts.join(sep);
      }
    }
  }
  // 实在放不下（极窄终端）：退成最近 3 个的符号，至少还能看出完成/失败
  return build(phases.slice(-3), "short")
    .map((x) => x.replace(/[^\x00-\x7f\u4e00-\u9fff…]/g, ""))
    .join(sep);
}

/** `pi-release-20261208-192600-db-ssh-feishu.ndjson` → `db、ssh、feishu`；老的 `<pkg>-release-<ver>` → `<pkg> <ver>` */
function titleOf(path: string): string {
  const name = path.split("/").pop()!.replace(/\.ndjson$/, "");
  const many = /^pi-release-\d{8}-\d{3,6}-(.+)$/.exec(name);
  if (many) return many[1].split("-").join("、");
  return name.replace(/^(.+)-release-(.+)$/, "$1 $2");
}

function statusOf(events: Event[]): string {
  if (events.some((e) => e.level === "fail")) return "失败";
  return (events[events.length - 1]?.pct ?? 0) >= 100 ? "完成" : "进行中";
}

/** 卡片版（贴进会话用，中文，和面板同源） */
export function renderCard(events: Event[], title: string, width = 72): string {
  if (events.length === 0) return `还没有进度：${title}`;
  const last = events[events.length - 1];
  const phases = foldPhases(events);
  const inner = width - 4;
  const status = statusOf(events);
  const failed = events.some((e) => e.level === "fail");
  const barLen = Math.max(10, inner - 12);
  const filled = Math.round((barLen * Math.min(100, last.pct)) / 100);
  const bar = paintBar(filled, barLen, last.pct, failed);
  const pad = (s: string) => s + " ".repeat(Math.max(0, inner - visWidth(s)));
  const line = (s: string) => `│ ${pad(trunc(s, inner))} │`;
  const head = `─ 发布 ${title} `;
  const top = "┌" + head + "─".repeat(Math.max(0, width - 2 - visWidth(head) - 7)) + ` ${String(last.pct).padStart(3)}% ─┐`;
  const tail = ` 已用 ${last.elapsed} `;
  const rows = phases.map((p) => {
    const label = p.pkg ? `${p.pkg}：${p.label}` : p.label;
    // 先把纯文本截好、补好边，再上色——顺序反了 visWidth 会把转义序列算进宽度。
    // replace 的旧值必须用**截断后**的 shown，用未截断的 head 匹配不上（会漏色）。
    const head = `${icon(p.level)} ${String(p.pct).padStart(3)}%  ${label}${p.detail ? ` — ${p.detail}` : ""}`;
    const shown = trunc(head, inner);
    return `│ ${pad(shown)} │`.replace(shown, paint(shown, levelColor(p.level)));
  });
  return [
    top,
    line(`${bar}  ${status}`).replace(status, paint(status, failed ? C_FAIL : status === "完成" ? C_OK : C_DIM)),
    "│ " + " ".repeat(inner) + " │",
    ...rows.slice(-8),
    "└" + "─".repeat(Math.max(0, width - 2 - tail.length)) + tail + "─┘",
  ].join("\n");
}

function P_notice(msg: string): void {
  try {
    process.stderr.write(`[release-widget] ${msg}\n`);
  } catch {}
}

export default function piReleaseWidget(pi: ExtensionAPI): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let tracked: string | undefined;
  let mode: "idle" | "active" = "idle";
  let mySessionId: string | undefined;
  let explicitPath = false;   // 用户用 env / 命令显式指定文件时不按会话过滤
  let clearedAt: number | undefined;
  let ctxRef: any;

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };

  const clear = () => {
    stop();
    mode = "idle";
    clearedAt = undefined;
    try {
      // 两个通道都要清：pi-web 里 widget 面板和状态栏是两条独立显示
      ctxRef?.ui?.setWidget?.(WIDGET_KEY, undefined);
      ctxRef?.ui?.setStatus?.(STATUS_KEY, undefined);
    } catch {}
  };

  const tick = () => {
    // 任何渲染/解析异常都不能弄死定时器（否则面板静默消失，正是「进度不显示」的一个成因）
    try {
      tickOnce();
    } catch (e) {
      if (!warnedCrash) {
        warnedCrash = true;
        P_notice(`渲染进度失败（已忽略）：${(e as Error)?.message ?? e}`);
      }
    }
  };

  const tickOnce = () => {
    if (!ctxRef) return;
    const pinned = process.env.PI_RELEASE_PROGRESS;
    let path = pinned;
    if (!path) {
      // 多会话并发时，各发各的包：只挑「本会话发起」的那份，且取其中最新的
      const files = listProgressFiles();
      const mine = files.find((f) => {
        const owner = sessionOfFile(f.path);
        if (!owner.has) return true;              // 老格式：无从判断，兼容显示
        return Boolean(owner.id) && owner.id === mySessionId;
      });
      path = mine?.path;
    }
    if (!path) {
      // ⚠ 这里只清面板，**不能停定时器**：会话启动时往往还没开始发布，
      // 停了就再也不会发现之后出现的进度文件（widget 永远不显示）。
      tracked = undefined;
      if (mode !== "idle") {
        mode = "idle";
        try {
          ctxRef.ui?.setWidget?.(WIDGET_KEY, undefined);
          ctxRef.ui?.setStatus?.(STATUS_KEY, undefined);
        } catch {}
      }
      return;
    }
    if (tracked !== path) {
      if (tracked) P_notice(`进度文件切换到 ${path.split("/").pop()}`);
      tracked = path;
    }
    const events = readEvents(path);
    if (events.length === 0) return;

    // 只给「发起发布的那个会话」显示：全局扩展在每个会话都会 tick，
    // 不筛的话所有会话底部都会挂一条进度（用户实际遇到过）。
    const owner = ownerSession(events);
    const notMine = owner.has && (!owner.id || (mySessionId && owner.id !== mySessionId));
    if (notMine && !explicitPath) {
      if (mode !== "idle") {
        mode = "idle";
        try {
          ctxRef?.ui?.setWidget?.(WIDGET_KEY, undefined);
          ctxRef?.ui?.setStatus?.(STATUS_KEY, undefined);
        } catch {}
      }
      tracked = undefined;
      if (!warnedForeign) {
        warnedForeign = true;
        P_notice(`该进度属于会话 ${owner.id ?? "(终端)"}，本会话不显示（想看可 /release-progress <path>）`);
      }
      return;
    }
    const last0 = events[events.length - 1];
    const ended = last0.pct >= 100 || events.some((e) => e.level === "fail");
    if (ended && !pinned) {
      // 会话启动时遇到「早就发完」的旧记录就别挂面板；同一次发布里仍留 CLEAR_AFTER_DONE_MS 给人看
      let age = Number.POSITIVE_INFINITY;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {}
      if (mode === "idle" && age > DONE_HIDE_AFTER_MS) {
        return;
      }
    }
    const title = titleOf(path);
    const nowRot = Date.now();
    if (nowRot - lastRot > 3000) {
      lastRot = nowRot;
      rot += 1;
    }
    // 1s 刷新一次：`已等待` 与 `等待 npm 源 00:37` 这类计时需要走动
    const lines = renderWidget(events, title, 22, rot, Date.now());
    if (!lines) return;
    const last = events[events.length - 1];
    if (last.pct >= 100 || events.some((e) => e.level === "fail")) {
      // 结束后留一分钟给人看，然后收掉
      clearedAt ??= Date.now();
      if (Date.now() - clearedAt > CLEAR_AFTER_DONE_MS) {
        clear();
        return;
      }
    } else {
      clearedAt = undefined;
    }
    try {
      ctxRef.ui?.setWidget?.(WIDGET_KEY, lines, { placement: "aboveEditor" });
      // 双通道：widget 在 pi-web 里可能默认折叠，状态栏这行保证至少能看到百分比如
      const st = statusOf(events);
      const phaseLabel = shortPhase(last.phase ?? "");
      const text = `${last.pct}% ${st}${phaseLabel && phaseLabel !== st ? ` · ${phaseLabel}` : ""}`;
      // 状态栏也上色：pi-web 里 widget 可能被折起来，这一行是唯一的常驻可见信息。
      // 先拼纯文本再按**可见宽度**截（不能直接 slice，会把 ANSI 转义序列切一半）。
      const stColor = st === "失败" ? C_FAIL : st === "完成" ? C_OK : C_DIM;
      const plain = `${String(last.pct).padStart(3)}% ${st}${phaseLabel && phaseLabel !== st ? ` · ${phaseLabel}` : ""}`;
      const statusLine = paint(trunc(plain, 60), stColor);
      ctxRef.ui?.setStatus?.(STATUS_KEY, statusLine);
    } catch {
      // 宿主没有 widget/status 能力（如 --print）：静默跳过
    }
    mode = "active";
    // 跟踪到文件后提到 1s 刷新；空闲时降回 5s，别每秒扫 /tmp
    const want = 1000;
    if (intervalMs !== want) restartTimer(want);
  };

  let intervalMs = 5000;
  const restartTimer = (ms: number) => {
    intervalMs = ms;
    if (timer) clearInterval(timer);
    timer = setInterval(tick, ms);
    timer.unref?.();
  };

  const selfMtime = (() => {
    try {
      return SELF_PATH ? statSync(SELF_PATH).mtimeMs : 0;
    } catch {
      return 0;
    }
  })();
  let warnedStale = false;
  let warnedForeign = false;
  let warnedCrash = false;
  let rot = 0;
  let lastRot = 0;

  pi.on("session_start", async (_event, ctx: any) => {
    // 扩展文件被改过（我在开发它）：提醒一次，让用户自己决定要不要 reload
    try {
      if (SELF_PATH && selfMtime && statSync(SELF_PATH).mtimeMs > selfMtime + 1 && !warnedStale) {
        warnedStale = true;
        ctx?.ui?.notify?.("发布面板代码已更新：运行 /release-progress reload（或手动 /reload）生效", "info");
      }
    } catch {}
    ctxRef = ctx;
    mySessionId = ctx?.sessionManager?.getSessionId?.();
    explicitPath = Boolean(process.env.PI_RELEASE_PROGRESS);
    stop();
    // 只在有 UI 的宿主里挂面板（TUI / pi-web 都算；print/json 模式没有 ui）
    if (!ctx?.ui?.setWidget) return;
    restartTimer(5000);
    tick();
  });

  pi.on("session_shutdown", async () => {
    clear();
    ctxRef = undefined;
  });

  pi.registerCommand("release-progress", {
    description: "发布进度：贴卡片 / off 关闭面板 / reload 重载扩展 / <path> 指定 ndjson",
    handler: async (args: string, ctx: any) => {
      const arg = (args ?? "").trim();
      if (arg === "reload") {
        // /reload 只有命令上下文能做（pi 的 CLI 没有 reload 子命令，shell 触发不了）
        const reload = (ctx as any)?.reload ?? (ctx as any)?.actions?.reload;
        if (typeof reload !== "function") return void ctx.ui.notify("当前宿主不支持在命令里 reload，请手动 /reload", "warning");
        clear();
        await reload.call(ctx);
        return;
      }
      if (arg === "off") {
        tracked = undefined;
        explicitPath = false;
        clear();
        ctx.ui.notify("已关闭发布进度面板", "info");
        return;
      }
      if (arg) {
        if (!existsSync(arg)) return void ctx.ui.notify(`文件不存在：${arg}`, "error");
        tracked = arg;
        ctxRef = ctx;
        mySessionId = ctx?.sessionManager?.getSessionId?.() ?? mySessionId;
        explicitPath = true;   // 手动指定 = 明确要看，跳过会话过滤
        tick();
        return void ctx.ui.notify(`开始跟踪：${arg}`, "info");
      }
      const path = tracked ?? process.env.PI_RELEASE_PROGRESS ?? findProgressFile();
      if (!path) return void ctx.ui.notify("没找到进度文件（发布时 release.py 会写 /tmp/<pkg>-release-<ver>.ndjson）", "info");
      const events = readEvents(path);
      const title = path.split("/").pop()!.replace(/^(.+)-release-(.+)\.ndjson$/, "$1 $2");
      ctx.ui.notify(renderCard(events, title), events.some((e) => e.level === "fail") ? "error" : "info");
    },
  });
}
