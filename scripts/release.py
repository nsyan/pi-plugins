#!/usr/bin/env python3
"""
一键发布 @nsyan/{db,ssh,feishu}（本地 dev 工具，只依赖 python3 标准库）。

进度是给**人**看的：每个节点一行 `[ 42%] ▸ 单测 231 条`，实时 flush（不用 \\r 覆盖，
这样在 pi 会话的 bash 输出、CI 日志、`tail -f` 里都能按行看到）。
同时把同样的行写进 `/tmp/<pkg>-release-<ver>.log`，在 pi 里可以另开一个终端 `tail -f` 它。

用法：
    scripts/release.py feishu --dry-run       # 只看计划，不改文件不发布
    scripts/release.py feishu                 # 真发（bump → 测试 → publish → 等生效 → pi install）
    scripts/release.py db --version 1.3.101   # 指定版本/重入
    scripts/release.py ssh --no-install       # 发完不动本机 pi 插件
    scripts/release.py feishu --otp 123456    # 用 TOTP 而不是网页授权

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


def elapsed() -> str:
    s = time.time() - T0
    return f"{int(s // 60):02d}:{int(s % 60):02d}"


# ---------------------------------------------------------------- 进度输出


class Progress:
    """单行一事件的进度输出（不覆盖、不刷屏），同一份写进日志文件。"""

    def __init__(self) -> None:
        self.pct = 0
        self.log_path: str | None = None
        self._log = None
        self._json = None
        self.phase_name = "start"

    def open_log(self, path: str) -> None:
        self.log_path = path
        try:
            self._log = open(path, "w", buffering=1, encoding="utf-8")
        except OSError:
            self._log = None

    def open_json(self, path: str) -> None:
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

    def at(self, pct: float) -> "Progress":
        """推进到某个百分比（只前进不后退）。"""
        self.pct = max(self.pct, min(100, int(pct)))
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
                "phase": self.phase_name,
                "level": "fail" if color == C_RED else "ok" if color == C_GREEN else "warn" if color == C_YELLOW else "info",
                "indent": indent,
                "msg": msg,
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
    P.phase(55, f"npm publish {name}@{version}")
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
            P.line(f"➜ 需要网页授权，请在浏览器确认：{url}", indent=1, color=C_CYAN)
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
        die(f"publish 失败（退出码 {code}）")
    if already and code != 0:
        P.warn("该版本在 registry 已存在 → 按幂等处理，继续校验")
    else:
        P.ok(f"registry 已受理（202 Accepted），用时 {elapsed()}")
    P.at(78)


def wait_registry(name: str, version: str, timeout: int, dry: bool) -> None:
    if dry:
        P.info("[dry-run] 跳过 registry 等待")
        return
    P.phase(80, "等 registry 生效（轮询探测，不盲等）")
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
                P.ok(f"源站已生效 latest={version}（第 {polls} 次探测）")
        if not public_ok:
            data = http_json(public_url)
            if data and version in data.get("versions", {}):
                public_ok = True
                P.ok(f"公开路径已可见，CDN 已刷新（第 {polls} 次探测）")
        P.at(80 + min(13, polls))
        if origin_ok and public_ok:
            P.at(94)
            return
        if polls % 5 == 0:
            P.info(f"[{elapsed()}] 第 {polls} 次探测：源站={'✓' if origin_ok else '…'} 公开={'✓' if public_ok else '…（等 CDN）'}")
        time.sleep(2)
    if not origin_ok:
        die(f"超时 {timeout}s：源站仍看不到 {version}（发布可能被 registry 处理环节丢弃，稍后重跑本脚本）")
    P.warn("源站已生效但公开路径仍在 CDN 缓存里：pi install 指定精确版本时可能要多等几分钟")
    P.at(94)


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


def main() -> None:
    ap = argparse.ArgumentParser(description="发布 @nsyan/{db,ssh,feishu}")
    ap.add_argument("package", choices=sorted(PACKAGES))
    ap.add_argument("--version", help="指定版本（默认按三位计数器 +1）；已是该版本则只发布/校验")
    ap.add_argument("--dry-run", action="store_true", help="只打印计划，不改文件、不发布")
    ap.add_argument("--no-install", action="store_true", help="发完不更新本机 pi 插件")
    ap.add_argument("--otp", help="TOTP 一次性验证码（不给则走网页授权）")
    ap.add_argument("--allow-empty", action="store_true", help="CHANGELOG 的 Unreleased 为空也发")
    ap.add_argument("--allow-dirty", action="store_true", help="允许未提交改动（默认只提示）")
    ap.add_argument("--wait", type=int, default=600, help="等 registry 生效的上限秒数（默认 600）")
    ap.add_argument("--log", help="进度日志路径（默认 /tmp/<pkg>-release-<ver>.log）")
    ap.add_argument("--progress-json", help="把进度写成 NDJSON（给卡片渲染/CI 用）")
    args = ap.parse_args()

    meta = PACKAGES[args.package]
    pkg, pkg_dir, name = args.package, os.path.join(REPO, PACKAGES[args.package]["dir"]), PACKAGES[args.package]["name"]
    if not os.path.isdir(pkg_dir):
        die(f"包目录不存在：{pkg_dir}")

    old = read_json(os.path.join(pkg_dir, "package.json"))["version"]
    log_path = args.log or f"/tmp/{pkg}-release-{old}.log"
    P.open_log(log_path)
    json_path = args.progress_json or f"/tmp/{pkg}-release-{old}.ndjson"
    P.open_json(json_path)

    P.phase(5, f"发布 {name}（当前 {old}）")
    P.info(f"进度日志：{log_path}（另开终端 `tail -f` 可跟）")
    P.info(f"结构化进度：{json_path}（`scripts/release-card.py {json_path}` 渲染成卡片）")

    branch = sh(["git", "rev-parse", "--abbrev-ref", "HEAD"], REPO).stdout.strip()
    dirty = [l for l in sh(["git", "status", "--porcelain"], REPO).stdout.split("\n") if l.strip()]
    P.info(f"分支 {branch}，未提交改动 {len(dirty)} 项")
    if dirty and not args.allow_dirty:
        P.warn("工作区未提交：发布产物就是当前工作区内容（需要的话先 commit）")

    P.phase(8, "版本计算")
    if args.version:
        new = args.version
        if new == old:
            parse_version(new)  # 重入历史版本不适用三位计数器规则
            reason = f"指定版本 {new}（重入：package.json 已是该版本）"
        else:
            check_version(new)
            if parse_version(new) < parse_version(old):
                die(f"目标版本 {new} 小于当前 {old}")
            reason = f"指定版本 {new}"
    else:
        new, reason = next_version(old)
        check_version(new)
    P.ok(f"版本 {old} → {new}（{reason}）")

    edits = Edits()
    try:
        P.phase(12, "同步三处文件")
        set_package_version(pkg_dir, new, edits, args.dry_run)
        update_changelog(REPO, pkg, new, edits, args.dry_run, args.allow_empty)
        update_root_readme(REPO, pkg, old, new, edits, args.dry_run)

        P.phase(14, "类型检查")
        if args.dry_run:
            P.info("[dry-run] 跳过 npx tsc")
        else:
            tsc = os.path.join(pkg_dir, "tsconfig.typecheck.json")
            if os.path.exists(tsc):
                code, _ = run_stream(["npx", "tsc", "-p", "tsconfig.typecheck.json"], pkg_dir, mode="summary", pct_from=14, pct_to=30)
                if code != 0:
                    die("typecheck 未通过，发布中止")
                P.ok("typecheck 通过")
            P.at(30)

        P.phase(30, "单测")
        if args.dry_run:
            P.info("[dry-run] 跳过 npm test")
        else:
            # TAP 报告才有 `1..N` 与 `ok N`，能按完成数算真实百分比（默认 spec 输出没有总条数）
            code, out = run_stream(
                ["npm", "test", "--", "--test-reporter=tap"],
                pkg_dir, mode="summary", pct_from=30, pct_to=54,
            )
            P.at(54)  # 单测这段收尾，别停在时间轨算出的中间值上
            fails = re.search(r"^# fail (\d+)$", out, re.M)
            if code != 0 or (fails and int(fails.group(1)) > 0):
                die("单测未通过，发布中止")
            m = re.search(r"^# tests (\d+)$", out, re.M)
            tests = int(m.group(1)) if m else 0
            P.ok(f"单测 {tests} 条通过")
            if tests:
                update_readme_test_count(REPO, pkg, tests, edits, args.dry_run)

        if args.dry_run:
            P.phase(100, "dry-run 结束")
            P.info("没有改文件、没有发布。去掉 --dry-run 才会真发。")
            return

        publish(pkg_dir, name, new, args.otp, False)
        wait_registry(name, new, args.wait, False)
        installed = None if args.no_install else install_into_pi(name, new, False)

        P.phase(100, "完成")
        P.line(f"PUBLISHED {name}@{new}", color=C_GREEN + C_BOLD)
        if installed:
            P.line(f"INSTALLED {name}@{installed}", color=C_GREEN + C_BOLD)
        if edits.changed:
            P.info("改动文件：" + "、".join(os.path.relpath(p, REPO) for p in edits.changed))
        P.info(f"总耗时 {elapsed()}；完整进度见 {log_path}")
        P.info("别忘了 git commit（仓库约定 @other type(scope): 标题 + 编号正文）")
    except SystemExit:
        if edits.changed:
            edits.rollback()
            P.warn(f"失败：已回滚 {len(edits.changed)} 个文件")
        raise
    finally:
        P.close()


if __name__ == "__main__":
    main()
