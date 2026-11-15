import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { launchChrome } from '../gpu-oracle/browser.mjs';
import { localAssetMounts } from '../../examples/lib/local-assets-plugin.mjs';

const output=resolve(process.argv[2]);await mkdir(output);
const {createServer}=createRequire(resolve('examples/package.json'))('vite');
const {chromium}=createRequire(resolve('validation/package.json'))('playwright-core');
let server,browser;const messages=[];let saved=0;
try {
  server=await createServer({configFile:resolve('examples/integrated/pine-forest/vite.config.ts'),
    plugins:[localAssetMounts('foliage-probe',[
      {route:'/__probe/',root:resolve('.local/pine-forest/foliage-diagnostic-input-v1')},
      {route:'/.local/extreme-web-asset/',root:resolve('.local/extreme-web-asset')}
    ])],server:{open:false,port:0,strictPort:false,fs:{allow:[resolve('.')]}}});
  await server.listen();
  browser=await launchChrome({chromium,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,extraArgs:['--enable-unsafe-webgpu']});
  const page=browser.page;
  page.on('console',m=>{messages.push(m.text());console.log(m.text().slice(0,500));});
  page.on('pageerror',e=>messages.push(e.stack));
  await page.route('**/__foliage-probe.html*',route=>route.fulfill({contentType:'text/html',body:
    '<canvas width="512" height="512"></canvas><script type="module" src="/@fs/D:/shu/engine/tools/pine-forest-pipeline/foliage-diagnostic.ts"></script>'}));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__foliage-probe.html${process.argv.includes('--candidates')?'?candidates':''}`);
  const start=Date.now();let final;
  while(Date.now()-start<600000){
    await page.waitForTimeout(1000);
    const state=await page.evaluate(()=>window.__foliageDiagnostic);
    if(!state)continue;
    while(saved<state.results.length){const item=state.results[saved++];await writeFile(join(output,`${item.name}-${item.mode}-${item.scale}.png`),Buffer.from(item.png,'base64'));}
    final={...state,results:state.results.map(({png,...r})=>r),messages};
    await writeFile(join(output,'result.json'),JSON.stringify(final,null,2));
    if(state.failure)throw Error(state.failure);
    if(state.done)break;
  }
  if(!final?.done)throw Error('Foliage diagnostic timed out');
  if(final.errors.length)throw Error(JSON.stringify(final.errors));
} finally {await writeFile(join(output,'console.json'),JSON.stringify(messages,null,2));await browser?.close();if(server){const closing=server.close();server.httpServer.closeAllConnections();await closing;}}
