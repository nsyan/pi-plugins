import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWizard, snapshot, issueBindCode, statusLines, botEntryUrl, type WizardCtx, type WizardDeps } from "../src/setup/wizard";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../src/core/config";
import { saveCredentials } from "../src/core/credentials";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "feishu-wizard-"));
}

/**
 * 假 ctx：把 select/confirm/input 的回答排成队列，记录所有 notify。
 * 队列用完再被问就抛错 —— 这样「多问了不该问的」会立刻暴露。
 */
function fakeCtx(answers: Array<string | boolean | undefined>): WizardCtx & {
  notes: string[];
  widgets: Array<[string, string[] | undefined]>;
  asked: string[];
} {
  const notes: string[] = [];
  const widgets: Array<[string, string[] | undefined]> = [];
  const asked: string[] = [];
  const queue = [...answers];
  const next = (what: string) => {
    if (!queue.length) throw new Error(`向导多问了一次：${what}`);
    return queue.shift();
  };
  return {
    notes,
    widgets,
    asked,
    ui: {
      notify: (m: string) => void notes.push(m),
      select: async (title: string) => {
        asked.push(title);
        return next(`select:${title}`) as string | undefined;
      },
      confirm: async (title: string) => {
        asked.push(title);
        return next(`confirm:${title}`) as boolean;
      },
      input: async (title: string) => {
        asked.push(title);
        return next(`input:${title}`) as string | undefined;
      },
      setWidget: (k: string, lines: string[] | undefined) => void widgets.push([k, lines]),
      setStatus: () => {},
    },
  };
}

/** 预置：凭据齐、daemon 视为在跑（noSpawn 让向导不真起进程） */
function withCreds(dir: string, ownerOpenId = ""): void {
  saveCredentials({ appId: "cli_testabc", appSecret: "secret123456" }, dir);
  saveConfig({ ...DEFAULT_CONFIG, defaultCwd: "/tmp", ownerOpenId }, join(dir, "config.json"));
}

/** 伪造「daemon 在跑」：写 pid 文件指向当前进程（它肯定活着） */
function pretendDaemonRunning(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "daemon.pid"), `${process.pid}\n`);
  writeFileSync(join(dir, "status.json"), JSON.stringify({ pid: process.pid, wsReady: true }));
}

// ---------- 完整路径 ----------

test("向导：凭据齐 + daemon 在跑 + 用户回码 → 一路到 done，owner 落盘", async () => {
  const dir = tmpDir();
  try {
    withCreds(dir);
    pretendDaemonRunning(dir);
    // ① 选「我已在飞书发送，去确认」 ② verify 里轮询到 owner 已写入
    const ctx = fakeCtx(["我已在飞书发送，去确认（自动轮询）"]);
    const deps: WizardDeps = {
      configDir: dir,
      noSpawn: true,
      pollMs: 5,
      // 第一次轮询时把 owner 写进去，模拟 daemon 收到码
      now: (() => {
        let n = 0;
        return () => {
          n += 1;
          if (n === 2) saveConfig({ ...loadConfig(join(dir, "config.json")), ownerOpenId: "ou_bound" }, join(dir, "config.json"));
          return Date.now();
        };
      })(),
    };
    await runWizard(ctx, deps);
    assert.equal(loadConfig(join(dir, "config.json")).ownerOpenId, "ou_bound");
    assert.ok(ctx.notes.some((n) => n.includes("绑定成功")), `应提示绑定成功：${ctx.notes.join(" | ")}`);
    assert.ok(ctx.notes.some((n) => n.includes("已就绪")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向导：owner 已绑定 + daemon 在跑 → 直接 done，不再问绑定码", async () => {
  const dir = tmpDir();
  try {
    withCreds(dir, "ou_already");
    pretendDaemonRunning(dir);
    const ctx = fakeCtx([]); // 一个都不该问
    await runWizard(ctx, { configDir: dir, noSpawn: true });
    assert.ok(ctx.notes.some((n) => n.includes("已就绪")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向导：没有凭据 → 先问凭据，选取消则整条流程退出且不写盘", async () => {
  const dir = tmpDir();
  try {
    const ctx = fakeCtx(["取消"]);
    await runWizard(ctx, { configDir: dir, noSpawn: true });
    assert.equal(existsSync(join(dir, "credentials.json")), false);
    assert.ok(ctx.notes.some((n) => n.includes("已取消")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向导：手填凭据后落到 credentials.json（0600）", async () => {
  const dir = tmpDir();
  try {
    const ctx = fakeCtx([
      "手填已有应用的 App ID / Secret",
      "cli_manual123",
      "secret_abcdefg",
      "现在启动（后台）", // daemon 步骤（noSpawn 下不真起）
      "取消", // owner 步骤退出
    ]);
    await runWizard(ctx, { configDir: dir, noSpawn: true });
    const creds = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));
    assert.equal(creds.appId, "cli_manual123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向导：App ID 形状不对 → 报错且不写凭据，回到菜单而非退出", async () => {
  const dir = tmpDir();
  try {
    // 第一次填错（App ID 校验在问 secret 之前）→ 回到菜单 → 选取消
    const ctx = fakeCtx(["手填已有应用的 App ID / Secret", "not_cli", "取消"]);
    await runWizard(ctx, { configDir: dir, noSpawn: true });
    assert.equal(existsSync(join(dir, "credentials.json")), false);
    assert.ok(ctx.notes.some((n) => n.includes("cli_ 开头")));
    assert.ok(ctx.notes.some((n) => n.includes("已取消")));
    // App ID 不合法时不该去问 secret
    assert.equal(ctx.asked.filter((a) => a.includes("App Secret")).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向导：daemon 步骤选「稍后再说」→ 整体退出（绑定必须 daemon 在跑）", async () => {
  const dir = tmpDir();
  try {
    withCreds(dir);
    const ctx = fakeCtx(["稍后再说（绑定必须在它运行时完成）"]);
    await runWizard(ctx, { configDir: dir, noSpawn: true });
    // 不应生成绑定码：daemon 没跑，发码也没人校验
    assert.equal(existsSync(join(dir, "bind-code.json")), false);
    assert.ok(ctx.notes.some((n) => n.includes("已跳过")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 绑定码 ----------

test("issueBindCode：写 6 位码 + 过期时间，且 config 里的 ttl 生效", () => {
  const dir = tmpDir();
  try {
    const cfg = { ...DEFAULT_CONFIG, bindCode: { ttlMinutes: 3, maxAttemptsPerUser: 5, maxAttemptsGlobal: 20 } };
    const now = 1_000_000;
    const { code, expiresAt } = issueBindCode(dir, cfg, now);
    assert.match(code, /^\d{6}$/);
    assert.equal(expiresAt, now + 3 * 60_000);
    const raw = JSON.parse(readFileSync(join(dir, "bind-code.json"), "utf8"));
    assert.equal(raw.code, code);
    assert.equal(raw.expiresAt, expiresAt);
    assert.equal(raw.totalFails, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issueBindCode：重复调用会换新码（旧码作废）", () => {
  const dir = tmpDir();
  try {
    const a = issueBindCode(dir, DEFAULT_CONFIG, 1_000_000);
    const b = issueBindCode(dir, DEFAULT_CONFIG, 1_000_001);
    const raw = JSON.parse(readFileSync(join(dir, "bind-code.json"), "utf8"));
    assert.equal(raw.code, b.code);
    assert.notEqual(a.code, b.code);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 状态面板 ----------

test("snapshot + statusLines：未配置时四条都是待办", () => {
  const dir = tmpDir();
  try {
    const s = snapshot({ configDir: dir });
    assert.equal(s.hasCredentials, false);
    assert.equal(s.daemon.state, "stopped");
    const lines = statusLines(s, { configDir: dir }).join("\n");
    assert.match(lines, /飞书应用凭据/);
    assert.match(lines, /常驻服务/);
    assert.match(lines, /owner 绑定/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("botEntryUrl：带 appId 时生成 bot open 链接，缺 appId 退回通用入口", () => {
  assert.equal(botEntryUrl("cli_x"), "https://applink.feishu.cn/client/bot/open?appId=cli_x");
  assert.equal(botEntryUrl(), "https://applink.feishu.cn/client/chat/open");
});

test("daemon 未就绪时把原因摆到标题上，且不会静默跳过", async () => {
  const dir = tmpDir();
  try {
    withCreds(dir);
    // pid 指向一个肯定不存在的进程 → stopped，且原因里带 pid
    writeFileSync(join(dir, "daemon.pid"), "999999\n");
    const ctx = fakeCtx(["取消"]);
    await runWizard(ctx, { configDir: dir, noSpawn: true });
    const daemonAsk = ctx.asked.find((a) => a.includes("常驻服务没在运行"));
    assert.ok(daemonAsk, `应询问 daemon 启动：${ctx.asked.join(" | ")}`);
    assert.match(daemonAsk ?? "", /pid=999999/);
    // 没走到 owner：不该生成绑定码
    assert.equal(existsSync(join(dir, "bind-code.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
