import { SessionManager } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { execSync } from "node:child_process";
const files = execSync(`find ~/.pi/agent/sessions -name '*.jsonl'`).toString().trim().split("\n");
let withComp=0, withFork=0, maxMsgs=0, sampleComp=null, sampleFork=null;
for (const f of files) {
  try {
    const e = SessionManager.open(f).getEntries();
    const byParent = new Map();
    for (const x of e) { const p = x.parentId ?? "ROOT"; if(!byParent.has(p)) byParent.set(p,[]); byParent.get(p).push(x.id); }
    const forks = [...byParent.values()].filter(c=>c.length>1).length;
    const comp = e.filter(x=>x.type==="compaction").length;
    const msgs = e.filter(x=>x.type==="message").length;
    if (comp) { withComp++; if(!sampleComp) sampleComp=f; }
    if (forks) { withFork++; if(!sampleFork) sampleFork=f; }
    if (msgs>maxMsgs) maxMsgs=msgs;
  } catch {}
}
console.log({total:files.length, withCompaction:withComp, withFork, maxMessages:maxMsgs});
console.log("sampleComp:", sampleComp);
console.log("sampleFork:", sampleFork);
