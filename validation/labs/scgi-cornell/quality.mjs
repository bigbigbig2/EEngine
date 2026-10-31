import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";
const output = ".local/validation/scgi-cornell-quality-" + (process.env.QUALITY_WIDTH ?? "1280");
await fs.mkdir(output, { recursive: true });
const result = {
  schemaVersion: 1,
  sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim(),
  workingDiffSha256: createHash("sha256")
    .update(
      execFileSync("git", ["diff", "--", "OEngine/src", "examples/modules/scgi-cornell-box"], {
        windowsHide: true
      })
    )
    .digest("hex"),
  scope: "Original Cornell exact-scene multi-product quality diagnosis, not a benchmark",
  errors: [],
  runs: []
};
let server, chrome;
try {
  const loaded = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    resolve("examples/modules/scgi-cornell-box/vite.config.ts")
  );
  server = await createServer({
    ...loaded.config,
    configFile: false,
    server: {
      ...loaded.config.server,
      host: "127.0.0.1",
      port: 5193,
      strictPort: true,
      watch: null,
      hmr: false,
      open: false
    }
  });
  await server.listen();
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"]
  });
  const page = chrome.page;
  const root = resolve(".").replaceAll("\\", "/");
  page.on("pageerror", (e) => result.errors.push(e.stack ?? e.message));
  page.on("console", (m) => {
    if (m.type() === "error") result.errors.push(m.text());
  });
  const instrument = `
import {ScgiRuntime as DiagRuntime} from '/@fs/${root}/OEngine/src/render/gi/ScgiRuntime.ts';
import {unpackScgiIrradiance as diagUnpack} from '/@fs/${root}/OEngine/src/render/gi/ScgiAbi.ts';
import {SurfaceV4 as DiagSurface} from '/@fs/${root}/OEngine/src/render/surface/SurfaceV4.ts';
let diagHdr;const originalSurface=DiagSurface.prototype.encode;DiagSurface.prototype.encode=function(e){diagHdr=this.hdr;return originalSurface.call(this,e);};
let diagTx;const diagEncode=DiagRuntime.prototype.encode;
DiagRuntime.prototype.encode=function(tx){diagTx=tx;return diagEncode.call(this,tx);};
async function diagRead(buffer){const device=renderer.device,read=device.createBuffer({size:buffer.size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});const e=device.createCommandEncoder();e.copyBufferToBuffer(buffer,0,read,0,buffer.size);device.queue.submit([e.finish()]);await read.mapAsync(GPUMapMode.READ);const data=read.getMappedRange().slice(0);read.unmap();read.destroy();return data;}
function diagHalf(x){const s=x>>>15?-1:1,e=(x>>>10)&31,m=x&1023;return s*(e===0?2**-14*m/1024:e===31?Infinity:2**(e-15)*(1+m/1024));}
async function diagTexture(texture){const width=texture.width,height=texture.height,bytesPerRow=Math.ceil(width*8/256)*256;const read=renderer.device.createBuffer({size:bytesPerRow*height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const e=renderer.device.createCommandEncoder();e.copyTextureToBuffer({texture},{buffer:read,bytesPerRow},[width,height]);renderer.device.queue.submit([e.finish()]);await read.mapAsync(GPUMapMode.READ);const u=new Uint16Array(read.getMappedRange()),f=new Float32Array(width*height*4);for(let y=0;y<height;y++)for(let x=0;x<width*4;x++)f[y*width*4+x]=diagHalf(u[y*bytesPerRow/2+x]);read.unmap();read.destroy();return {width,height,f};}
function diagImage(width,height,pixel){const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;const ctx=canvas.getContext('2d'),image=ctx.createImageData(width,height);for(let i=0;i<width*height;i++){const c=pixel(i);for(let k=0;k<3;k++)image.data[i*4+k]=Math.round(Math.max(0,Math.min(1,c[k]))*255);image.data[i*4+3]=255;}ctx.putImageData(image,0,0);return canvas.toDataURL('image/png').split(',')[1];}
async function diagSnapshot(images=false){await renderer.device.queue.onSubmittedWorkDone();const tx=diagTx,p=tx.publication,plan=tx.workset.plan;const wu=new Uint32Array(await diagRead(p.world.buffer)),wf=new Float32Array(wu.buffer),su=new Uint32Array(await diagRead(p.privateScratch.buffer));const a=new Uint32Array(await diagRead(p.anchors[0].buffer)),af=new Float32Array(a.buffer),field=new Uint32Array(await diagRead(p.candidateWorldField.segments[0].buffer));const K=plan.profile.patches,pb=plan.world.ranges.patches.offset/4,cb=plan.world.ranges.cacheState.offset/4;const patches=[],faults={};let aValid=0,fValid=0,fZero=0,sum=0;const slots={};
 for(let i=0;i<K;i++){if(!wu[cb+i*4+3])continue;const at=pb+i*76;const record={slot:i,position:Array.from(wf.slice(at,at+3)),normal:Array.from(wf.slice(at+4,at+7)),identity:Array.from(wu.slice(at+8,at+20)),cascade:wu[at+21],lifetime:wu[at+23],real:wu[at+24],effective:wu[at+39],a0:Array.from(wf.slice(at+40,at+52)),a2:Array.from(wf.slice(at+52,at+64)),rank:wu[at+68],fault:wu[at+70],generation:wu[at+23],transport:wu[at+31],dirty:wu[cb+i*4+1]};patches.push(record);faults[record.fault]=(faults[record.fault]??0)+1;}
 const values=new Float32Array(plan.halfPixels*3);for(let i=0;i<plan.halfPixels;i++){if(af[i*16+3]===1)aValid++;const flags=field[i*16+11],slot=a[i*16+12];const stats=slots[slot]??={anchors:0,field:0,zero:0,luma:0};if(af[i*16+3]===1)stats.anchors++;if((flags&3)!==3)continue;fValid++;stats.field++;const scale=2**(((flags>>>2)&255)-126),c=diagUnpack(field.subarray(i*16,i*16+8),scale);const n=af.subarray(i*16+4,i*16+7);for(let k=0;k<3;k++)values[i*3+k]=Math.max(0,.28209479177387814*c[k]+.4886025119029199*(n[0]*c[3+k]+n[1]*c[6+k]+n[2]*c[9+k]));const luma=.2126*values[i*3]+.7152*values[i*3+1]+.0722*values[i*3+2];if(luma<1e-6){fZero++;stats.zero++;}sum+=luma;stats.luma+=luma;}
 const info={frame:renderer.frame_count,queryRevision:renderer._scgi.queryRevision,epochs:Array.from(wu.slice(0,8)),counters:Array.from(su.slice(plan.scratch.ranges.cacheControl.offset/4,plan.scratch.ranges.cacheControl.offset/4+64)),aValid,fValid,fZero,mean:sum/Math.max(1,fValid),support:{misses:su[plan.scratch.ranges.filterControl.offset/4+2],recovered:su[plan.scratch.ranges.filterControl.offset/4+3]},slots,patches};
 if(images){info.images={field:diagImage(plan.halfWidth,plan.halfHeight,i=>[values[i*3],values[i*3+1],values[i*3+2]].map(x=>x/(1+x))),coverage:diagImage(plan.halfWidth,plan.halfHeight,i=>af[i*16+3]!==1?[0,0,0]:(field[i*16+11]&3)===3?[0,1,0]:[1,0,0]),fieldZero:diagImage(plan.halfWidth,plan.halfHeight,i=>(field[i*16+11]&3)!==3?[.5,0,.5]:Math.max(...values.subarray(i*3,i*3+3))<1e-6?[1,0,0]:[0,1,0])};}
 return info;}
window.__quality={
async run(n,images=false){await window.__scgiCornell.frames(n);return diagSnapshot(images);},
async mode(view,diagnostic=0,aa=false){globalThis.__scgiDiagMode=diagnostic;element('view').value=view;temporalRequested=aa;applySettings();await frames(2);return diagSnapshot(false);},
async pose(x,z){camera.transform.position.set(x,10,z);orbit.target.set(0,7,0);camera.transform.lookAt({x:0,y:7,z:0});camera.update();},
async move(dx,dz){camera.transform.position.x+=dx;camera.transform.position.z+=dz;orbit.target.x+=dx;orbit.target.z+=dz;camera.update();},
async set(settings){renderer.setSurfaceCacheGiSettings(settings);await frames(1);},
async reset(){const settings=renderer.surfaceCacheGiSettings;renderer.setSurfaceCacheGiSettings({enabled:false});await frames(1);renderer.setSurfaceCacheGiSettings(settings);await frames(1);},
async metrics(){const data=await diagSnapshot(false);const p=diagTx.publication,plan=diagTx.workset.plan;const a=new Uint32Array(await diagRead(p.anchors[0].buffer)),af=new Float32Array(a.buffer),field=new Uint32Array(await diagRead(p.candidateWorldField.segments[0].buffer));const probes=[];
 for(let y=40;y<plan.halfHeight-20;y+=8)for(let x=40;x<plan.halfWidth-20;x+=8){const i=y*plan.halfWidth+x;if(af[i*16+3]!==1)continue;const flags=field[i*16+11];if((flags&3)!==3){probes.push({i,value:null});continue;}const c=diagUnpack(field.subarray(i*16,i*16+8),2**(((flags>>>2)&255)-126));const n=af.subarray(i*16+4,i*16+7);const value=[0,1,2].map(k=>Math.max(0,.28209479177387814*c[k]+.4886025119029199*(n[0]*c[3+k]+n[1]*c[6+k]+n[2]*c[9+k])));probes.push({i,value});}return{frame:data.frame,patches:data.patches,probes};},
async coverage(){const image=await diagTexture(diagHdr);let invalid=0,valid=0;for(let i=0;i<image.f.length;i+=4){const [r,g,b]=image.f.subarray(i,i+3);if(r>.7&&g<.1&&b<.1)invalid++;else if(g>.7&&r<.1&&b<.1)valid++;}return{invalid,valid};},
async surface(){const image=await diagTexture(diagHdr);return{image:diagImage(image.width,image.height,i=>Array.from(image.f.subarray(i*4,i*4+3)).map(x=>x/(1+x))),frame:renderer.frame_count};},report:()=>report(),dispose:()=>window.__scgiCornell.dispose()};`;
  await page.route("**/modules/scgi-cornell-box/main.ts", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + instrument });
  });
  const width = Number(process.env.QUALITY_WIDTH ?? 1280);
  await page.setViewportSize({ width, height: (width * 9) / 16 });
  await page.goto("http://127.0.0.1:5193/modules/scgi-cornell-box/index.html?paused", {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () => {
      const r = window.__scgiCornell?.report();
      if (r?.failure) throw Error(r.failure);
      return r?.ready;
    },
    null,
    { timeout: 180000 }
  );
  await page
    .locator("#panel,#pipeline-panel")
    .evaluateAll((xs) => xs.forEach((x) => (x.style.visibility = "hidden")));
  async function capture(name, n = 1) {
    const info = await page.evaluate(({ n }) => window.__quality.run(n, true), { n });
    for (const [key, bytes] of Object.entries(info.images ?? {}))
      await fs.writeFile(output + "/" + name + "-" + key + ".png", Buffer.from(bytes, "base64"));
    delete info.images;
    result.runs.push({ name, ...info });
    await page.screenshot({ path: output + "/" + name + ".png" });
    await fs.writeFile(output + "/report.json", JSON.stringify(result, null, 2));
    console.log(
      JSON.stringify({
        name,
        frame: info.frame,
        anchors: info.aValid,
        valid: info.fValid,
        zero: info.fZero,
        live: info.counters[2],
        new: info.counters[11],
        refresh: info.counters[29],
        replaced: info.counters[30],
        faults: info.patches.filter((x) => x.fault).length
      })
    );
  }

  await page.evaluate(() => window.__quality.mode("world-only", 0, false));
  await page.evaluate(() => window.__quality.reset());
  for (const [name, n] of [
    ["cold1", 1],
    ["cold4", 3],
    ["cold8", 4],
    ["cold16", 8],
    ["warm", 112]
  ])
    await capture(name, n);
  for (let index = 0; index < 32; index++) {
    await page.evaluate(() => window.__scgiCornell.frames(1));
    result.runs.push({
      name: "stability" + index,
      ...(await page.evaluate(() => window.__quality.metrics()))
    });
  }
  await page.evaluate(() => window.__quality.mode("availability", 0, false));
  await capture("warm-availability", 4);
  result.runs.at(-1).native = await page.evaluate(() => window.__quality.coverage());
  await page.evaluate(() => window.__quality.mode("combined", 0, true));
  await capture("combined-AA", 16);
  await page.evaluate(() => window.__quality.mode("world-only", 0, false));
  await page.evaluate(() => window.__quality.pose(8, 10));
  for (const [name, n] of [
    ["orbit1", 1],
    ["orbit2", 1],
    ["orbit4", 2],
    ["orbit8", 4],
    ["orbit16", 8],
    ["orbit32", 16],
    ["orbit64", 32]
  ])
    await capture(name, n);
  await page.evaluate(() => window.__quality.mode("availability", 0, false));
  await capture("orbit-availability", 1);
  result.runs.at(-1).native = await page.evaluate(() => window.__quality.coverage());
  await page.evaluate(() => window.__quality.pose(0, 30));
  await page.evaluate(() => window.__quality.mode("combined", 0, true));
  await capture("return", 4);

  result.final = await page.evaluate(() => window.__quality.report());
  const pick = (name) => result.runs.find((x) => x.name === name);
  assert.ok(
    pick("cold1").fValid / pick("cold1").aValid > 0.95,
    "spatial demand establishes coverage without strip scanning"
  );
  assert.ok(
    pick("orbit1").fValid / pick("orbit1").aValid > 0.99,
    "new-view field coverage does not require a screen sweep"
  );
  assert.ok(
    pick("warm-availability").native.invalid < 100,
    "mature original scene has no broad missing-GI edge bands"
  );
  assert.ok(
    pick("orbit-availability").native.invalid < 100,
    "new camera path retains valid Native reconstruction"
  );
  let unchangedHistoryMoves = 0;
  const stability = result.runs.filter((x) => x.probes);
  for (let i = 1; i < stability.length; i++) {
    const old = new Map(stability[i - 1].patches.map((p) => [p.slot, p]));
    for (const p of stability[i].patches) {
      const previous = old.get(p.slot);
      if (!previous || previous.generation !== p.generation || previous.transport !== p.transport) continue;
      if (
        p.position.some((v, k) => v !== previous.position[k]) ||
        p.normal.some((v, k) => v !== previous.normal[k])
      )
        unchangedHistoryMoves++;
    }
  }
  assert.equal(unchangedHistoryMoves, 0, "spatial representative and its numerical history advance together");
  const signals = new Map();
  for (const frame of stability)
    for (const probe of frame.probes) {
      let series = signals.get(probe.i);
      if (!series) signals.set(probe.i, (series = []));
      series.push(probe.value);
    }
  const variations = [];
  for (const series of signals.values()) {
    if (series.length !== 32 || series.some((x) => x === null)) continue;
    const values = series.map((c) => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722),
      mean = values.reduce((a, b) => a + b, 0) / values.length;
    variations.push(
      Math.sqrt(values.reduce((s, x) => s + (x - mean) ** 2, 0) / values.length) / Math.max(0.001, mean)
    );
  }
  variations.sort((a, b) => a - b);
  assert.ok(variations.length > 1000);
  const median = variations[Math.floor(variations.length / 2)];
  assert.ok(
    median < 0.025,
    "stationary production SH reconstruction does not retain the prior dirty fluctuation"
  );
  result.quality = {
    unchangedHistoryMoves,
    stationaryProbes: variations.length,
    coefficientOfVariationP50: median,
    coefficientOfVariationP95: variations[Math.ceil(0.95 * variations.length) - 1],
    thresholdScope: "original scene and fixed path only; not physical truth or generic quality limits"
  };
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.final.gpuErrors, []);
  assert.equal(result.final.failure, null);
  await page.evaluate(() => window.__quality.dispose());
  result.released = await page.evaluate(() => window.__quality.report());
  assert.equal(result.released.disposed, true);
  result.passed = true;
} catch (error) {
  result.failure = error.stack ?? String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  if (chrome) {
    try {
      await chrome.page.evaluate(() => window.__scgiCornell?.dispose());
    } catch (error) {
      result.errors.push(`diagnostic dispose: ${error.message}`);
      result.passed = false;
      process.exitCode = 1;
    }
  }
  await fs.writeFile(output + "/report.json", JSON.stringify(result, null, 2));
  await chrome?.close();
  await server?.close();
}
