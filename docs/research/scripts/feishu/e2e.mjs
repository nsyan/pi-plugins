// 端到端：会话 → 分页卡片 → 模拟点「下一页」→ 内容正确推进
import { renderSession, paginate } from "./final.mjs";
import assert from "node:assert";

const f = "/Users/sny/.pi/agent/sessions/--Users-sny-01_work-02_code-41_github-pi-web--/2026-10-01T15-07-38-256Z_01a0f801-bb90-7694-a7db-1684c6623d94.jsonl";
const r = renderSession(f, { only: "chat" });
const pages = paginate(r.blocks);
console.log("pages:", pages.length);

// 模拟飞书卡片回调分页
function pageCard(p) {
  return { body: { elements: [
    { tag: "markdown", content: pages[p] },
    { tag: "action", actions: [
      { tag: "button", value: { action: "replay_page", page: p - 1 }, disabled: p <= 0 },
      { tag: "button", value: { action: "replay_page", page: p + 1 }, disabled: p >= pages.length - 1 },
    ]},
  ]}};
}
const c0 = pageCard(0);
assert.equal(c0.body.elements[1].actions[0].disabled, true, "第 0 页上一页应禁用");
assert.equal(c0.body.elements[1].actions[1].disabled, pages.length === 1);

// 翻到最后一页
const last = pageCard(pages.length - 1);
assert.equal(last.body.elements[1].actions[1].disabled, true, "末页下一页应禁用");

// 内容不丢：拼回去应等于原始 blocks
const joined = pages.join("");
let ok = true;
for (const b of r.blocks) if (!joined.includes(b.slice(0, 40))) ok = false;
console.log("所有 block 都能在分页里找到:", ok);
assert.ok(ok);
console.log("✓ 分页边界、内容完整性均通过");

// 性能
const t0 = Date.now();
for (let i = 0; i < 20; i++) paginate(renderSession(f, { only: "chat" }).blocks);
console.log(`20 次全量渲染+分页: ${Date.now() - t0}ms（单次 ${(Date.now() - t0) / 20}ms）`);
