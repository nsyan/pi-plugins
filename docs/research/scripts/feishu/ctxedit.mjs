import { SessionManager, buildSessionProjection, buildContextEntries } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const file = "/Users/sny/.pi/agent/sessions/--Users-sny-01_work-02_code-41_github-pi-web--/2026-10-01T15-07-38-256Z_01a0f801-bb90-7694-a7db-1684c6623d94.jsonl";
const sm = SessionManager.open(file);
const raw = sm.getEntries().filter(e=>e.type==="message").length;
const ctx = buildContextEntries(sm.getEntries());
const proj = buildSessionProjection(sm.getEntries());
console.log("原始 message 条目:", raw);
console.log("buildContextEntries（压缩感知）:", ctx.filter(e=>e.type==="message").length);
console.log("projection.entries:", proj.entries.length, "projection.messages:", proj.messages.length);
console.log("context_edit 条目:", sm.getEntries().filter(e=>e.type==="context_edit").map(e=>({target:e.targetId, omits: e.replacement===null})));
// 对比：被 edit 的那条在 projection 里变成了什么
const edited = sm.getEntries().find(e=>e.type==="context_edit");
if (edited) {
  const src = sm.getEntry(edited.targetId);
  console.log("被编辑条目 role:", src?.message?.role, "原内容前 80:", JSON.stringify(src?.message?.content).slice(0,80));
  const pe = proj.entries.find(x=>x.sourceEntry.id===edited.targetId);
  console.log("投影后 messages:", pe ? pe.messages.length : "被剔除");
}
