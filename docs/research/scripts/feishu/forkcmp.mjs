import { SessionManager } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const f="/Users/sny/.pi/agent/sessions/--Users-sny-01_work-02_code-34_gacydmx-2026hsy8.1--/2026-11-05T07-06-06-565Z_01a1aa87-7565-775e-93eb-207ac20f74d5.jsonl";
const sm = SessionManager.open(f);
const all = sm.getEntries(), br = sm.getBranch();
console.log("全部:", all.length, "当前分支:", br.length, "被丢弃的分支条目:", all.length-br.length);
// 列出所有叶子（没有子节点的条目）
const hasChild = new Set(all.map(x=>x.parentId).filter(Boolean));
const leaves = all.filter(x=>!hasChild.has(x.id));
console.log("叶子数:", leaves.length, leaves.map(l=>({id:l.id, role:l.message?.role, ts:l.timestamp})));
// 每个叶子各自的历史长度
for (const l of leaves) {
  const path=[]; let cur=l;
  const byId=new Map(all.map(x=>[x.id,x]));
  while(cur){ path.push(cur); cur = cur.parentId ? byId.get(cur.parentId) : null; }
  const users = path.filter(x=>x.message?.role==="user").length;
  console.log(`  叶子 ${l.id}: 路径 ${path.length} 条, 用户消息 ${users} 条`);
}
