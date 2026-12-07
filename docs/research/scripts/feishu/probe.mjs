import { chromium } from 'playwright';

const pages = [
  ['supervision/case-loss','警情流失'],
  ['supervision/bail','取保候审保证金'],
  ['eco-policing/night-dump','夜间跨区域倾倒预警'],
  ['data-center/libraries/case','案件库'],
  ['eco-policing/night-behavior','重点人员夜间行为异常预警'],
];

const b = await chromium.launch();
const ctx = await b.newContext({ viewport:{width:1600,height:1000} });
const p = await ctx.newPage();
await p.goto('http://localhost:3011/', { waitUntil:'domcontentloaded' });
await p.waitForTimeout(3000);
// login if needed
if (p.url().includes('login') || await p.locator('input').count() > 0) {
  try {
    const inputs = p.locator('input');
    await inputs.nth(0).fill('admin');
    await inputs.nth(1).fill('JsHx@246!#');
    await p.locator('button[type=submit], .el-button--primary').first().click();
    await p.waitForTimeout(4000);
  } catch(e){ console.log('login err', e.message); }
}
for (const [route,name] of pages) {
  await p.goto(`http://localhost:3011/#/police/${route}`, { waitUntil:'domcontentloaded' });
  await p.waitForTimeout(3500);
  const info = await p.evaluate(() => {
    const out = [];
    document.querySelectorAll('.el-table').forEach((t, ti) => {
      const ths = t.querySelectorAll('thead th');
      ths.forEach((th) => {
        const cs = getComputedStyle(th);
        const cell = th.querySelector('.cell');
        const ccs = cell ? getComputedStyle(cell) : null;
        out.push({
          t: ti,
          cls: th.className,
          leaf: th.classList.contains('is-leaf'),
          label: (cell?.textContent||'').trim().slice(0,12),
          thColor: cs.color, thBorderBottom: `${cs.borderBottomWidth} ${cs.borderBottomStyle} ${cs.borderBottomColor}`,
          thWeight: cs.fontWeight, thBg: cs.backgroundColor,
          cellColor: ccs?.color, cellWeight: ccs?.fontWeight, cellSize: ccs?.fontSize,
        });
      });
    });
    return out;
  });
  console.log('#####', name, route);
  const seen = new Set();
  for (const r of info) {
    const k = JSON.stringify([r.leaf,r.thColor,r.thBorderBottom,r.thWeight,r.cellColor,r.cellWeight,r.cellSize]);
    if (seen.has(k)) continue; seen.add(k);
    console.log(JSON.stringify(r));
  }
  await p.screenshot({ path: `/tmp/shot-${route.replace(/\//g,'_')}.png`, fullPage:false });
}
await b.close();
