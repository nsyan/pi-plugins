import { renderSession, paginate } from "./replay.mjs";
import { execSync } from "node:child_process";
const files = execSync(`find ~/.pi/agent/sessions -name '*.jsonl'`).toString().trim().split("\n");
let biggest=null, max=0;
for (const f of files) {
  const n = execSync(`grep -c '"type":"message"' "${f}" || true`).toString().trim();
  if (Number(n) > max) { max = Number(n); biggest = f; }
}
console.log("最大会话:", max, "条 message,", biggest);
const t0 = Date.now();
const r = renderSession(biggest);
const t1 = Date.now();
const pages = paginate(r.blocks);
const t2 = Date.now();
console.log(`render ${t1-t0}ms, paginate ${t2-t1}ms, blocks=${r.blocks.length}, pages=${pages.length}, 总字节=${pages.reduce((a,b)=>a+b.length,0)}`);
