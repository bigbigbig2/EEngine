import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from '../../node_modules/playwright-core/index.mjs';
import { launchChrome } from '../../../tools/gpu-oracle/browser.mjs';
import { createServer, loadConfigFromFile } from '../../../examples/node_modules/vite/dist/node/index.js';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const output=resolve(root,'.local/validation/xegtao-temporal',new Date().toISOString().replaceAll(/[:.]/g,'-'));
await mkdir(output,{recursive:true});
const result={passed:false,output,errors:[]};let chrome,server,progress;
try{
  result.hostGpu=execFileSync('nvidia-smi',['--query-gpu=name,driver_version,memory.total,temperature.gpu,pstate',
    '--format=csv,noheader'],{encoding:'utf8',windowsHide:true}).trim();
  const loaded=await loadConfigFromFile({command:'serve',mode:'development'},resolve(root,'examples/integrated/xegtao-lab/vite.config.ts'));
  server=await createServer({...loaded.config,configFile:false,cacheDir:resolve(output,'vite-cache'),
    server:{...loaded.config.server,host:'127.0.0.1',port:5191,strictPort:false,open:false,watch:null,hmr:false}});
  await server.listen();
  chrome=await launchChrome({chromium,executablePath:process.env.CHROME_PATH??'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless:process.argv.includes('--headless'),extraArgs:['--enable-unsafe-webgpu','--disable-backgrounding-occluded-windows','--force-device-scale-factor=1']});
  result.chrome={version:chrome.chromeVersion,contextMode:chrome.contextMode};
  const page=chrome.page;
  page.on('pageerror',e=>result.errors.push({type:'pageerror',message:e.message}));
  page.on('console',m=>{if(m.type()==='error')result.errors.push({type:'console',message:m.text()});});
  page.on('response',r=>{if(r.status()>=400)result.errors.push({type:'http',url:r.url(),status:r.status()});});
  await page.route('**/__ao-temporal-study.mjs',async route=>route.fulfill({contentType:'text/javascript',
    body:await readFile(new URL('./temporal-study-browser.mjs',import.meta.url),'utf8')}));
  await page.route('**/__ao-source-reference.mjs',async route=>route.fulfill({contentType:'text/javascript',
    body:await readFile(resolve(root,'OEngine/tests/oracle/xegtao-reference.mjs'),'utf8')}));
  await page.setViewportSize({width:1280,height:720});
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/integrated/xegtao-lab/`);
  progress=setInterval(()=>{void page.evaluate(()=>window.__aoLab?.status()).then(async state=>{
    console.log('progress',state);await writeFile(resolve(output,'progress.json'),JSON.stringify(state));
  },e=>console.log(e.message));},20000);
  await page.waitForFunction(()=>window.__aoLab?.status().ready||window.__aoLab?.status().failure,null,{timeout:360000});
  assert.equal(await page.evaluate(()=>window.__aoLab.report().failure),null);
  await page.selectOption('#view','none');await page.selectOption('#lighting','diffuse-only');
  await page.locator('#temporal').check();
  result.before=await page.evaluate(()=>window.__aoLab.report());
  result.study=await page.evaluate(async root=>{
    const module=await import('/__ao-temporal-study.mjs');
    const reference=await import('/__ao-source-reference.mjs');
    const shaders=await import(`${location.origin}/@fs/${root}/OEngine/src/shaders/native_temporal_amd.ts`);
    const views=await import(`${location.origin}/@fs/${root}/OEngine/src/render/RenderTargetViews.ts`);
    return window.__aoLab.inspect((renderer,renderOnce,camera)=>module.runTemporalStudy(renderer,renderOnce,camera,views.resolveTextureView,reference.sourceDenoise,shaders.NATIVE_TEMPORAL_V2_RESOLVE_WGSL));
  },root.replaceAll('\\','/').replace(/\/$/,''));
  for(const scenario of result.study.results){
    await writeFile(resolve(output,`${scenario.scenario.name}.png`),Buffer.from(scenario.visualization.split(',')[1],'base64'));
    delete scenario.visualization;
  }
  result.after=await page.evaluate(()=>window.__aoLab.report());
  await page.locator('#viewport').screenshot({path:resolve(output,'temporal-final.png')});
  assert.equal(result.after.diagnostics.validationErrorCount,0);
  assert.equal(result.after.diagnostics.uncapturedErrorCount,0);
  assert.equal(result.after.diagnostics.deviceLostCount,0);
  for(const {scenario,phases,valid} of result.study.results){
    assert(valid.every(v=>v===1),`${scenario.name}: history must remain valid after warmup`);
    if(scenario.freeze||!scenario.enabled)assert(phases.every(v=>v===0),`${scenario.name}: phase must be fixed`);
    else assert.equal(new Set(phases).size,64,`${scenario.name}: all source phases must be consumed`);
  }
  await page.evaluate(()=>window.__aoLab.dispose());
  assert.equal(result.errors.length,0,JSON.stringify(result.errors));result.passed=true;
}catch(e){result.failure=e.stack??String(e);process.exitCode=1;
  if(chrome){result.lastState=await chrome.page.evaluate(()=>window.__aoLab?.report()).catch(()=>null);
    await chrome.page.screenshot({path:resolve(output,'failure.png')}).catch(()=>undefined);}}
finally{clearInterval(progress);await writeFile(resolve(output,'report.json'),JSON.stringify(result,null,2));await chrome?.close();
  if(server){const close=server.close();server.httpServer.closeAllConnections();await close;}}
console.log(JSON.stringify({passed:result.passed,output,failure:result.failure,study:result.study},null,2));
