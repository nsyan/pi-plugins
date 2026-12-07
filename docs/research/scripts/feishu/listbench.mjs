import { SessionManager } from "/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const t0=Date.now();
const all=await SessionManager.listAll();
const t1=Date.now();
let bytes=0, named=0, projects=new Set();
for(const s of all){ bytes+=(s.allMessagesText?.length??0); if(s.name) named++; projects.add(s.cwd); }
console.log({sessions:all.length, projects:projects.size, named, allMessagesTextChars:bytes, elapsedMs:t1-t0});
