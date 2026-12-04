// test/redis.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { splitCommand, shapeResult } from "../src/dialects/kv-dialect.js";
import { redisDialect } from "../src/dialects/redis.js";

describe("splitCommand", () => {
  it("splits with quoted args", () => {
    assert.deepEqual(splitCommand(`SET mykey "hello world"`), ["SET", "mykey", "hello world"]);
  });
});

describe("redis isAllowed", () => {
  it("allows GET in readonly", () => {
    assert.equal(redisDialect.isAllowed("GET foo", true).ok, true);
  });
  it("denies SET in readonly", () => {
    assert.equal(redisDialect.isAllowed("SET foo 1", true).ok, false);
  });
  it("always denies FLUSHALL even when writable", () => {
    const v = redisDialect.isAllowed("FLUSHALL", false);
    assert.equal(v.ok, false);
  });
  it("marks SET as write when writable", () => {
    const v = redisDialect.isAllowed("SET foo 1", false);
    assert.equal(v.ok, true);
    assert.equal(v.isWrite, true);
  });
  it("denies CONFIG/SHUTDOWN regardless of mode", () => {
    assert.equal(redisDialect.isAllowed("CONFIG GET maxmemory", false).ok, false);
    assert.equal(redisDialect.isAllowed("SHUTDOWN", false).ok, false);
  });
  it("classifies PING/TIME as read even in writable mode（不再误判为写）", () => {
    const ping = redisDialect.isAllowed("PING", false);
    assert.equal(ping.ok, true);
    assert.equal(ping.isWrite, false);
    assert.equal(redisDialect.isAllowed("TIME", false).isWrite, false);
  });
});

// SELECT 是会话级切库，不是写：可写模式不要 reason/审计，只读模式也不能拦；
// 但 `SELECT 15 FLUSHALL` 这种前缀夹带必须按剩余命令判定，不能整体放行。
describe("redis SELECT 切库判定", () => {
  it("可写模式下 SELECT 15 不判为写", () => {
    const v = redisDialect.isAllowed("SELECT 15", false);
    assert.equal(v.ok, true);
    assert.equal(v.isWrite, false);
  });
  it("只读模式下 SELECT 15 仍放行（否则切库功能在只读连接上不可用）", () => {
    const v = redisDialect.isAllowed("SELECT 15", true);
    assert.equal(v.ok, true);
    assert.equal(v.isWrite, false);
  });
  it("SELECT 前缀后的只读命令按只读判定", () => {
    const v = redisDialect.isAllowed("SELECT 3 SCAN 0 COUNT 10", true);
    assert.equal(v.ok, true);
    assert.equal(v.isWrite, false);
    assert.match(v.summary ?? "", /^SELECT 3 SCAN/);
  });
  it("SELECT 前缀夹带写命令时按写判定（只读模式必须拦）", () => {
    const v = redisDialect.isAllowed("SELECT 15 SET k v", true);
    assert.equal(v.ok, false);
    assert.equal(v.isWrite, true);
  });
  it("SELECT 前缀夹带恒拒命令仍硬拒", () => {
    assert.equal(redisDialect.isAllowed("SELECT 15 FLUSHALL", false).ok, false);
    assert.equal(redisDialect.isAllowed("SELECT 15 CONFIG GET maxmemory", false).ok, false);
  });
  it("库号缺失/越界/非数字直接拒", () => {
    assert.equal(redisDialect.isAllowed("SELECT", false).ok, false);
    assert.equal(redisDialect.isAllowed("SELECT 16", false).ok, false);
    assert.equal(redisDialect.isAllowed("SELECT abc", false).ok, false);
  });
  it("SELECT 不在命令开头时给出明确提示", () => {
    const v = redisDialect.isAllowed("SCAN 0 SELECT 15", false);
    assert.equal(v.ok, false);
    assert.match(v.reason ?? "", /开头/);
  });
  it("SCAN 家族（SSCAN/HSCAN/ZSCAN）按只读处理", () => {
    for (const c of ["SSCAN s 0", "HSCAN h 0", "ZSCAN z 0"]) {
      assert.equal(redisDialect.isAllowed(c, true).ok, true, c);
    }
  });
});

// 结果形状回归锁：不再统一套「1 行 1 列 result」的关系型表壳
describe("redis shapeResult", () => {
  it("SCAN 拆成 cursor/key 两列，元素逐行展开", () => {
    const { columns, rows } = shapeResult(["SCAN", "0", "COUNT", "2"], ["17", ["k1", "k2"]]);
    assert.deepEqual(columns, ["cursor", "key"]);
    assert.deepEqual(rows, [["17", "k1"], ["17", "k2"]]);
  });
  it("SCAN 空结果保留游标一行，便于继续翻页", () => {
    const { columns, rows } = shapeResult(["SCAN", "42"], ["0", []]);
    assert.deepEqual(columns, ["cursor", "key"]);
    assert.deepEqual(rows, [["0", "(空)"]]);
  });
  it("HSCAN 拆成 cursor/field/value 三列", () => {
    const { columns, rows } = shapeResult(["HSCAN", "h", "0"], ["0", ["f1", "v1", "f2", "v2"]]);
    assert.deepEqual(columns, ["cursor", "field", "value"]);
    assert.deepEqual(rows, [["0", "f1", "v1"], ["0", "f2", "v2"]]);
  });
  it("HGETALL 列名与实际列数一致（field/value）", () => {
    const { columns, rows } = shapeResult(["HGETALL", "h"], ["a", "1", "b", "2"]);
    assert.deepEqual(columns, ["field", "value"]);
    assert.deepEqual(rows, [["a", "1"], ["b", "2"]]);
  });
  it("ZRANGE WITHSCORES 配对为 member/score", () => {
    const { columns, rows } = shapeResult(["ZRANGE", "z", "0", "-1", "WITHSCORES"], ["m1", "1", "m2", "2"]);
    assert.deepEqual(columns, ["member", "score"]);
    assert.deepEqual(rows, [["m1", "1"], ["m2", "2"]]);
  });
  it("INFO 多行文本按行展开，不塞进单个单元格", () => {
    const { columns, rows } = shapeResult(["INFO"], "a:1\r\nb:2\r\n");
    assert.deepEqual(columns, ["value"]);
    assert.deepEqual(rows, [["a:1"], ["b:2"]]);
  });
  it("单值命令（DBSIZE）保持 value 单列", () => {
    const { columns, rows } = shapeResult(["DBSIZE"], 4);
    assert.deepEqual(columns, ["value"]);
    assert.deepEqual(rows, [[4]]);
  });
});

// executeOn：SELECT 前缀必须真落到建连的 dbIndex 上，否则「切库」只是标签
 describe("redis executeOn 的 SELECT 前缀", () => {
  interface ExecResult { success: boolean; columns?: string[]; rows?: unknown[][] }

  async function run(sql: string): Promise<{ configs: unknown[]; cmds: string[][]; result: ExecResult }> {
    const configs: unknown[] = [];
    const cmds: string[][] = [];
    const patched = redisDialect as unknown as {
      withConnection: (config: unknown, fn: (conn: unknown) => Promise<unknown>) => Promise<unknown>;
      doSendCommand: (client: unknown, args: string[]) => Promise<unknown>;
    };
    const origSend = patched.doSendCommand;
    patched.withConnection = (config, fn) => { configs.push(config); return fn({ client: {} }); };
    patched.doSendCommand = async (_client, args) => {
      cmds.push(args);
      if (args[0] === "DBSIZE") return 7;
      if (args[0] === "SCAN") return ["0", ["k1"]];
      return "ok";
    };
    try {
      const result = await (redisDialect as unknown as {
        executeOn: (c: unknown, s: string, o: unknown) => Promise<ExecResult>;
      }).executeOn({ host: "h", dbIndex: 0 }, sql, { readonly: true, maxRows: 100, timeoutSec: 5 });
      return { configs, cmds, result };
    } finally {
      delete (patched as { withConnection?: unknown }).withConnection;
      patched.doSendCommand = origSend;
    }
  }

  it("SELECT 15 SCAN ... 用 dbIndex=15 建连，且发给服务端的是 SCAN", async () => {
    const { configs, cmds, result } = await run("SELECT 15 SCAN 0 COUNT 10");
    assert.equal((configs[0] as { dbIndex?: number }).dbIndex, 15);
    assert.deepEqual(cmds, [["SCAN", "0", "COUNT", "10"]]);
    assert.deepEqual(result.columns, ["cursor", "key"]);
  });
  it("单独 SELECT 15 回报库号与 key 数", async () => {
    const { configs, cmds, result } = await run("SELECT 15");
    assert.equal((configs[0] as { dbIndex?: number }).dbIndex, 15);
    assert.deepEqual(cmds, [["DBSIZE"]]);
    assert.deepEqual(result.columns, ["db", "dbsize"]);
    assert.deepEqual(result.rows, [[15, 7]]);
  });
});

// SCAN 调用形态回归锁：ioredis 的 scan 重载要求 MATCH/COUNT 固定次序、不能靠 spread 拼参，
// 而 Redis 的 SCAN 命令不区分选项顺序——此处同时锁住「调用形态」与「LIKE→通配 的转换」。
describe("redis listTables 的 SCAN 采样", () => {
  interface TableRow { name: string; type: string; description: string }
  interface ListResult { success: boolean; tables?: TableRow[] }

  async function runListTables(pattern?: string): Promise<{ calls: unknown[][]; result: ListResult }> {
    const calls: unknown[][] = [];
    const fakeClient = {
      dbsize: async () => 3,
      scan: async (...args: unknown[]) => { calls.push(args); return ["0", ["k1", "k2"]]; },
      type: async () => "string",
    };
    const patched = redisDialect as unknown as {
      withConnection: (config: unknown, fn: (conn: unknown) => Promise<unknown>) => Promise<unknown>;
    };
    patched.withConnection = (_config, fn) => fn({ client: fakeClient });
    try {
      const result = await (redisDialect as unknown as { listTables: (c: unknown, p?: string) => Promise<ListResult> })
        .listTables({}, pattern);
      return { calls, result };
    } finally {
      // 删除实例上的覆盖，落回基类原型方法（避免污染其它用例）
      delete (patched as { withConnection?: unknown }).withConnection;
    }
  }

  it("无 pattern 时以 (cursor, COUNT, 100) 调用", async () => {
    const { calls, result } = await runListTables();
    assert.deepEqual(calls, [["0", "COUNT", 100]]);
    assert.equal(result.success, true);
    assert.equal(result.tables?.[0]?.name, "string");
    assert.equal(result.tables?.[0]?.type, "KEYSPACE");
  });

  it("有 pattern 时把 LIKE 通配转成 SCAN 通配，并按 MATCH 在前的次序调用", async () => {
    const { calls } = await runListTables("user_%");
    assert.deepEqual(calls, [["0", "MATCH", "user?*", "COUNT", 100]]);
  });
});
