#!/usr/bin/env python3
"""
一键发布 @nsyan/{db,ssh,feishu}（本地 dev 工具，只依赖 python3 标准库）。

进度是给**人**看的：每个节点一行 `[ 42%] ▸ 单测 231 条`，实时 flush（不用 \\r 覆盖，
这样在 pi 会话的 bash 输出、CI 日志、`tail -f` 里都能按行看到）。
同时把同样的行写进 `/tmp/<pkg>-release-<ver>.log`，在 pi 里可以另开一个终端 `tail -f` 它。

用法：
    scripts/release.py feishu --dry-run       # 只看计划，不改文件不发布
    scripts/release.py feishu --verify        # 验证发布链路（tsc + 单测 + pack + publish --dry-run）
                                              #   **不改版本号、不写 CHANGELOG、不真发**
    scripts/release.py feishu                 # 真发（bump → 测试 → publish → 等生效 → pi install）
    scripts/release.py db --version 1.3.101   # 指定版本/重入
    scripts/release.py ssh --no-install       # 发完不动本机 pi 插件
    scripts/release.py feishu --otp 123456    # 用 TOTP 而不是网页授权

为什么有 --verify（血泪教训）：
    以前验证发布脚本的改动，是「真的用正式版本号发一次」。结果 feishu 的
    0.1.101 ~ 0.1.108 连续 8 个版本包内容和上一版**完全相同**，db 1.3.101/1.3.102、
    ssh 0.1.100 同理。用户看到一串内容相同的版本号，根本分不清哪个真修了东西，
    而 npm 上的版本发出去就删不掉。
    → 验证链路请用 --verify；同时脚本现在会**拒绝包代码无改动的发布**
      （src/ index.ts bin/ 相对 HEAD 没变就报错，除非显式 --force-same-code）。

版本规则（AGENTS.md §1，脚本强制执行）：
    第三段是 **三位整数计数器**（100–999，不带前导零；`0.1.003` 不是合法 semver，npm 会拒）。
    · 第三段 < 100：一次性基线对齐到 100，之后严格 +1（`0.1.325 → 0.1.326`）
    · 到 999 后回卷：`minor + 1`、第三段回 100

进度分配（总和 100%）：
     0– 5  环境/分支检查          5–14  版本计算与三处文件同步
    14–30  tsc                     30–55  单测（按 TAP 完成数实时推进）
    55–80  npm publish（含浏览器授权等待）  80–94  等 registry 生效（源站 → CDN）
    94–100 pi install
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pty
import re
import select
import shutil
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REGISTRY = "https://registry.npmjs.org"
PACKAGES = {
    "db": {"dir": "packages/db", "name": "@nsyan/db"},
    "ssh": {"dir": "packages/ssh", "name": "@nsyan/ssh"},
    "feishu": {"dir": "packages/feishu", "name": "@nsyan/feishu"},
}

PATCH_MIN, PATCH_MAX = 100, 999

C_RESET, C_DIM, C_BOLD = "\033[0m", "\033[2m", "\033[1m"
C_RED, C_GREEN, C_YELLOW, C_CYAN = "\033[31m", "\033[32m", "\033[33m", "\033[36m"
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07")
SPIN_RE = re.compile(r"^[\u2800-\u28ff\s]+")

T0 = time.time()

# 发起发布的那个 pi 会话（pi 会给 bash 工具注入 PI_SESSION_ID）。
# 扩展据此只在该会话显示进度面板，别的会话不打扰。
SESSION_ID = os.environ.get("PI_SESSION_ID", "")


def elapsed() -> str:
    s = time.time() - T0
    return f"{int(s // 60):02d}:{int(s % 60):02d}"


# ---------------------------------------------------------------- 进度输出


class Progress:
    """单行一事件的进度输出（不覆盖、不刷屏），同一份写进日志文件。"""

    def __init__(self) -> None:
        self.pct = 0
        self.base = 0.0          # 当前包在总进度里的起点
        self.span = 100.0        # 当前包占的宽度（多包时平分）
        self.pkg: str | None = None
        self.log_path: str | None = None
        self._log = None
        self._json = None
        self.phase_name = "start"
        self.json_path: str | None = None

    def open_log(self, path: str) -> None:
        self.log_path = path
        try:
            self._log = open(path, "w", buffering=1, encoding="utf-8")
        except OSError:
            self._log = None

    def rename_logs(self, log_path: str, json_path: str) -> None:
        """版本号算出来后，把日志/NDJSON 改名到最终版本，避免「0.1.101 的进度写进 0.1.100 的文件」。"""
        for attr, new_path in (("_log", log_path), ("_json", json_path)):
            handle = getattr(self, attr)
            old_path = self.log_path if attr == "_log" else self.json_path
            if handle:
                handle.close()
            if old_path and old_path != new_path:
                try:
                    if os.path.exists(old_path):
                        with open(old_path, encoding="utf-8") as src, open(new_path, "a", encoding="utf-8") as dst:
                            dst.write(src.read())
                        os.remove(old_path)
                except OSError:
                    pass
            try:
                setattr(self, attr, open(new_path, "a" if old_path else "w", buffering=1, encoding="utf-8"))
            except OSError:
                setattr(self, attr, None)
        self.log_path, self.json_path = log_path, json_path

    def open_json(self, path: str) -> None:
        self.json_path = path
        try:
            self._json = open(path, "w", buffering=1, encoding="utf-8")
        except OSError:
            self._json = None

    def close(self) -> None:
        for h in (self._log, self._json):
            if h:
                h.close()
        self._log = None
        self._json = None

    def begin_pkg(self, pkg: str, base: float, span: float) -> None:
        self.pkg = pkg
        self.base = base
        self.span = span

    def end_pkg(self) -> None:
        self.pct = max(self.pct, min(100, int(self.base + self.span)))
        self.pkg = None
        self.base = 0.0
        self.span = 100.0

    def at(self, rel: float) -> "Progress":
        """rel 是「当前包内」的 0–100，按窗口映射成总进度；只前进不后退。"""
        abs_pct = self.base + self.span * max(0.0, min(100.0, rel)) / 100.0
        self.pct = max(self.pct, min(100, int(round(abs_pct))))
        return self

    def line(self, msg: str = "", *, indent: int = 0, color: str = "") -> None:
        prefix = f"[{self.pct:3d}%]"
        body = ("  " * indent) + msg
        print(f"{C_DIM}{prefix}{C_RESET} {color}{body}{C_RESET if color else ''}", flush=True)
        if self._log:
            self._log.write(f"{time.strftime('%H:%M:%S')} {prefix} {body}\n")
        if self._json:
            event = {
                "ts": time.time(),
                "elapsed": elapsed(),
                "pct": self.pct,
                "pkgPct": int(round((self.pct - self.base) / self.span * 100)) if self.span else self.pct,
                "phase": self.phase_name,
                "pkg": self.pkg,
                "level": "fail" if color == C_RED else "ok" if color == C_GREEN else "warn" if color == C_YELLOW else "info",
                "indent": indent,
                "msg": msg,
                "session": SESSION_ID,
            }
            self._json.write(json.dumps(event, ensure_ascii=False) + "\n")

    def phase(self, pct: float, msg: str) -> None:
        self.at(pct)
        self.phase_name = msg
        say("")
        self.line(f"▸ {msg}", color=C_BOLD)

    def ok(self, msg: str) -> None:
        self.line(f"✓ {msg}", indent=1, color=C_GREEN)

    def info(self, msg: str) -> None:
        self.line(msg, indent=1, color=C_DIM)

    def warn(self, msg: str) -> None:
        self.line(f"! {msg}", indent=1, color=C_YELLOW)

    def fail(self, msg: str) -> None:
        self.at(self.pct)
        say("")
        self.line(f"✗ {msg}", color=C_RED)


P = Progress()


def say(msg: str = "") -> None:
    print(msg, flush=True)


def die(msg: str):
    P.fail(msg)
    sys.exit(1)


# ---------------------------------------------------------------- 版本规则


def parse_version(v: str) -> tuple[int, int, int]:
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", v.strip())
    if not m:
        die(f"版本号不是 x.y.z：{v}")
    return int(m.group(1)), int(m.group(2)), int(m.group(3))


def check_version(v: str) -> tuple[int, int, int]:
    if re.search(r"\.0\d", v):
        die(f"{v} 不合法：第三段不能补零（npm/semver 会拒绝 `0.1.003`，并把它当成 0.1.3）")
    major, minor, patch = parse_version(v)
    if patch < PATCH_MIN:
        die(f"{v} 不合法：第三段必须是三位计数器（≥ {PATCH_MIN}）。基线对齐用脚本默认 bump。")
    if patch > PATCH_MAX:
        die(f"{v} 不合法：第三段最多三位（≤ {PATCH_MAX}）；到顶应 minor +1 回卷到 {PATCH_MIN}")
    return major, minor, patch


def next_version(current: str) -> tuple[str, str]:
    major, minor, patch = parse_version(current)
    if patch < PATCH_MIN:
        return f"{major}.{minor}.{PATCH_MIN}", f"基线对齐：{patch} → {PATCH_MIN}（一次性，之后严格 +1）"
    if patch < PATCH_MAX:
        return f"{major}.{minor}.{patch + 1}", f"三位计数器 +1：{patch} → {patch + 1}"
    return f"{major}.{minor + 1}.{PATCH_MIN}", f"到顶回卷：{major}.{minor}.{PATCH_MAX} → {major}.{minor + 1}.{PATCH_MIN}"


# ---------------------------------------------------------------- 进程 / 文件


def run_stream(
    cmd: list[str],
    cwd: str,
    env: dict | None = None,
    *,
    mode: str = "all",
    pct_from: float = 0,
    pct_to: float = 0,
    label: str = "",
) -> tuple[int, str]:
    """实时回显子进程输出。mode="summary" 时只回显关键行，并按 TAP 完成数推进百分比。"""
    merged = {**os.environ, **(env or {})}
    proc = subprocess.Popen(
        cmd, cwd=cwd, text=True, env=merged,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=1,
    )
    lines: list[str] = []
    total_out = 0
    started = time.time()
    last_tick = started        # 别在 0s 就报一行「运行中… 1 行」
    last_progress = 0.0
    tap_total: int | None = None
    tap_done = 0
    span = max(0.0, pct_to - pct_from)
    # TAP 的 `1..N` 计划行通常在最后才出现，所以跑的时候没有总数：
    # 用「已完成条数 + 时间」双轨推进百分比，保证进度条一直在动
    est_seconds = 20.0
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = ANSI_RE.sub("", raw).rstrip()
        lines.append(line)
        if not line.strip():
            continue
        total_out += 1
        m_total = re.match(r"^1\.\.(\d+)$", line.strip())
        if m_total:
            tap_total = int(m_total.group(1))
        if re.match(r"^(ok|not ok) \d+", line.strip()):
            tap_done += 1
            if span and tap_total:
                P.at(pct_from + span * (tap_done / tap_total))
            elif tap_done % 50 == 0:
                P.info(f"单测已完成 {tap_done} 条（总条数在收尾时才报）")
        important = line.startswith(("not ok", "# tests", "# pass", "# fail", "# cancelled", "# skipped", "error", "Error", "✗"))
        if mode == "all":
            P.info(f"│ {line}")
        elif important:
            P.info(f"│ {line}")
        now = time.time()
        if span and not tap_total:
            # 时间轨：20s 走完这一段，但最多到 pct_to-1，避免「假满格」
            P.at(pct_from + span * min(0.99, (now - started) / est_seconds))
        if now - last_tick > 5:
            last_tick = now
            if mode == "summary":
                if tap_total:
                    P.info(f"单测进行中 {tap_done}/{tap_total}（{tap_done * 100 // max(1, tap_total)}%），已 {now - started:.0f}s")
                else:
                    P.info(f"运行中… 已输出 {total_out} 行，{now - started:.0f}s")
            else:
                P.info(f"运行中… {now - started:.0f}s（已输出 {total_out} 行）")
    code = proc.wait()
    if label:
        P.info(f"{label}：退出码 {code}，用时 {time.time() - started:.1f}s")
    return code, "\n".join(lines)


def sh(cmd: list[str], cwd: str, *, check: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, cwd=cwd, text=True, capture_output=True)
    if check and proc.returncode != 0:
        die(f"命令失败（{proc.returncode}）：{' '.join(cmd)}\n{proc.stdout[-1500:]}\n{proc.stderr[-1500:]}")
    return proc


def read_json(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def read_text(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return f.read()


def write_text(path: str, text: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


class Edits:
    def __init__(self) -> None:
        self._backup: dict[str, str] = {}
        self.changed: list[str] = []

    def write(self, path: str, text: str) -> None:
        if path not in self._backup:
            self._backup[path] = read_text(path)
        if self._backup[path] == text:
            return
        write_text(path, text)
        if path not in self.changed:
            self.changed.append(path)

    def rollback(self) -> None:
        for path, text in self._backup.items():
            try:
                write_text(path, text)
            except OSError:
                pass
        self.changed.clear()


# ---------------------------------------------------------------- 文件同步


def pkg_code_changed(pkg_dir: str) -> tuple[bool, list[str]]:
    """包代码（src/ + index.ts + bin/）相对 HEAD 是否有改动。

    动机：历史上有 8 个版本（feishu 0.1.101~0.1.108）是「验证发布脚本」用的空版本，
    包内容和上一版完全相同。用户看到一串内容相同的版本号，根本分不清哪个真修了东西。
    这里从机制上堵住：代码没变就不许发（除非显式 --force-same-code）。

    返回 (是否变化, 变化文件列表)。未跟踪文件（??）也算变化——新文件当然是新代码。
    """
    rel = os.path.relpath(pkg_dir, REPO)
    paths = [f"{rel}/src", f"{rel}/index.ts", f"{rel}/bin"]
    try:
        out = sh(["git", "status", "--porcelain", "--", *paths], REPO).stdout
    except SystemExit:
        return True, []          # git 不可用时不阻塞发布
    changed = [l[3:].strip() for l in out.split("\n") if l.strip()]
    if changed:
        return True, changed
    # 工作区干净 → 再看相对上次 tag/HEAD 是否已有差异（已 commit 但未发版的情况）
    try:
        out2 = sh(["git", "diff", "--name-only", "HEAD~1", "HEAD", "--", *paths], REPO).stdout
    except SystemExit:
        return True, []
    committed = [l.strip() for l in out2.split("\n") if l.strip()]
    return bool(committed), committed


def changelog_body(repo: str, pkg: str, version: str) -> list[str]:
    """取 CHANGELOG 里某个版本段的正文行（用于判断是不是「验证版/空版本」）。"""
    path = os.path.join(repo, "CHANGELOG.md")
    lines = read_text(path).split("\n")
    head = f"## [{pkg} {version}]"
    try:
        start = next(i for i, l in enumerate(lines) if l.startswith(head))
    except StopIteration:
        return []
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("## [")), len(lines))
    return [l for l in lines[start + 1:end] if l.strip()]


def set_package_version(pkg_dir: str, version: str, edits: Edits, dry: bool) -> bool:
    path = os.path.join(pkg_dir, "package.json")
    data = read_json(path)
    old = data["version"]
    if old == version:
        P.info(f"package.json 已是 {version}，跳过")
        return False
    data["version"] = version
    if dry:
        P.info(f"[dry-run] package.json {old} → {version}")
        return False
    edits.write(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    P.ok(f"package.json {old} → {version}")
    return True


def update_changelog(repo: str, pkg: str, version: str, edits: Edits, dry: bool, allow_empty: bool) -> None:
    path = os.path.join(repo, "CHANGELOG.md")
    lines = read_text(path).split("\n")
    if any(l.startswith(f"## [{pkg} {version}]") for l in lines):
        P.info(f"CHANGELOG 已有 ## [{pkg} {version}]，跳过")
        return
    try:
        start = next(i for i, l in enumerate(lines) if l.strip() == "## [Unreleased]")
    except StopIteration:
        die("CHANGELOG.md 里找不到 '## [Unreleased]'")
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("## [")), len(lines))
    body = [l for l in lines[start + 1:end] if not l.strip().startswith(">")]
    while body and not body[0].strip():
        body.pop(0)
    while body and not body[-1].strip():
        body.pop()
    if not body:
        if not allow_empty:
            die("CHANGELOG 的 [Unreleased] 是空的：先把本次改动写进去（或用 --allow-empty）")
        P.warn("Unreleased 为空，按 --allow-empty 生成占位条目")
        body = ["- 本次发布未在 Unreleased 记录具体改动。"]
    today = dt.date.today().isoformat()
    region = ["## [Unreleased]", "", "> 暂无未发布改动。", "", f"## [{pkg} {version}] - {today}", "", *body, ""]
    out = "\n".join(lines[:start] + region + lines[end:])
    if dry:
        P.info(f"[dry-run] CHANGELOG：Unreleased → ## [{pkg} {version}] - {today}（正文 {len(body)} 行）")
        return
    edits.write(path, out)
    P.ok(f"CHANGELOG 新增 ## [{pkg} {version}] - {today}")


def update_root_readme(repo: str, pkg: str, old: str, new: str, edits: Edits, dry: bool) -> None:
    path = os.path.join(repo, "README.md")
    text = read_text(path)
    pattern = re.compile(rf"({re.escape(pkg)}\s*\*\*)(\d+\.\d+\.\d+)(\*\*)")
    if not pattern.search(text):
        P.warn(f"根 README 没找到「{pkg} **x.y.z**」，跳过版本号替换（需人工看一眼）")
        return
    replaced = pattern.sub(lambda m: f"{m.group(1)}{new}{m.group(3)}", text, count=1)
    if dry:
        P.info(f"[dry-run] README 当前版本行 {pkg} {old} → {new}")
        return
    edits.write(path, replaced)
    P.ok(f"README 当前版本行 {pkg} {old} → {new}（该版本要点描述仍需人工补一句）")


def update_readme_test_count(repo: str, pkg: str, count: int, edits: Edits, dry: bool) -> None:
    path = os.path.join(repo, "README.md")
    text = read_text(path)
    pattern = re.compile(rf"(pnpm --filter @nsyan/{re.escape(pkg)} test\s+#\s+)(\d+)(\s*项)")
    if not pattern.search(text):
        return
    replaced = pattern.sub(lambda m: f"{m.group(1)}{count}{m.group(3)}", text, count=1)
    if dry:
        P.info(f"[dry-run] README 用例数 → {count}")
        return
    edits.write(path, replaced)
    P.ok(f"README 用例数 → {count}")


# ---------------------------------------------------------------- 网络（curl 优先）


def _json_or_none(text: str) -> dict | None:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def http_json(url: str, timeout: float = 12.0) -> dict | None:
    """curl 优先：某些 Python 发行版没配 CA 根证书，urllib 会 CERTIFICATE_VERIFY_FAILED
    （本机 python3.12 就是），害得轮询永远看不到生效。"""
    if shutil.which("curl"):
        proc = subprocess.run(
            ["curl", "-sS", "--max-time", str(int(timeout)),
             "-H", "Accept: application/json", "-H", "Cache-Control: no-cache", url],
            capture_output=True, text=True,
        )
        if proc.returncode == 0:
            data = _json_or_none(proc.stdout)
            if data is not None:
                return data
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/json", "Cache-Control": "no-cache"})
        ctx = None
        try:
            import certifi  # 有就用
            ctx = ssl.create_default_context(cafile=certifi.where())
        except Exception:
            ctx = None
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            return _json_or_none(resp.read().decode("utf-8"))
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, ssl.SSLError, OSError):
        return None


# ---------------------------------------------------------------- 发布环节


def publish(pkg_dir: str, name: str, version: str, otp: str | None, dry: bool) -> None:
    P.phase(55, f"上传到 npm：{name}@{version}")
    # 脚本上面已经跑过 tsc + 单测（带进度），publish 再触发 prepublishOnly 等于重复跑一遍；
    # 手动发布时 package.json 里的 prepublishOnly 仍然生效，这道闸没丢。
    cmd = ["npm", "publish", "--registry", REGISTRY, "--ignore-scripts"]
    if otp:
        cmd.append(f"--otp={otp}")
    if dry:
        P.info(f"[dry-run] {' '.join(cmd)}")
        return

    master, slave = pty.openpty()
    proc = subprocess.Popen(
        cmd, cwd=pkg_dir, stdin=slave, stdout=slave, stderr=slave,
        env={**os.environ, "npm_config_registry": REGISTRY}, close_fds=True,
    )
    os.close(slave)

    out: list[str] = []
    tail = ""
    answered = False
    tty_buf = ""
    seen_bytes = 0
    last_output = time.time()
    last_beat = 0.0
    base_pct, top_pct = 55, 78
    while proc.poll() is None:
        r, _, _ = select.select([master], [], [], 0.5)
        now = time.time()
        if master not in r:
            if now - last_output > 8 and now - last_beat > 8:
                last_beat = now
                waiting = "浏览器确认" if ("auth/cli" in tty_buf or "authenticate" in tty_buf.lower()) else "npm 响应"
                P.at(min(top_pct, base_pct + int(now - T0) % 20))
                P.info(f"[{elapsed()}] 等待{waiting}中…（npm 已静默 {int(now - last_output)}s）")
            continue
        last_output = now
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        text = chunk.decode("utf-8", "replace")
        out.append(text)
        tty_buf += text
        seen_bytes += len(chunk)
        P.at(base_pct + min(top_pct - base_pct, seen_bytes / 200))  # 上传字节推进（粗略）
        for url in re.findall(r"https://www\.npmjs\.com/auth/cli/[\w-]+", text):
            # npm 常先撞 401 再自动重试成功；只在真的需要人时再打扰（这里给「如果卡住」的提示）
            P.line(f"npm 在走网页授权；若超过 60s 没有进展，请打开确认：{url}", indent=1, color=C_CYAN)
        if not answered and "press enter" in tty_buf.lower():
            answered = True
            os.write(master, b"\n")
            P.info("已自动按下 Enter（打开浏览器）")
            tty_buf = ""
        text = text.replace("\r", "\n")
        for line in (tail + text).split("\n")[:-1]:
            clean = SPIN_RE.sub("", ANSI_RE.sub("", line)).strip()
            # publish 阶段只回显「有用的」：错误/警告/授权/受理/结果行（其余是打包清单噪声）
            if not re.search(r"(error|warn|E4\d\d|Authenticate|Press ENTER|being processed|\+ @nsyan|PUBLISHED)", clean, re.I):
                continue
            P.info(f"│ {clean}")
        tail = (tail + text).split("\n")[-1]
    code = proc.wait()
    os.close(master)
    joined = "".join(out)

    already = bool(re.search(r"E409|E403", joined))
    if code != 0 and not already:
        for line in ANSI_RE.sub("", joined).split("\n")[-20:]:
            if line.strip():
                P.info(f"│ {line.strip()}")
        tail_txt = "\n".join(ANSI_RE.sub("", joined).splitlines()[-12:])
        if "E404" in joined or "401" in joined:
            die(
                "publish 被拒：npm 登录态可能已过期（表现为 E404「not in this registry」或 401）。\n"
                "  修复：npm login --auth-type=web --registry=https://registry.npmjs.org 后重跑本脚本\n"
                f"{tail_txt}"
            )
        die(f"publish 失败（退出码 {code}）\n{tail_txt}")
    if already and code != 0:
        P.warn("该版本在 registry 已存在 → 按幂等处理，继续校验")
    else:
        P.ok(f"npm 已接收（202），用时 {elapsed()}，开始等待正式生效")
    P.at(78)


def wait_registry(name: str, version: str, timeout: int, dry: bool, quiet: bool = False) -> dict:
    """轮询 registry：先源站（?write=true），再公开路径（过 CDN）。
    quiet=True 时不出进度（并行等待时由聚合进度统一输出）。"""
    if dry:
        return {"origin": True, "public": True}
    if not quiet:
        P.phase(80, "等待 npm 源生效（轮询检查）")
    encoded = name.replace("/", "%2F")
    origin_url, public_url = f"{REGISTRY}/{encoded}?write=true", f"{REGISTRY}/{encoded}"
    deadline = time.time() + timeout
    origin_ok = public_ok = False
    polls = 0
    while time.time() < deadline:
        polls += 1
        if not origin_ok:
            data = http_json(origin_url)
            if data and (data.get("dist-tags", {}).get("latest") == version or version in data.get("versions", {})):
                origin_ok = True
                if not quiet:
                    P.ok(f"npm 主站已更新到 {version}（第 {polls} 次检查）")
        if not public_ok:
            data = http_json(public_url)
            if data and version in data.get("versions", {}):
                public_ok = True
                if not quiet:
                    P.ok(f"公共下载地址已可用（第 {polls} 次检查）")
        if not quiet:
            P.at(80 + min(13, polls))
            if polls % 5 == 0:
                P.info(f"[{elapsed()}] 第 {polls} 次检查：主站={'✓' if origin_ok else '…'} 下载站={'✓' if public_ok else '…（等下载站刷新）'}")
        if origin_ok and public_ok:
            return {"origin": True, "public": True}
        time.sleep(2)
    if not origin_ok and not quiet:
        die(f"超时 {timeout}s：npm 主站仍看不到 {version}（发布可能被丢在队列里，稍后重跑本脚本即可）")
    if not quiet and origin_ok and not public_ok:
        P.warn("主站已生效但公共下载地址还在 CDN 缓存里：立刻 pi install 可能要多等几分钟")
        P.at(94)
    return {"origin": origin_ok, "public": public_ok}


def cleanup_host_copy() -> None:
    scope = os.path.expanduser("~/.pi/agent/npm/node_modules/@earendil-works")
    if not os.path.isdir(scope):
        return
    host_names = {"@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "@earendil-works/pi-ai", "@earendil-works/pi-agent-core"}
    root = os.path.expanduser("~/.pi/agent/npm/node_modules")
    for entry in os.listdir(root):
        manifest = os.path.join(root, entry, "package.json")
        if not os.path.isfile(manifest):
            continue
        try:
            deps = read_json(manifest).get("dependencies") or {}
        except (OSError, json.JSONDecodeError):
            continue
        if host_names & set(deps):
            P.warn(f"{entry} 仍把宿主包写在 dependencies 里，先不动 {scope}")
            return
    try:
        shutil.rmtree(scope)
        P.info(f"已清理旧版遗留的宿主包副本：{scope}")
    except OSError as e:
        P.warn(f"清理 {scope} 失败：{e}")


def install_into_pi(name: str, version: str, dry: bool) -> str | None:
    if not shutil.which("pi"):
        P.warn("找不到 pi 命令，跳过本机插件更新")
        return None
    P.phase(94, f"更新本机 pi 插件 → {name}@{version}")
    if dry:
        P.info(f"[dry-run] pi install npm:{name}@{version}")
        return None
    code, _ = run_stream(["pi", "install", f"npm:{name}@{version}"], REPO, mode="summary", pct_from=94, pct_to=99)
    if code != 0:
        P.warn(f"pi install 失败，稍后手动执行：pi install npm:{name}@{version}")
        return None
    path = os.path.expanduser(f"~/.pi/agent/npm/node_modules/{name}/package.json")
    installed = read_json(path)["version"] if os.path.exists(path) else None
    if installed == version:
        P.ok(f"已安装 {name}@{installed}")
        cleanup_host_copy()
        P.at(100)
    else:
        P.warn(f"装完是 {installed}（期望 {version}）——可能命中 CDN 旧缓存，稍后重跑一次")
    return installed


# ---------------------------------------------------------------- 主流程


# ---------------------------------------------------------------- 多包驱动


def acquire_pkg_lock(pkg: str) -> str:
    """跨会话同一包发布互斥：release 是本地工具，用 pid 判活的简易锁即可。"""
    path = f"/tmp/pi-release-{pkg}.lock"
    for _ in range(2):
        try:
            with open(path, "w") as f:
                f.write(str(os.getpid()))
            return path
        except FileExistsError:
            pass
        except OSError:
            return ""
        try:
            holder = int(open(path, encoding="utf-8").read().strip() or 0)
        except (OSError, ValueError):
            holder = 0
        if holder and _pid_alive(holder):
            die(f"{pkg} 正在被另一个进程发布（pid={holder}）。等它结束，或删掉 {path}")
        try:
            os.remove(path)  # 残留锁
        except OSError:
            pass
    return ""


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def release_pkg_lock(path: str) -> None:
    if not path:
        return
    try:
        os.remove(path)
    except OSError:
        pass


class Target:
    def __init__(self, pkg: str, old: str, new: str, reason: str, base: float, span: float):
        self.pkg = pkg
        self.name = PACKAGES[pkg]["name"]
        self.dir = os.path.join(REPO, PACKAGES[pkg]["dir"])
        self.old = old
        self.new = new
        self.reason = reason
        self.base = base
        self.span = span
        self.tests = 0
        self.installed: str | None = None
        self.published = False
        self.error: str | None = None


def check_code_changed(t: Target, force: bool) -> None:
    """拒绝「包代码无改动」的发布（历史上有 8 个空版本就是这么产生的）。"""
    changed, files = pkg_code_changed(t.dir)
    if changed:
        P.ok(f"{t.pkg}: 代码有改动（{len(files)} 个文件）")
        return
    if force:
        P.warn(f"{t.pkg}: 代码相对 HEAD 无改动，按 --force-same-code 继续（会消耗一个版本号）")
        return
    die(
        f"{t.pkg}: 包代码（src/ index.ts bin/）相对 HEAD 没有任何改动 —— 拒绝发布。\n"
        f"  这样发出去只会多一个和上一版内容相同的版本，用户分不清哪个真修了东西。\n"
        f"  · 只想验证发布链路 → 用 --verify（不消耗版本号）\n"
        f"  · 确实要发同代码的新版 → 加 --force-same-code"
    )


def plan_targets(pkgs: list[str], version: str | None, dry: bool) -> list[Target]:
    """版本计算 + 冲突检查（不写文件）。多包时按包均分进度窗口。"""
    targets: list[Target] = []
    span = 80.0 / len(pkgs)   # 0–80 分给各包，80–94 等生效，94–100 安装
    for i, pkg in enumerate(pkgs):
        meta = PACKAGES[pkg]
        pkg_dir = os.path.join(REPO, meta["dir"])
        if not os.path.isdir(pkg_dir):
            die(f"包目录不存在：{pkg_dir}")
        old = read_json(os.path.join(pkg_dir, "package.json"))["version"]
        if version:
            new = version
            if new == old:
                parse_version(new)
                reason = f"指定版本 {new}（重入）"
            else:
                check_version(new)
                if parse_version(new) < parse_version(old):
                    die(f"{pkg}: 目标版本 {new} 小于当前 {old}")
                reason = f"指定版本 {new}"
        else:
            new, reason = next_version(old)
            check_version(new)
        targets.append(Target(pkg, old, new, reason, i * span, span))
    return targets


def release_target(t: Target, args, run_done: list[Target]) -> None:
    """单个包的完整流水线（文件改写 → 构建 → publish → 等生效 → install），进度映射到 t 的窗口。"""
    P.begin_pkg(t.pkg, t.base, t.span)
    pkg_dir, name, edits = t.dir, t.name, Edits()
    try:
        P.phase(0, f"{t.pkg}: 同步三处文件")
        set_package_version(pkg_dir, t.new, edits, args.dry_run)
        update_changelog(REPO, t.pkg, t.new, edits, args.dry_run, args.allow_empty)
        update_root_readme(REPO, t.pkg, t.old, t.new, edits, args.dry_run)

        P.phase(12, f"{t.pkg}: 类型检查")
        if args.dry_run:
            P.info("[dry-run] 跳过 npx tsc / npm test")
        else:
            tsc = os.path.join(pkg_dir, "tsconfig.typecheck.json")
            if os.path.exists(tsc):
                code, _ = run_stream(["npx", "tsc", "-p", "tsconfig.typecheck.json"], pkg_dir, mode="summary", pct_from=12, pct_to=30)
                if code != 0:
                    die(f"{t.pkg}: typecheck 未通过，发布中止")
                P.ok("typecheck 通过")

            P.phase(30, f"{t.pkg}: 单测")
            attempts = 1 + max(0, args.test_retries)
            for attempt in range(1, attempts + 1):
                code, out = run_stream(["npm", "test", "--", "--test-reporter=tap"], pkg_dir, mode="summary", pct_from=30, pct_to=55)
                fails = re.search(r"^# fail (\d+)$", out, re.M)
                bad = code != 0 or bool(fails and int(fails.group(1)) > 0)
                if not bad:
                    break
                if attempt < attempts:
                    P.warn(f"{t.pkg}: 单测失败（第 {attempt} 次），可能偶发，重试…")
                else:
                    die(f"{t.pkg}: 单测未通过（已重试 {attempts - 1} 次），发布中止")
            m = re.search(r"^# tests (\d+)$", out, re.M)
            t.tests = int(m.group(1)) if m else 0
            P.ok(f"单测 {t.tests} 条通过")
            if t.tests:
                update_readme_test_count(REPO, t.pkg, t.tests, edits, args.dry_run)

        if args.dry_run:
            P.ok(f"{t.pkg}: dry-run 计划完成（{t.old} → {t.new}）")
            return

        publish(pkg_dir, name, t.new, args.otp, False)
        t.published = True
    except SystemExit:
        n = len(edits.changed)   # rollback() 会清空列表，先取
        if n:
            edits.rollback()
            P.warn(f"{t.pkg}: 已回滚 {n} 个文件")
        raise
    finally:
        P.end_pkg()


def wait_targets_parallel(targets: list[Target], args, partial: bool = False) -> None:
    """等 registry 生效：多包**并行**（纯等待，占大头），完成后串行安装。"""
    todo = [t for t in targets if t.published]
    if not todo:
        return
    P.phase(80, f"等待 npm 源生效（{len(todo)} 个包并行检查）")
    results: dict[str, dict] = {}
    done = [0]
    lock = threading.Lock()

    def worker(t: Target) -> None:
        res = wait_registry(t.name, t.new, args.wait, False, quiet=True)
        with lock:
            results[t.pkg] = res
            done[0] += 1
            P.at(80 + 13 * done[0] / len(todo))
            mark = "✓" if res.get("origin") and res.get("public") else ("!" if res.get("origin") else "✗")
            detail = "" if mark == "✓" else ("主站 ✓ / 下载站仍在 CDN" if mark == "!" else "主站都看不到")
            P.line(f"{mark} {t.pkg} {t.new} {detail}".rstrip(), indent=1,
                   color=C_GREEN if mark == "✓" else C_YELLOW)

    threads = [threading.Thread(target=worker, args=(t,), daemon=True) for t in todo]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    P.at(94)
    missing = [t.pkg for t in todo if not results.get(t.pkg, {}).get("origin")]
    if missing and not partial:
        die(f"这些包在 npm 主站仍看不到：{'、'.join(missing)}（发布可能被丢在队列里，稍后重跑即可）")
    if missing:
        P.warn(f"这些包在 npm 主站仍看不到：{'、'.join(missing)}")


def restart_feishu_daemon(targets: list[Target], args) -> bool:
    """pi install 只换了磁盘上的代码；正在跑的 daemon 仍是旧代码，必须重启才生效。
    已注册系统服务时走服务重启；否则调用已安装包的 restart；本来没跑就不管。"""
    t = next((x for x in targets if x.pkg == "feishu" and x.installed), None)
    if not t or args.dry_run or args.no_restart:
        return False
    P.phase(97, "重启飞书常驻服务（让新版本生效）")

    home = os.path.expanduser("~")
    plist = os.path.join(home, "Library", "LaunchAgents", "com.nsyan.pi-feishu.plist")
    unit = os.path.join(home, ".config", "systemd", "user", "pi-feishu.service")
    action = None
    try:
        if os.path.exists(plist) and shutil.which("launchctl"):
            subprocess.run(["launchctl", "kickstart", "-k", f"gui/{os.getuid()}/com.nsyan.pi-feishu"], check=True, capture_output=True, text=True)
            action = "系统服务（launchd）已重启"
        elif os.path.exists(unit) and shutil.which("systemctl"):
            subprocess.run(["systemctl", "--user", "restart", "pi-feishu.service"], check=True, capture_output=True, text=True)
            action = "系统服务（systemd）已重启"
    except subprocess.CalledProcessError as e:
        P.warn(f"系统服务重启失败：{(e.stderr or '').strip()[:120]}")

    if not action:
        pid_path = os.path.join(home, ".pi", "agent", "feishu", "daemon.pid")
        running = False
        try:
            pid = int(open(pid_path, encoding="utf-8").read().strip() or 0)
            os.kill(pid, 0)
            running = True
        except (OSError, ValueError):
            running = False
        if not running:
            P.info("daemon 当前没在跑，跳过重启（下次会话启动会自动拉起）")
            return False
        node = shutil.which("node") or "node"
        bin_js = os.path.join(home, ".pi", "agent", "npm", "node_modules", "@nsyan", "feishu", "bin", "pi-feishu.mjs")
        if not os.path.exists(bin_js):
            P.warn("找不到已安装的 CLI，请手动 pi-feishu restart")
            return
        code, _ = run_stream([node, bin_js, "restart"], home, mode="summary")
        if code != 0:
            P.warn("daemon 重启失败，看 /feishu logs")
            return False
        action = "已重启用新版本"

    status_path = os.path.join(home, ".pi", "agent", "feishu", "status.json")
    deadline = time.time() + 30
    last = ""
    while time.time() < deadline:
        try:
            st = read_json(status_path)
        except (OSError, json.JSONDecodeError):
            st = {}
        if st.get("wsReady"):
            P.ok(f"{action}：ws=connected（pid={st.get('pid')}）")
            return True
        state = st.get("wsState") or "starting"
        if state != last:
            last = state
            P.info(f"等待 daemon 连上飞书…（{state}）")
        time.sleep(2)
    P.warn(f"{action}，但 30s 内未见 ws=connected；看 /feishu logs")
    return True


def install_targets(targets: list[Target], args) -> None:
    """pi install 必须串行：三个包都装进 ~/.pi/agent/npm 同一棵树。"""
    if args.no_install or args.dry_run:
        return
    for t in targets:
        if not t.published:
            continue
        t.installed = install_into_pi(t.name, t.new, False)


def run_verify(pkgs: list[str], args) -> None:
    """验证发布链路，但**不消耗版本号、不改任何文件、不真发**。

    替代过去「用 0.1.101~0.1.108 这种正式版本号去验证脚本」的做法：
    那些版本包内容和上一版完全相同，白白占掉 8 个版本号，用户还得逐个排查哪个真修了东西。

    检查项：
      ① tsc 通过
      ② 单测通过（含重试）
      ③ npm pack 能打出预期的产物清单（files 字段是否漏文件）
      ④ npm publish --dry-run 通过（权限、bin 字段、prepublishOnly 之外的一切打包问题）
    全程不改 package.json / CHANGELOG / README。
    """
    P.phase(0, f"验证发布链路（不改版本、不真发）：{'、'.join(pkgs)}")
    failed: list[str] = []
    for i, pkg in enumerate(pkgs):
        meta = PACKAGES[pkg]
        pkg_dir = os.path.join(REPO, meta["dir"])
        name = meta["name"]
        base = i * (100.0 / len(pkgs))
        span = 100.0 / len(pkgs)
        version = read_json(os.path.join(pkg_dir, "package.json"))["version"]
        P.phase(base, f"{pkg}: 当前版本 {version}（verify 不改它）")
        try:
            tsc = os.path.join(pkg_dir, "tsconfig.typecheck.json")
            if os.path.exists(tsc):
                code, _ = run_stream(["npx", "tsc", "-p", "tsconfig.typecheck.json"], pkg_dir, mode="summary",
                                     pct_from=base, pct_to=base + span * 0.3)
                if code != 0:
                    raise RuntimeError("typecheck 未通过")
                P.ok("typecheck 通过")

            attempts = 1 + max(0, args.test_retries)
            ok = False
            for attempt in range(1, attempts + 1):
                code, out = run_stream(["npm", "test", "--", "--test-reporter=tap"], pkg_dir, mode="summary",
                                       pct_from=base + span * 0.3, pct_to=base + span * 0.55)
                fails = re.search(r"^# fail (\d+)$", out, re.M)
                if code == 0 and not (fails and int(fails.group(1)) > 0):
                    m = re.search(r"^# tests (\d+)$", out, re.M)
                    P.ok(f"单测 {m.group(1) if m else '?'} 条通过" + (f"（第 {attempt} 次尝试）" if attempt > 1 else ""))
                    ok = True
                    break
                if attempt < attempts:
                    P.warn(f"单测失败，重试 {attempt}/{attempts - 1}")
            if not ok:
                raise RuntimeError("单测未通过")

            # npm pack：验证 files 字段没漏文件（真发出去缺文件是线上事故）
            P.phase(base + span * 0.55, f"{pkg}: npm pack 产物校验")
            pack = subprocess.run(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"],
                                  cwd=pkg_dir, capture_output=True, text=True,
                                  env={**os.environ, "npm_config_registry": REGISTRY})
            if pack.returncode != 0:
                raise RuntimeError(f"npm pack 失败：{pack.stderr.strip()[:400]}")
            try:
                info = json.loads(pack.stdout)[0]
            except (ValueError, IndexError):
                raise RuntimeError(f"npm pack 输出无法解析：{pack.stdout[:300]}")
            files = [f["path"] for f in info.get("files", [])]
            # 关键文件必须在产物里：包入口 + 源码目录
            must = [p for p in ("index.ts",) if p]
            for m_ in must:
                if m_ not in files:
                    raise RuntimeError(f"产物缺 {m_}（files 字段漏了？）")
            if not any(f.startswith("src/") for f in files):
                raise RuntimeError("产物缺 src/（files 字段漏了？）")
            P.ok(f"npm pack：{len(files)} 个文件，{info.get('size', 0) / 1024:.0f}KB（解压 {info.get('unpackedSize', 0) / 1024:.0f}KB）")

            # npm publish --dry-run：真正的「链路」验证（权限、bin 清洗、打包规范）
            P.phase(base + span * 0.75, f"{pkg}: npm publish --dry-run")
            pub = subprocess.run(["npm", "publish", "--dry-run", "--ignore-scripts", "--registry", REGISTRY],
                                 cwd=pkg_dir, capture_output=True, text=True,
                                 env={**os.environ, "npm_config_registry": REGISTRY})
            if pub.returncode != 0:
                tail = "\n".join([l for l in (pub.stdout + pub.stderr).splitlines() if l.strip()][-12:])
                raise RuntimeError(f"npm publish --dry-run 失败：\n{tail}")
            warns = [l for l in (pub.stdout + pub.stderr).splitlines() if "warn" in l.lower()]
            for w in warns[:5]:
                P.warn(w.strip())
            P.ok(f"{name}@{version} publish --dry-run 通过（未真正上传）")
        except (RuntimeError, SystemExit) as e:
            failed.append(pkg)
            P.line(f"{pkg}: 验证失败 — {e}", color=C_RED)

    P.phase(100, "验证完成" if not failed else "验证有失败")
    for pkg in pkgs:
        P.line(f"{pkg:<7} {'✓ 通过' if pkg not in failed else '✗ 失败'}（版本未变、未上传）",
               color=C_GREEN if pkg not in failed else C_RED)
    if failed:
        sys.exit(1)


def main() -> None:
    ap = argparse.ArgumentParser(description="发布 @nsyan/{db,ssh,feishu}（支持多包顺序发布）")
    ap.add_argument("packages", nargs="*", choices=sorted(PACKAGES), help="要发布的包（可多个）")
    ap.add_argument("--all", action="store_true", help="发布全部三个包")
    ap.add_argument("--version", help="指定版本（多包时要求各包当前 patch 相同）")
    ap.add_argument("--dry-run", action="store_true", help="只打印计划，不改文件、不发布")
    ap.add_argument(
        "--verify",
        action="store_true",
        help="验证发布链路：跑 tsc/单测 + npm publish --dry-run + npm pack 校验产物，"
        "**不改版本号、不写 CHANGELOG、不真发**（替代过去用正式版本号验证的做法）",
    )
    ap.add_argument("--force-same-code", action="store_true", help="包代码无改动也允许发布（默认拒绝）")
    ap.add_argument("--no-install", action="store_true", help="发完不更新本机 pi 插件")
    ap.add_argument("--otp", help="TOTP 一次性验证码（不给则走网页授权）")
    ap.add_argument("--allow-empty", action="store_true", help="CHANGELOG 的 Unreleased 为空也发")
    ap.add_argument("--allow-dirty", action="store_true", help="允许未提交改动（默认只提示）")
    ap.add_argument("--wait", type=int, default=600, help="等 registry 生效的上限秒数（默认 600）")
    ap.add_argument("--log", help="进度日志路径")
    ap.add_argument("--progress-json", help="NDJSON 进度路径（默认 /tmp/pi-release-<时间>-<包>.ndjson）")
    ap.add_argument("--test-retries", type=int, default=1, help="单测偶发失败的重试次数（默认 1）")
    ap.add_argument("--keep-going", action="store_true", help="某个包失败后继续发剩下的包")
    ap.add_argument("--no-restart", action="store_true", help="装完不重启飞书常驻服务（默认重启，让新版本生效）")
    args = ap.parse_args()

    pkgs = [p for p in PACKAGES if p in PACKAGES] if args.all else list(dict.fromkeys(args.packages))
    if not pkgs:
        die("给个包名：db / ssh / feishu，或 --all")

    run_id = time.strftime("%Y%m%d-%H%M%S")
    log_path = args.log or f"/tmp/pi-release-{run_id}-{'-'.join(pkgs)}.log"
    json_path = args.progress_json or f"/tmp/pi-release-{run_id}-{'-'.join(pkgs)}.ndjson"
    if args.dry_run:
        P.info(f"[dry-run] 进度日志将写入 {log_path}")
        P.info(f"[dry-run] 结构化进度将写入 {json_path}")
    else:
        P.open_log(log_path)
        P.open_json(json_path)

    P.phase(0, f"发布 {len(pkgs)} 个包：{'、'.join(pkgs)}")
    P.info(f"发起会话：{SESSION_ID[:8] + '…' if SESSION_ID else '（非 pi 会话，进度面板不显示）'}")
    if not args.dry_run:
        P.info(f"结构化进度：{json_path}（`scripts/release-card.py {json_path}` 渲染成卡片）")

    branch = sh(["git", "rev-parse", "--abbrev-ref", "HEAD"], REPO).stdout.strip()
    dirty = [l for l in sh(["git", "status", "--porcelain"], REPO).stdout.split("\n") if l.strip()]
    P.info(f"分支 {branch}，未提交改动 {len(dirty)} 项")

    if not args.dry_run:
        P.phase(2, "检查 npm 登录态")
        who = subprocess.run(["npm", "whoami", "--registry", REGISTRY], capture_output=True, text=True)
        if who.returncode != 0:
            die(
                "npm 登录态无效（token 过期）：\n"
                f"  {who.stderr.strip().splitlines()[-1] if who.stderr.strip() else '401 Unauthorized'}\n"
                "  修复：npm login --auth-type=web --registry=https://registry.npmjs.org\n"
                "  （注意：登录态过期时 npm publish 会报 E404「not in this registry」，极易误判成包不存在）"
            )
        P.ok(f"已登录：{who.stdout.strip()}")

    if args.verify:
        run_verify(pkgs, args)
        return

    P.phase(2, "版本计算")
    if args.version and len(pkgs) > 1:
        P.warn("多包时 --version 会应用到每个包（各包当前 patch 必须一致才合理）")
    targets = plan_targets(pkgs, args.version, args.dry_run)
    for t in targets:
        P.info(f"{t.pkg}: {t.old} → {t.new}（{t.reason}）")

    # 代码没改动就别发（dry-run 只提示不拦，方便预演）
    for t in targets:
        changed, files = pkg_code_changed(t.dir)
        if changed:
            P.ok(f"{t.pkg}: 代码有改动（{len(files)} 个文件）")
        elif args.force_same_code:
            P.warn(f"{t.pkg}: 代码相对 HEAD 无改动，按 --force-same-code 继续（会消耗一个版本号）")
        elif args.dry_run:
            P.warn(f"{t.pkg}: 代码相对 HEAD 无改动 —— 真发会被拒绝（用 --verify 验证链路，或 --force-same-code 强发）")
        else:
            die(
                f"{t.pkg}: 包代码（src/ index.ts bin/）相对 HEAD 没有任何改动 —— 拒绝发布。\n"
                f"  这样发出去只会多一个和上一版内容相同的版本，用户分不清哪个真修了东西。\n"
                f"  · 只想验证发布链路 → 用 --verify（不消耗版本号、不改文件）\n"
                f"  · 确实要发同代码的新版 → 加 --force-same-code"
            )

    locks: list[str] = []
    try:
        if not args.dry_run:
            for t in targets:
                locks.append(acquire_pkg_lock(t.pkg))

        failed: list[Target] = []
        for t in targets:
            try:
                release_target(t, args, done := [])
            except SystemExit:
                t.error = "failed"
                failed.append(t)
                if not args.keep_going:
                    break
                P.warn(f"{t.pkg}: 失败，按 --keep-going 继续下一个包")

        if not args.dry_run:
            # 关键：即使中途失败，「已经 publish 出去的包」也必须收尾（等生效 + 装到本机），
            # 否则 registry 上有新版、本机 pi 还是旧的，状态半拉子。
            published = [t for t in targets if t.published]
            if published:
                wait_targets_parallel(published, args, partial=bool(failed))
                install_targets(published, args)
                restarted = restart_feishu_daemon(published, args)

        P.phase(100, "完成" if not failed else "结束（有失败）")
        if failed:
            P.line(f"失败：{'、'.join(t.pkg for t in failed)}", color=C_RED)
        for t in targets:
            line = f"{t.pkg:<7} {t.new:<8}"
            if args.dry_run:
                line += "（dry-run）"
            elif t.error:
                line += "✗ 失败（未发布）"
            elif t.published:
                line += "✓ 已发布" + (f" · 已安装 {t.installed}" if t.installed else "")
            else:
                line += "— 未发布"
            P.line(line, color=C_GREEN if not t.error else C_YELLOW)
        P.info(f"总耗时 {elapsed()}；完整进度见 {log_path}")
        if not args.dry_run:
            if restarted:
                P.info("daemon 已自动重启")
            P.info("扩展部分要生效：TUI 里 /reload（或 /feishu reload）、pi-web 点「重新加载会话」或新开一个会话")
            P.info("别忘了 git commit（仓库约定 @other type(scope): 标题 + 编号正文）")
    finally:
        for lock in locks:
            release_pkg_lock(lock)
        P.close()


if __name__ == "__main__":
    main()
