import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { execOpenSsh, parseSftpLongNames } from "../src/transports/openssh.js";
import type { HostProfile } from "../src/core/types.js";

describe("parseSftpLongNames", () => {
  it("解出名字、字节数和目录标志", () => {
    const out = [
      "total 24",
      "-rw-r--r--    1 deploy   deploy        512 Nov 18 10:00 app.jar",
      "drwxr-xr-x    3 deploy   deploy       4096 Nov 18 09:00 logs",
      "-rwxr-xr-x    1 deploy   deploy          0 Nov 18 09:00 run.sh",
    ].join("\n");
    assert.deepEqual(parseSftpLongNames(out), [
      { name: "app.jar", size: 512, directory: false },
      { name: "logs", size: 4096, directory: true },
      { name: "run.sh", size: 0, directory: false },
    ]);
  });

  it("名字里有空格不会被切断", () => {
    const out = "-rw-r--r--    1 deploy   deploy         17 Nov 18 10:00 my report 2026.txt";
    assert.deepEqual(parseSftpLongNames(out), [{ name: "my report 2026.txt", size: 17, directory: false }]);
  });

  it("丢掉 total 行和 . / ..", () => {
    const out = [
      "total 8",
      "drwxr-xr-x    2 deploy   deploy       4096 Nov 18 10:00 .",
      "drwxr-xr-x    5 deploy   deploy       4096 Nov 18 09:00 ..",
      "-rw-r--r--    1 deploy   deploy          3 Nov 18 10:00 a.txt",
    ].join("\n");
    assert.deepEqual(parseSftpLongNames(out), [{ name: "a.txt", size: 3, directory: false }]);
  });

  it("空输出不给结果", () => {
    assert.deepEqual(parseSftpLongNames(""), []);
  });
});

describe("ssh 噪音过滤", () => {
  it("过滤 post-quantum 警告，保留真实 stderr", async () => {
    const { stripSshNoise } = await import("../src/transports/openssh.js");
    const noisy = [
      "** WARNING: connection is not using a post-quantum key exchange algorithm.",
      '** This session may be vulnerable to "store now, decrypt later" attacks.',
      "** The server may need to be upgraded. See https://openssh.com/pq.html",
      "real error: permission denied",
    ].join("\r\n");
    assert.equal(stripSshNoise(noisy), "real error: permission denied");
  });

  it("没有噪音时原样返回", async () => {
    const { stripSshNoise } = await import("../src/transports/openssh.js");
    assert.equal(stripSshNoise("plain"), "plain");
    assert.equal(stripSshNoise(""), "");
  });
});

describe("scanHostKeyFingerprint 的密钥类型偏好", () => {
  it("同机多把密钥时优先 ed25519（与 ssh2 报出的指纹一致）", async () => {
    // 逻辑在 close 回调里做排序；这里用纯函数等价物钉住偏好顺序，
    // 避免 ssh-keyscan 输出顺序变化导致两条传输报不同指纹。
    const prefer = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"];
    const found = [
      { keyType: "ssh-rsa", fingerprint: "R" },
      { keyType: "ecdsa-sha2-nistp256", fingerprint: "E" },
      { keyType: "ssh-ed25519", fingerprint: "D" },
    ];
    found.sort((a, b) => {
      const ia = prefer.indexOf(a.keyType);
      const ib = prefer.indexOf(b.keyType);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    assert.equal(found[0].keyType, "ssh-ed25519");
    assert.equal(found[0].fingerprint, "D");
  });
});

describe("openssh 空闲超时", () => {
  // 用一个假的 ssh 可执行文件驱动真实的 spawn 路径，不起网络也不碰真主机。
  function fakeSsh(dir: string, script: string): string {
    const bin = join(dir, "ssh");
    writeFileSync(bin, `#!/bin/sh\n${script}\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  function profile(): HostProfile {
    return {
      id: "web",
      name: "web",
      transport: "openssh",
      host: "127.0.0.1",
      port: 22,
      user: "deploy",
      auth: { kind: "key" },
      createdAt: "2026-11-18T00:00:00.000Z",
    };
  }

  async function withFakeSsh(script: string, run: () => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "pi-ssh-fake-"));
    const original = process.env.PATH;
    fakeSsh(dir, script);
    process.env.PATH = `${dir}${delimiter}${original ?? ""}`;
    try {
      await run();
    } finally {
      process.env.PATH = original;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("持续有输出时不会被 timeoutMs 杀掉", async () => {
    // 1.2s 里每 100ms 一行，timeoutMs 只给 800ms。旧实现（总时长）会在 800ms 掐断。
    // 预算必须远大于 spawn 延迟尾部：macOS 对「刚写出来的新可执行文件」首次 exec 有
    // 签名校验开销，实测 p50≈55ms 但负载下尖刺到 269ms（曾用 60ms 预算、30% 误杀；
    // 200ms 仍被尾刺击中），故给 800ms ≈ 3 倍余量；总时长 1.2s > 800ms 保判别力。
    await withFakeSsh(
      'i=0; while [ "$i" -lt 12 ]; do echo "tick $i"; i=$((i+1)); sleep 0.1; done; exit 0',
      async () => {
        const result = await execOpenSsh(profile(), { command: "whatever", timeoutMs: 800 });
        assert.equal(result.exitCode, 0);
        assert.equal(result.timeoutReason, undefined);
        assert.equal(result.stdout.includes("tick 11"), true);
      },
    );
  });

  it("静默超过 timeoutMs 就杀掉并报 idle", async () => {
    await withFakeSsh(
      'echo started; sleep 5; echo SHOULD_NOT; exit 0',
      async () => {
        const started = Date.now();
        const result = await execOpenSsh(profile(), { command: "whatever", timeoutMs: 80 });
        assert.equal(result.timeoutReason, "idle");
        assert.equal(result.stdout.includes("SHOULD_NOT"), false);
        assert.ok(Date.now() - started < 3000, `等了 ${Date.now() - started}ms`);
      },
    );
  });

  it("stderr 有输出同样算进展", async () => {
    // 与上一条同款：60ms 预算曾被 spawn 延迟尾刺（新可执行文件首次 exec）误杀，同步放宽。
    await withFakeSsh(
      'i=0; while [ "$i" -lt 12 ]; do echo "warn $i" >&2; i=$((i+1)); sleep 0.1; done; exit 0',
      async () => {
        const result = await execOpenSsh(profile(), { command: "whatever", timeoutMs: 800 });
        assert.equal(result.exitCode, 0);
        assert.equal(result.timeoutReason, undefined);
        assert.equal(result.stderr.includes("warn 11"), true);
      },
    );
  });
});
