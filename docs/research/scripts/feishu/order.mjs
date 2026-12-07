import { SessionManager } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const sm = SessionManager.open("/Users/sny/.pi/agent/sessions/--Users-sny-01_work-02_code-41_github-pi-web--/2026-10-01T15-07-38-256Z_01a0f801-bb90-7694-a7db-1684c6623d94.jsonl");
const b = sm.getBranch();
console.log("getBranch 顺序:", b[0].timestamp, "→", b[b.length-1].timestamp, "（根→叶 = 时间正序 ✓）");
// 分叉时：getBranch 只给当前 leaf 路径，另一条分支不出现
const e = sm.getEntries();
const ids = new Set(b.map(x=>x.id));
console.log("全部 entries:", e.length, " 当前分支:", b.length, " 不在当前分支上的:", e.length-b.length);
