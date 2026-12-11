import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bucketOf,
  decodeScope,
  decodeSessionDir,
  displayName,
  encodeScope,
  filterProjects,
  groupByProject,
  groupByTime,
  listByCwd,
  orderedProjects,
  parseSearchQuery,
  parseSessionFile,
  scanSessions,
  searchIndex,
} from "../src/core/session-index";

function writeSession(root: string, dir: string, file: string, lines: unknown[]): string {
  const d = join(root, dir);
  mkdirSync(d, { recursive: true });
  const p = join(d, file);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

const HDR = (id: string, cwd: string) => ({ type: "session", version: 3, id, timestamp: "2026-12-07T00:00:00.000Z", cwd });
const U = (id: string, parentId: string | null, text: string) => ({ type: "message", id, parentId, message: { role: "user", content: [{ type: "text", text }] } });
const A = (id: string, parentId: string, text: string) => ({ type: "message", id, parentId, message: { role: "assistant", content: [{ type: "text", text }] } });

test("decodeSessionDir：目录名解码是有损的（仅作 header.cwd 缺失时的兵底）", () => {
  assert.equal(decodeSessionDir("--Users-sny-01_work-02_code--"), "/Users/sny/01_work/02_code");
  // 有损：pi 把 / 编成 -，原路径里的 - （如 pi-plugins）和 _ 无法区分
  assert.equal(decodeSessionDir("--Users-sny-01_work-02_code-39_pi-pi-plugins--"), "/Users/sny/01_work/02_code/39_pi/pi/plugins");
  assert.equal(decodeSessionDir("plain"), "plain");
});

test("parseSessionFile：提取 id/cwd/messageCount/首条/指纹/分支数/压缩数", () => {
  const root = mkdtempSync(join(tmpdir(), "idx-"));
  try {
    const p = writeSession(root, "--w-proj--", "a.jsonl", [
      HDR("sess-1", "/w/proj"),
      U("u1", null, "第一个问题"),
      A("a1", "u1", "回答"),
      A("a2", "u1", "另一个分支"), // u1 有两个孩子 → 1 个分支点
      { type: "compaction", id: "cp", parentId: "a1" },
      { type: "session_info", id: "si", parentId: "cp", name: "我的会话" },
    ]);
    const e = parseSessionFile(p)!;
    assert.equal(e.id, "sess-1");
    assert.equal(e.cwd, "/w/proj");
    assert.equal(e.messageCount, 3);
    assert.equal(e.firstMessage, "第一个问题");
    assert.equal(e.branchCount, 1);
    assert.equal(e.compactionCount, 1);
    assert.equal(e.name, "我的会话");
    assert.ok(e.fingerprint.size > 0);
    assert.ok(e.fingerprint.mtimeMs > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseSessionFile：损坏行跳过、无 header 返回 undefined、空文件返回 undefined", () => {
  const root = mkdtempSync(join(tmpdir(), "idx-"));
  try {
    const good = writeSession(root, "--w-p--", "g.jsonl", [HDR("s", "/w/p"), U("u1", null, "q")]);
    writeFileSync(good, `${JSON.stringify(HDR("s", "/w/p"))}\n{"broken":\n${JSON.stringify(U("u1", null, "q"))}\n`);
    const e = parseSessionFile(good)!;
    assert.equal(e.messageCount, 1, "损坏行跳过，正常行仍统计");

    const noHeader = writeSession(root, "--w-p--", "n.jsonl", [U("u1", null, "q")]);
    assert.equal(parseSessionFile(noHeader), undefined);

    const empty = writeSession(root, "--w-p--", "e.jsonl", []);
    assert.equal(parseSessionFile(empty), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanSessions：遍历目录树、跳过非 jsonl 与非目录", () => {
  const root = mkdtempSync(join(tmpdir(), "idx-"));
  try {
    writeSession(root, "--w-a--", "1.jsonl", [HDR("s1", "/w/a"), U("u1", null, "q1")]);
    writeSession(root, "--w-b--", "2.jsonl", [HDR("s2", "/w/b"), U("u1", null, "q2")]);
    writeFileSync(join(root, "stray.jsonl"), JSON.stringify(HDR("s3", "/w/x")) + "\n");
    writeFileSync(join(root, "--w-a--", "notes.txt"), "ignore");
    const all = scanSessions(root);
    assert.equal(all.length, 2, "只扫子目录里的 jsonl");
    assert.deepEqual(all.map((e) => e.id).sort(), ["s1", "s2"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanSessions：不存在的根目录返回空数组", () => {
  assert.deepEqual(scanSessions("/nonexistent/dir/xyz"), []);
});

test("searchIndex：只搜会话名 + 首条消息，项目路径不参与（那是 /project 的字段）", () => {
  const mk = (over: any) => ({ id: "s", path: "/p", cwd: "/w/proj", messageCount: 1, firstMessage: "", fingerprint: { size: 1, mtimeMs: 1 }, branchCount: 0, compactionCount: 0, ...over });
  const entries = [
    mk({ id: "a", name: "deploy 修复", firstMessage: "无关", cwd: "/w/x" }),
    mk({ id: "b", firstMessage: "看看 deploy.ts", cwd: "/w/y" }),
    mk({ id: "c", firstMessage: "无关", cwd: "/w/deploy" }),
    mk({ id: "d", name: "别的", firstMessage: "别的", cwd: "/w/z" }),
  ];
  const hits = searchIndex(entries, "DEPLOY");
  // c 的 cwd 里虽然有 deploy，但会话搜索不再看项目路径 → 不命中（搜项目请用 /project）
  assert.deepEqual(hits.map((h) => [h.entry.id, h.field]), [["a", "name"], ["b", "firstMessage"]]);
  assert.deepEqual(searchIndex(entries, "  "), []);
});

test("groupByProject + listByCwd：按项目分组、组内与列表均按修改时间倒序", () => {
  const mk = (id: string, cwd: string, modified: string) => ({ id, path: `/p/${id}`, cwd, messageCount: 1, firstMessage: "", fingerprint: { size: 1, mtimeMs: 1 }, branchCount: 0, compactionCount: 0, modified });
  const entries = [mk("a", "/w/p1", "2026-12-01T00:00:00Z"), mk("b", "/w/p1", "2026-12-05T00:00:00Z"), mk("c", "/w/p2", "2026-12-03T00:00:00Z")];
  const g = groupByProject(entries);
  assert.equal(g.size, 2);
  assert.deepEqual(g.get("/w/p1")!.map((e) => e.id), ["b", "a"]);
  assert.deepEqual(listByCwd(entries, "/w/p1").map((e) => e.id), ["b", "a"]);
});

test("scanSessions 带缓存：未变动的文件不重新解析，只补解析新增/变动项", () => {
  const root = mkdtempSync(join(tmpdir(), "idx-cache-"));
  try {
    const a = writeSession(root, "--w-a--", "a.jsonl", [HDR("sa", "/w/a"), U("u1", null, "第一版")]);
    writeSession(root, "--w-b--", "b.jsonl", [HDR("sb", "/w/b"), U("u1", null, "b 的内容")]);

    const cache = new Map();
    const first = scanSessions(root, cache);
    assert.equal(first.length, 2);
    assert.equal(cache.size, 2);

    // 缓存命中：返回的条目对象应是同一个引用（证明没重新解析）
    const second = scanSessions(root, cache);
    assert.equal(second.length, 2);
    const byId = new Map(second.map((e) => [e.id, e]));
    assert.equal(byId.get("sa"), first.find((e) => e.id === "sa"));

    // 改动一个文件（mtime 变化）：只有它被重新解析
    writeSession(root, "--w-a--", "a.jsonl", [HDR("sa", "/w/a"), U("u1", null, "第二版"), A("a1", "u1", "回答")]);
    const third = scanSessions(root, cache);
    const a3 = third.find((e) => e.id === "sa")!;
    assert.notEqual(a3, first.find((e) => e.id === "sa"));
    assert.equal(a3.messageCount, 2);
    assert.equal(third.find((e) => e.id === "sb"), first.find((e) => e.id === "sb"));

    // 删除文件：条目消失，缓存同步收缩
    rmSync(a);
    const fourth = scanSessions(root, cache);
    assert.deepEqual(fourth.map((e) => e.id), ["sb"]);
    assert.equal(cache.size, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("displayName：会话文件名（<时间戳>_<uuid>）不直接露给用户", () => {
  const mk = (over: any) => ({ id: "s", path: "/p/x.jsonl", cwd: "/w", messageCount: 1, firstMessage: "", fingerprint: { size: 1, mtimeMs: 1 }, branchCount: 0, compactionCount: 0, ...over });
  // 命名优先
  assert.equal(displayName(mk({ name: "发布脚本" }), "/p/x.jsonl"), "发布脚本");
  // 其次首条消息（截断 30）
  assert.equal(displayName(mk({ firstMessage: "帮我看下这个报错" }), "/p/x.jsonl"), "帮我看下这个报错");
  assert.equal(displayName(mk({ firstMessage: "汉".repeat(40) }), "/p/x.jsonl").length, 31);
  // 都没有：pi 的默认文件名 → 友好占位，而不是那串 id
  assert.equal(displayName(mk({}), "/p/2026-12-08T00-25-37-802Z_01a2530a-ab09-7265-ada9-550dcdbf06a3.jsonl"), "新会话（未命名）");
  assert.equal(displayName(mk({}), "/p/01a2530a-ab09-7265-ada9-550dcdbf06a3.jsonl"), "新会话（未命名）");
  // 有意义的名字照用
  assert.equal(displayName(mk({}), "/p/我的会话.jsonl"), "我的会话");
  // 未绑定
  assert.equal(displayName(undefined, undefined), "（未绑定）");
});

test("bucketOf：按本地日历日分桶（今天/昨天/本周/本月/更早）", () => {
  const now = new Date(2026, 11, 9, 15, 0, 0).getTime(); // 2026-12-09 15:00 本地
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m, d, h).toISOString();
  assert.equal(bucketOf(at(2026, 11, 9), now), "today");
  assert.equal(bucketOf(at(2026, 11, 9, 0), now), "today", "当天 00:00 仍算今天");
  assert.equal(bucketOf(at(2026, 11, 8, 23), now), "yesterday");
  assert.equal(bucketOf(at(2026, 11, 5), now), "week");
  assert.equal(bucketOf(at(2026, 10, 20), now), "month");
  assert.equal(bucketOf(at(2026, 9, 1), now), "earlier");
  assert.equal(bucketOf(undefined, now), "earlier", "缺失时间归「更早」");
  assert.equal(bucketOf("not-a-date", now), "earlier");
});

test("groupByTime：桶按时间序、桶内保持入参顺序、空桶不出现", () => {
  const now = new Date(2026, 11, 9, 15).getTime();
  const mk = (id: string, modified: string) => ({ id, path: `/p/${id}`, cwd: "/w", messageCount: 1, firstMessage: "", fingerprint: { size: 1, mtimeMs: 1 }, branchCount: 0, compactionCount: 0, modified });
  const entries = [mk("a", new Date(2026, 11, 9, 10).toISOString()), mk("b", new Date(2026, 11, 8, 10).toISOString()), mk("c", new Date(2026, 9, 1).toISOString())];
  const g = groupByTime(entries, now);
  assert.deepEqual(g.map((x) => x.label), ["今天", "昨天", "更早"], "本周/本月没有条目就不出现");
  assert.deepEqual(g.map((x) => x.entries.map((e) => e.id)), [["a"], ["b"], ["c"]]);
});

test("parseSearchQuery + searchIndex：多词 AND、字段限定", () => {
  const mk = (over: any) => ({ id: "s", path: "/p", cwd: "/w/proj", messageCount: 1, firstMessage: "", fingerprint: { size: 1, mtimeMs: 1 }, branchCount: 0, compactionCount: 0, ...over });
  const entries = [
    mk({ id: "a", name: "部署回归清单", firstMessage: "无关", cwd: "/w/x" }),
    mk({ id: "b", name: "别的", firstMessage: "做部署，然后跑回归", cwd: "/w/y" }),
    mk({ id: "c", name: "只有部署", firstMessage: "回归在别处", cwd: "/w/z" }),
    mk({ id: "d", name: "无关", firstMessage: "无关", cwd: "/w/pi-plugins" }),
  ];
  // 多词 AND 必须在同一字段内命中：a 的 name 含两词 → 命中；c 的名字只有「部署」、首条只有「回归」→ 不命中
  assert.deepEqual(searchIndex(entries, "部署 回归").map((h) => h.entry.id), ["a", "b"]);
  // 字段限定
  assert.deepEqual(searchIndex(entries, "@name 部署").map((h) => h.entry.id), ["a", "c"]);
  // @path 已不是字段：整串当普通词（项目路径属于 /project 那一层）
  assert.deepEqual(searchIndex(entries, "@path pi-plugins"), []);
  assert.deepEqual(searchIndex(entries, "@first 回归").map((h) => h.entry.id), ["b", "c"], "c 的首条消息也含「回归」");
  // 空查询 → 返回空
  assert.deepEqual(searchIndex(entries, "   "), []);
});

test("orderedProjects + filterProjects：按组内最新会话排序，只按项目名/路径过滤", () => {
  const mk = (id: string, cwd: string, modified: string, first: string) => ({ id, path: `/p/${id}`, cwd, messageCount: 1, firstMessage: first, fingerprint: { size: 1, mtimeMs: 1 }, branchCount: 0, compactionCount: 0, modified });
  const entries = [
    mk("a1", "/w/pi-plugins", "2026-12-01T00:00:00Z", "部署回归"),
    mk("a2", "/w/pi-plugins", "2026-12-09T00:00:00Z", "另一条"),
    mk("b1", "/w/other", "2026-12-05T00:00:00Z", "看看回放"),
  ];
  const ordered = orderedProjects(entries);
  assert.deepEqual(ordered.map(([dir]) => dir), ["/w/pi-plugins", "/w/other"], "按组内最新会话倒序");

  // 项目名 / 路径命中
  assert.deepEqual(filterProjects(ordered, "pi-plugins").map(([dir]) => dir), ["/w/pi-plugins"]);
  assert.deepEqual(filterProjects(ordered, "/w/other").map(([dir]) => dir), ["/w/other"]);
  // 多词 AND
  assert.deepEqual(filterProjects(ordered, "w pi").map(([dir]) => dir), ["/w/pi-plugins"]);
  assert.deepEqual(filterProjects(ordered, "pi other"), []);
  // 组内会话名/首条消息不参与：这正是「搜项目却搜出会话」那个词不达意的坑
  assert.deepEqual(filterProjects(ordered, "部署回归"), []);
  // 空关键词 = 不过滤
  assert.equal(filterProjects(ordered, undefined).length, 2);
  assert.equal(filterProjects(ordered, "  ").length, 2);
});

test("encodeScope/decodeScope：跨项目 = all，否则 base64url 往返（路径含中文/空格也不能丢）", () => {
  assert.equal(encodeScope(), "all");
  assert.equal(encodeScope(""), "all");
  assert.equal(decodeScope("all"), undefined);
  const cwd = "/Users/sny/01_work/项目 A/pi-plugins";
  const enc = encodeScope(cwd);
  assert.match(enc, /^[A-Za-z0-9_-]+$/, "必须只含 base64url 字符（要塞进 input.name）");
  assert.equal(decodeScope(enc), cwd);
  assert.equal(decodeScope(""), undefined);
});
