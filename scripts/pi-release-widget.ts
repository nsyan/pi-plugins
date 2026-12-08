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
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WIDGET_KEY = "release-progress";
const TMP = "/tmp";
const STALE_MS = 15 * 60 * 1000; // 15 分钟前的进度文件不再跟踪
const CLEAR_AFTER_DONE_MS = 60_000;

interface Event {
  ts: number;
  elapsed: string;
  pct: number;
  phase: string;
  level: "info" | "ok" | "warn" | "fail";
  indent: number;
  msg: string;
}

/** 最近更新过的进度文件（release.py 写 /tmp/<pkg>-release-<ver>.ndjson） */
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

function visWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    w += cp >= 0x2e80 && cp <= 0xa4cf ? 2 : 1;
  }
  return w;
}

/** 截断到指定显示宽度，超出补省略号（不切半个汉字） */
function trunc(s: string, width: number): string {
  if (visWidth(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = visWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

/** 阶段名归一化成短标签：`更新本机 pi 插件 → @nsyan/feishu@0.1.100` → `pi 插件` */
function shortPhase(name: string): string {
  const n = name.replace(/（.*?）$/, "").replace(/@nsyan\/[\w-]+@?[\d.]*/g, "").trim();
  const map: [RegExp, string][] = [
    [/^发布/, "发布"],
    [/^版本/, "版本"],
    [/^同步/, "文件"],
    [/^类型/, "类型"],
    [/^单测/, "单测"],
    [/^npm publish/, "publish"],
    [/^等 registry/, "registry"],
    [/^更新本机/, "pi"],
    [/^完成/, "完成"],
  ];
  for (const [re, label] of map) if (re.test(n)) return label;
  return trunc(n.split(/\s|→/)[0], 8);
}

interface Phase {
  name: string;
  label: string;
  pct: number;
  level: "pending" | "ok" | "warn" | "fail";
  detail: string;
}

/** 把事件流折叠成「阶段 → 状态 + 明细」（同一阶段取最后一条关键明细） */
export function foldPhases(events: Event[]): Phase[] {
  const phases: Phase[] = [];
  for (const e of events) {
    const msg = e.msg ?? "";
    if (e.indent === 0 && msg.startsWith("▸")) {
      const name = msg.replace(/^▸\s*/, "");
      phases.push({ name, label: shortPhase(name), pct: e.pct, level: "pending", detail: "" });
      continue;
    }
    const cur = phases[phases.length - 1];
    if (!cur) continue;
    if (e.level === "fail") cur.level = "fail";
    else if (e.level === "warn" && cur.level !== "fail") cur.level = "warn";
    else if (e.level === "ok" && cur.level === "pending") cur.level = "ok";
    if (e.level === "ok" || e.level === "warn" || e.level === "fail") {
      const detail = msg.replace(/^[✓!✗…]\s*/, "").trim();
      const keep = cur.detail && e.level === "ok"; // 首个 ok 明细优先
      if (!keep && detail) cur.detail = detail;
    }
  }
  return phases;
}

function icon(level: string): string {
  return level === "ok" ? "✓" : level === "fail" ? "✗" : level === "warn" ? "!" : "…";
}

/**
 * 3 行面板（pi-web 的 widget 默认只展开 3 行，所以刻意做成 3 行）：
 *   1. 标题 + 进度条 + 百分比 + 状态 + 用时
 *   2. 当前节点 + 明细
 *   3. 各阶段缩写：✓版本 ✓类型 ✓单测 !publish ✓registry ✓pi
 * 纯文本、无 ANSI：TUI 直接显示，pi-web 走 ansi_up 也不会出错。
 */
export function renderWidget(events: Event[], title: string, barWidth = 22): string[] | undefined {
  if (events.length === 0) return undefined;
  const last = events[events.length - 1];
  const failed = events.some((e) => e.level === "fail");
  const done = last.pct >= 100 && !failed;
  const status = failed ? "失败" : done ? "完成" : "发布中";
  const filled = Math.round((barWidth * Math.min(100, last.pct)) / 100);
  const bar = "█".repeat(filled) + "░".repeat(Math.max(0, barWidth - filled));
  const phases = foldPhases(events);
  const cur = phases[phases.length - 1];

  const line1 = trunc(`发布 ${title}  ${bar} ${String(last.pct).padStart(3)}%  ${status} · ${last.elapsed}`, 100);
  const line2 = done
    ? `✓ 完成 · PUBLISHED ${title.split(" ").slice(-1)[0]}`
    : trunc(`${icon(failed ? "fail" : cur?.level ?? "pending")} ${cur?.label ?? ""}${cur?.detail ? ` — ${cur.detail}` : ""}`, 100);
  const trailPhases = phases.slice(1).filter((p) => p.label !== "完成");
  const line3 = trunc(trailPhases.map((p) => `${icon(p.level)}${p.label}`).join("  "), 100);
  return [line1, line2, line3];
}

/** 卡片版（贴到会话里用） */
export function renderCard(events: Event[], title: string, width = 72): string {
  if (events.length === 0) return `（还没有进度：${title}）`;
  const last = events[events.length - 1];
  const inner = width - 4;
  const failed = events.some((e) => e.level === "fail");
  const done = last.pct >= 100 && !failed;
  const status = failed ? "失败" : done ? "完成" : "发布中";
  const barLen = Math.max(10, inner - 12);
  const filled = Math.round((barLen * Math.min(100, last.pct)) / 100);
  const bar = "█".repeat(filled) + "░".repeat(barLen - filled);

  const padTo = (s: string, w: number) => s + " ".repeat(Math.max(0, w - visWidth(s)));
  const pad = (s: string) => padTo(s, inner);
  const line = (s: string) => `│ ${pad(trunc(s, inner))} │`;
  const head = `─ 发布 ${title} `;
  const top = "┌" + head + "─".repeat(Math.max(0, width - 2 - visWidth(head) - 7)) + ` ${String(last.pct).padStart(3)}% ─┐`;
  const tail = ` 用时 ${last.elapsed} `;
  const rows = foldPhases(events).map(
    (p) => `${icon(p.level)} ${String(p.pct).padStart(3)}%  ${padTo(p.label, 8)} ${p.detail || p.name}`,
  );
  return [
    top,
    line(`${bar}  ${status}`),
    "│ " + " ".repeat(inner) + " │",
    ...rows.slice(-8).map(line),
    "└" + "─".repeat(Math.max(0, width - 2 - tail.length)) + tail + "─┘",
  ].join("\n");
}

export default function piReleaseWidget(pi: ExtensionAPI): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let tracked: string | undefined;
  let clearedAt: number | undefined;
  let ctxRef: any;

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };

  const clear = () => {
    stop();
    try {
      ctxRef?.ui?.setWidget?.(WIDGET_KEY, undefined);
    } catch {}
  };

  const tick = () => {
    if (!ctxRef) return;
    const path = tracked ?? process.env.PI_RELEASE_PROGRESS ?? findProgressFile();
    if (!path) {
      if (tracked || timer) clear();
      tracked = undefined;
      return;
    }
    tracked = path;
    const events = readEvents(path);
    if (events.length === 0) return;
    const title = path.split("/").pop()!.replace(/^(.+)-release-(.+)\.ndjson$/, "$1 $2");
    const lines = renderWidget(events, title);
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
    } catch {
      // 宿主没有 widget 能力（如 --print）：静默跳过
    }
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

  pi.on("session_start", async (_event, ctx: any) => {
    ctxRef = ctx;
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
    description: "发布进度：把当前进度贴成卡片；off 关闭面板；<path> 指定 ndjson",
    handler: async (args: string, ctx: any) => {
      const arg = (args ?? "").trim();
      if (arg === "off") {
        tracked = undefined;
        clear();
        ctx.ui.notify("已关闭发布进度面板", "info");
        return;
      }
      if (arg) {
        if (!existsSync(arg)) return void ctx.ui.notify(`文件不存在：${arg}`, "error");
        tracked = arg;
        ctxRef = ctx;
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
