#!/usr/bin/env python3
"""
把 release.py 的 NDJSON 进度渲染成一张「卡片」（等宽、可粘到 pi 会话 / 飞书 / PR 评论）。

    scripts/release-card.py /tmp/feishu-release-0.1.100.ndjson
    scripts/release-card.py --watch /tmp/feishu-release-0.1.100.ndjson   # 边跑边刷

卡片长这样：

    ┌─ 发布 @nsyan/feishu 0.1.100 ───────────────────────────── 78% ─┐
    │ ████████████████████████████░░░░░░░░░  发布中                 │
    │                                                               │
    │ ✓  8%  版本计算        0.1.3 → 0.1.100（基线对齐）            │
    │ ✓ 14%  类型检查        通过                                   │
    │ ✓ 54%  单测            231 条通过                             │
    │ ▸ 78%  npm publish     已受理（202 Accepted）                 │
    │ … 80%  等 registry     源站 ✓ / 公开 …（第 3 次探测）          │
    └────────────────────────────────────────────────── 用时 00:41 ─┘
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

BAR_WIDTH = 38
PHASE_ICON = {"info": "…", "ok": "✓", "warn": "!", "fail": "✗"}


def load(path: str) -> list[dict]:
    events: list[dict] = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    except FileNotFoundError:
        return []
    return events


def visible_width(s: str) -> int:
    # 粗略：CJK/全角按 2 列
    w = 0
    for ch in s:
        w += 2 if "\u4e00" <= ch <= "\u9fff" or "\u3000" <= ch <= "\u303f" or "\uff00" <= ch <= "\uff60" else 1
    return w


def pad(s: str, width: int) -> str:
    return s + " " * max(0, width - visible_width(s))


def truncate(s: str, width: int) -> str:
    out = ""
    w = 0
    for ch in s:
        cw = 2 if "\u4e00" <= ch <= "\u9fff" else 1
        if w + cw > width:
            return out + "…"
        out += ch
        w += cw
    return out


def render(events: list[dict], title: str, width: int = 76) -> str:
    if not events:
        return "（还没有进度事件）"
    inner = width - 4
    last = events[-1]
    pct, elapsed = last.get("pct", 0), last.get("elapsed", "00:00")
    failed = any(e.get("level") == "fail" for e in events)
    done = pct >= 100 and not failed
    status = "失败" if failed else "完成" if done else "发布中"

    # 以 `▸` 行切阶段，每个阶段挂上它最后一条关键明细
    phases: list[dict] = []
    for e in events:
        msg = e.get("msg", "")
        if e.get("indent", 0) == 0 and msg.startswith("▸"):
            phases.append({"pct": e.get("pct", 0), "name": msg.lstrip("▸ ").strip(), "level": "info", "detail": ""})
            continue
        if not phases:
            continue
        if e.get("level") in ("ok", "warn", "fail") or "探测" in msg:
            # 同一阶段：首个 ok 保留（「231 条通过」比后面的「README 用例数」有用），
            # 但 warn/fail 与探测进度要覆盖，卡片要能反映当前状态
            keep = phases[-1]["detail"] and phases[-1]["level"] == "ok" and e.get("level") == "ok" and "探测" not in msg
            if not keep:
                phases[-1].update(level=e.get("level", "info"), detail=msg.lstrip("✓!✗… ").strip(), pkgPct=e.get("pkgPct", e.get("pct")))

    bar_len = max(10, inner - 12)          # 留出「完成/发布中」和空格
    filled = int(bar_len * min(100, pct) / 100)
    bar = "█" * filled + "░" * (bar_len - filled)

    def line(text: str) -> str:
        return "│ " + pad(truncate(text, inner), inner) + " │"

    head = f"─ 发布 {title} "
    top = "┌" + head + "─" * max(0, width - 2 - visible_width(head) - len(f" {pct:3d}% ─┐")) + f" {pct:3d}% ─┐"
    tail = f" 用时 {elapsed} "
    bottom = "└" + "─" * max(0, width - 2 - len(tail)) + tail + "─┘"

    def short_name(name: str) -> str:
        # 阶段名去掉「（当前 0.1.100）」和包名/版本，只留动作
        name = re.sub(r"（.*?）$", "", name)
        name = name.split(" → ")[0].replace(" @nsyan/feishu", "").replace("@nsyan/feishu@", "")
        name = re.sub(r"@?\d+\.\d+\.\d+$", "", name).strip()
        return name.strip()

    multi = len({e.get("pkg") for e in events if e.get("pkg")}) > 1
    out = [top, line(f"{bar}  {status}"), "│ " + " " * inner + " │"]
    for ph in phases[-8:]:
        icon = PHASE_ICON.get(ph["level"], "…")
        name = truncate(short_name(ph["name"]), 20)
        if multi and ph.get("pkg"):
            name = f"{ph['pkg']}:{name}"
        detail = ph["detail"] or short_name(ph["name"])
        pkg_pct = ph.get("pkgPct", ph["pct"])
        out.append(line(f"{icon} {pkg_pct:3d}%  {pad(name, 20)} {truncate(detail, inner - 28)}"))
    out.append(bottom)
    return "\n".join(out)


def main() -> None:
    ap = argparse.ArgumentParser(description="把 release.py 的 NDJSON 进度渲染成卡片")
    ap.add_argument("path")
    ap.add_argument("--title", help="卡片标题（默认从路径推断）")
    ap.add_argument("--width", type=int, default=74)
    ap.add_argument("--watch", action="store_true", help="持续刷新（Ctrl-C 退出）")
    args = ap.parse_args()

    title = args.title or os.path.basename(args.path).replace("release-", "").replace(".ndjson", "")
    try:
        while True:
            events = load(args.path)
            out = render(events, title, args.width)
            if args.watch:
                sys.stdout.write("\033[H\033[2J")  # 清屏重绘
            print(out, flush=True)
            if not args.watch:
                return
            if events and (events[-1].get("pct", 0) >= 100 or any(e.get("level") == "fail" for e in events)):
                return
            time.sleep(1)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
