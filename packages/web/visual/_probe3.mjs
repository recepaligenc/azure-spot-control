import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const AXE = require.resolve('axe-core/axe.min.js');
const PORT = 5197, BASE = `http://localhost:${PORT}/`;
const vite = spawn('pnpm', ['exec','vite','--port',String(PORT),'--strictPort'], { env:{...process.env,VITE_MOCK:'1'}, detached:true, stdio:'ignore' });
async function up(){const dl=Date.now()+30000;while(Date.now()<dl){try{const r=await fetch(BASE);if(r.ok)return;}catch{}await new Promise(s=>setTimeout(s,500));}throw 0;}
let b;
try{
  await up();
  b = await chromium.launch({ executablePath:'/usr/bin/google-chrome', args:['--no-sandbox'] });
  const page = await (await b.newContext({viewport:{width:1440,height:900}})).newPage();
  await page.goto(BASE,{waitUntil:'load'}); await page.waitForTimeout(500);
  await page.evaluate(()=>{localStorage.setItem('mock.role','admin');localStorage.setItem('mock.scenario','healthy');});
  await page.reload({waitUntil:'load'}); await page.waitForTimeout(1200);
  const main = page.getByRole('main');
  // open every box row until we find one whose detail shows the orange "not free" alert
  const cands = await main.locator('[role="button"], tr, a, button').all();
  let found=false;
  for (const c of cands){const t=(await c.textContent().catch(()=>''))||'';if(/box|vm|dev/i.test(t)&&t.length<60){try{await c.click({timeout:1000});await page.waitForTimeout(700);
    const alert = page.locator('[class*="Alert-root"]').filter({hasText:/not free|still bill/i}).first();
    if (await alert.isVisible().catch(()=>false)){found=true;
      const styles = await alert.evaluate(el=>{
        const root=getComputedStyle(el);
        const inner=[...el.querySelectorAll('*')].map(n=>{const cs=getComputedStyle(n);return {tag:n.tagName,color:cs.color,fz:cs.fontSize,fw:cs.fontWeight,txt:(n.textContent||'').slice(0,30)};}).filter(x=>x.txt);
        return {rootColor:root.color, rootBg:root.backgroundColor, inner};
      });
      console.log('FOUND orange not-free Alert. styles:'); console.log(JSON.stringify(styles,null,2));
      break;
    }
    // go back
    const back = page.getByText(/← Back|Back to/i).first(); if(await back.isVisible().catch(()=>false)) await back.click().catch(()=>{}); await page.waitForTimeout(400);
  }catch{}}}
  console.log('found orange alert:', found);
  await page.addScriptTag({path:AXE});
  const v = await page.evaluate(()=>window.axe.run(document,{runOnly:{type:'rule',values:['color-contrast']}}).then(r=>r.violations.map(x=>({impact:x.impact,n:x.nodes.length,first:x.nodes[0]?.failureSummary?.split('\n').slice(0,4)}))));
  console.log('color-contrast violations on this detail view:', JSON.stringify(v));
} finally { if(b)await b.close(); try{process.kill(-vite.pid,'SIGTERM');}catch{} }
