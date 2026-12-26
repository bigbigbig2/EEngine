import {setSunShadowAuditCapture} from "../../.test-dist/devtools/LightingTermsCapture.js";
import {prepareRendererProfile} from "../../.test-dist/devtools/RendererInstrumentation.js";
import {gpuFrameIntervals} from "../../.test-dist/devtools/FrameQueries.js";
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { DrawSide } from "../../.test-dist/material/enums.js";

/**
 * M4 Real-GPU Production Oracle (`vsm-foliage-static-dynamic`):
 * Exercises the complete production Renderer VSM static/dynamic separation +
 * WPO Disable Distance pipeline:
 * - M4-G3: Near (< D_wpo) windy tree casts genuinely swaying VSM shadows synced
 *   with M1 GlobalWindField while co-resident static building/ground stay cached
 *   in staticAtlasDepth with 0 static_dirty_pages & 0 static_triangles on steady
 *   wind frames, and static shadows remain 100% intact.
 * - M4-G4: Far (>= D_wpo) windy trees emit 0 VSM invalidations / 0 dirty pages /
 *   0 raster triangles during strong wind.
 * - M4-G5: Dynamic D_wpo boundary crossing, wind stop return-to-rest, and
 *   separateStaticDynamicCache true <-> false toggles run with 0 GPU errors.
 */

function createWindyTreeGeometry() {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];

  const addCone = (y0, y1, r0, r1, segs = 12) => {
    const base = positions.length / 3;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const len = Math.max(0.01, Math.hypot(y1 - y0, r0 - r1));
      const ny = (r0 - r1) / len;
      const nr = (y1 - y0) / len;
      positions.push(ca * r0, y0, sa * r0, ca * r1, y1, sa * r1);
      normals.push(ca * nr, ny, sa * nr, ca * nr, ny, sa * nr);
      uvs.push(i / segs, 0, i / segs, 1);
    }
    for (let i = 0; i < segs; i++) {
      const k = base + i * 2;
      indices.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
    }
  };

  addCone(0.0, 3.0, 0.30, 0.22, 10);
  addCone(2.0, 5.2, 2.4, 0.75, 14);
  addCone(4.2, 7.6, 2.0, 0.48, 14);
  addCone(6.6, 9.8, 1.35, 0.08, 12);

  const builder = new GeometryBuilder();
  builder.name = "M4WindyPineTree";
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "m4-windy-pine-tree" }));
}

async function readTextureRgba8(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const staging = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(staging.getMappedRange());
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      out.set(src.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function readVsmStatus(device, renderer) {
  const diag = renderer.vsmDiagnostics();
  assert.ok(diag !== null, "VSM diagnostics must be available");
  const buf = diag.rasterWork.buffer;
  const staging = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(buf, 0, staging, 0, 80);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    const debtStaging=device.createBuffer({size:64,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    const debtCmd=device.createCommandEncoder();debtCmd.copyBufferToBuffer(diag.debt.buffer,0,debtStaging,0,64);device.queue.submit([debtCmd.finish()]);
    await debtStaging.mapAsync(GPUMapMode.READ);const debtWords=new Uint32Array(debtStaging.getMappedRange().slice(0));debtStaging.unmap();debtStaging.destroy();
    const debt={pending:debtWords[diag.debt.pendingByteOffset/4],sampledMissing:debtWords[diag.debt.sampledMissingByteOffset/4],sampledUnresolved:debtWords[diag.debt.sampledUnresolvedByteOffset/4]};
    return {
      failure: words[0],
      dirtyCount: words[5],
      sourceCount: words[6],
      vertices: words[7],
      triangles: words[8],
      incidences: words[9],
      staticDirtyPages: words[14],
      dynamicOnlyPages: words[15],
      staticTriangles: words[16],
      dynamicTriangles: words[17],
      staticAtlasBytes: diag.staticAtlasBytes,
      debt
    };
  } finally {
    staging.destroy();
  }
}

async function encodePngBase64(pixels, width, height) {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function luma(rgba, idx) {
  return (0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2]) / 255;
}

function regionStats(rgba, width, x0, y0, x1, y1) {
  let sum = 0;
  let darkPx = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const l = luma(rgba, (y * width + x) * 4);
      sum += l;
      if (l < 0.35) darkPx++;
      count++;
    }
  }
  return { mean: sum / Math.max(1, count), darkPx, count };
}

function regionDiff(a, b, width, x0, y0, x1, y1) {
  let changedPx = 0;
  let maxDelta = 0;
  let sumDelta = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const d = Math.abs(luma(a, idx) - luma(b, idx));
      if (d > 0.08) changedPx++;
      if (d > maxDelta) maxDelta = d;
      sumDelta += d;
      count++;
    }
  }
  return { changedPx, maxDelta, meanDelta: sumDelta / Math.max(1, count), count };
}

export async function runVsmFoliageStaticDynamicGpu({giEnabled=false,l2Audit=false,fullFilter=false,overlayAudit=false,fullGeometryWpo=false}={}) {
  if(fullGeometryWpo)l2Audit=true;
  const W = 512;
  const H = 384;
  const errors = [];
  const images = [];

  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1.5,
    enableVsm: true,
    vsmResourceBudget: { atlasMiB: 64 },
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: giEnabled }
  });
  const context = new OffscreenCanvas(W, H).getContext("webgpu");
  await renderer.initialize({ context });
  renderer.device.addEventListener("uncapturederror", (e) => errors.push(`M4-VSM: ${e.error.message}`));
  renderer.resize(W, H);
  renderer.fsr3_enabled = fullFilter;
  renderer.bloom_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.setVsmSettings({
    filterMode: fullFilter ? "stable-pcf" : "point",
    wpoDisableDistance: 35,
    separateStaticDynamicCache: true
  });

  const target = renderer.device.createTexture({
    label: "M4 vsm foliage oracle target",
    size: [W, H],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
  });

  const scene = new Scene();
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSolarEnabled(true);
  const sunRaw = [0.76, 0.46, 0.42];
  const sunLen = Math.hypot(sunRaw[0], sunRaw[1], sunRaw[2]);
  scene.physical_environment.setSun(
    [sunRaw[0] / sunLen, sunRaw[1] / sunLen, sunRaw[2] / sunLen],
    [6.0, 5.7, 5.2]
  );

  const groundMat = new StandardMaterial();
  groundMat.diffuse_color.set(0.76, 0.74, 0.68, 1);
  groundMat.roughness_factor = 0.9;

  const buildingMat = new StandardMaterial();
  buildingMat.diffuse_color.set(0.54, 0.52, 0.49, 1);
  buildingMat.roughness_factor = 0.85;

  const foliageMat = new StandardMaterial();
  foliageMat.diffuse_color.set(0.18, 0.45, 0.14, 1);
  foliageMat.roughness_factor = 0.65;
  foliageMat.draw_side = DrawSide.Double;
  foliageMat.subsurface_weight = 0.45;
  foliageMat.subsurface_color = [0.42, 0.72, 0.18];
  foliageMat.wind_strength = 2.4;
  foliageMat.wind_flutter = 0.25;

  const ground = new Mesh(new BoxGeometry(240, 0.2, 240), groundMat);
  ground.position.set(0, -0.1, -30);
  ground.castShadow = false;
  ground.receiveShadow = true;
  scene.add(ground);

  // Static monolith shares fine VSM pages with the near windy tree
  const building = new Mesh(new BoxGeometry(2.8, 7.5, 2.8), buildingMat);
  building.position.set(-5.0, 3.75, -10);
  building.castShadow = true;
  building.receiveShadow = true;
  scene.add(building);

  // Near hero windy tree (< D_wpo = 35 m)
  const treeGeo = createWindyTreeGeometry();
  const nearTree = new Mesh(treeGeo, foliageMat);
  nearTree.position.set(3.2, 0, -10);
  nearTree.castShadow = true;
  nearTree.receiveShadow = true;
  scene.add(nearTree);

  // 12 distant windy trees (>= D_wpo = 35 m, at 62..78 m from camera at z = 10)
  for (let i = 0; i < (fullGeometryWpo ? 0 : 12); i++) {
    const farTree = new Mesh(treeGeo, foliageMat);
    farTree.position.set(-28 + (i % 6) * 11, 0, -52 - Math.floor(i / 6) * 14);
    farTree.castShadow = true;
    farTree.receiveShadow = true;
    scene.add(farTree);
  }

  const camera = new PerspectiveCamera({ fovDegrees: 50, near: 0.2, far: 400, aspect: W / H });
  camera.position.set(0, 14, 10);
  camera.lookAt({ x: -2.0, y: 0.8, z: -13 });
  camera.update();

  scene.wind.configure({
    direction: [1, 0.25],
    speed: 14,
    gust: 2.6,
    gustFrequency: 0.08,
    gustSpeed: 5.5,
    maxDisplacement: 2.2,
    trunkStiffness: 0.6,
    flutterAmplitude: 0.14,
    timeSeconds: 0.0
  });

  const view = renderer.createView({ scene, camera, target, fixedExposure: 1.5, temporal: fullFilter });

  const renderN = async (n = 1) => {
    await renderer.prepare(scene);
    const goal = renderer.frame_count + n;
    while (renderer.frame_count < goal) {
      if(l2Audit&&auditWanted) auditReady=false;
      renderer.render(view);
      await new Promise((r) => setTimeout(r, 8));
    }
    await renderer.device.queue.onSubmittedWorkDone();
    assert.deepEqual(errors, []);
  };

  // R2.19 extra consumer audit uses the actual Sun output before reuse and
  // the real deferred consumer's unaliased copy. It is disabled for ordinary
  // hardware performance captures; original GI-off controls remain intact.
  let auditBuffer=null,auditWanted=false,auditReady=false,auditPipeline=null,originalSunEncode=null;
  const sunOwner=renderer._sunShadowPass;
  if (l2Audit) {
    const dev=renderer.device;
    auditBuffer=dev.createBuffer({size:W*H*12,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
    const module=dev.createShaderModule({code:[
      "@group(0) @binding(0) var ident:texture_2d<u32>;",
      "@group(0) @binding(1) var depth:texture_depth_2d;",
      "@group(0) @binding(2) var mask:texture_2d<f32>;",
      "@group(0) @binding(3) var<storage,read_write> dst:array<u32>;",
      "@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g:vec3u){",
      " let dim=textureDimensions(mask);if(any(g.xy>=dim)){return;}let p=vec2i(g.xy);let i=(g.y*dim.x+g.x)*3u;",
      " dst[i]=textureLoad(ident,p,0).x;dst[i+1u]=bitcast<u32>(textureLoad(depth,p,0));dst[i+2u]=pack4x8unorm(textureLoad(mask,p,0));}"
    ].join("\n")});
    auditPipeline=await dev.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});
    originalSunEncode=sunOwner.encode;
    sunOwner.encode=function(command,input){
      const result=originalSunEncode.call(this,command,input);
      if(result&&auditWanted&&input.currentIdentityTexture&&input.outputTexture.width===W&&input.outputTexture.height===H){
        const g=dev.createBindGroup({layout:auditPipeline.getBindGroupLayout(0),entries:[
          {binding:0,resource:input.currentIdentityTexture.createView()},
          {binding:1,resource:input.contactDepthTexture.createView()},
          {binding:2,resource:input.outputTexture.createView()},
          {binding:3,resource:{buffer:auditBuffer}}]});
        const p=command.beginComputePass({label:"R2.19 real WPO receiver/mask audit"});
        p.setPipeline(auditPipeline);p.setBindGroup(0,g);p.dispatchWorkgroups(W/8,H/8);p.end();auditReady=true;
      }
      return result;
    };
    auditWanted=true;setSunShadowAuditCapture(true);
  }
  const readShadow=async()=>{
    if(!l2Audit)return null;
    assert.ok(auditReady,"actual Sun receiver/mask not encoded");
    const dev=renderer.device,buf=dev.createBuffer({size:auditBuffer.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    const enc=dev.createCommandEncoder();enc.copyBufferToBuffer(auditBuffer,0,buf,0,buf.size);dev.queue.submit([enc.finish()]);await buf.mapAsync(GPUMapMode.READ);
    const result=buf.getMappedRange().slice(0);buf.unmap();buf.destroy();
    const data=new Uint32Array(result),view=[...renderer.viewStates.values()].at(-1),audit=view.surface.lastProducts?.deferredLightingAudit;
    assert.ok(audit?.sunShadowMaskUnaliased&&audit.sunShadowMask,"actual deferred Sun mask unavailable");
    const rgba=await readTextureRgba8(dev,audit.sunShadowMask,W,H);let mismatch=0,pending=0,otherAlpha=0;
    for(let i=0;i<W*H;i++){const v=data[i*3+2],alpha=v>>>24;pending+=Number(alpha===64);otherAlpha+=Number(alpha!==0&&alpha!==64);for(let k=0;k<4;k++)if(((v>>>(8*k))&255)!==rgba[i*4+k])mismatch++;}
    assert.equal(mismatch,0,"actual Sun producer and deferred consumer disagree");
    return {u:data,f:new Float32Array(result),mismatch,pending,otherAlpha};
  };
  const shadowDiff=(a,b)=>{
    if(!a||!b)return null;
    let stableReceivers=0,changed=0,maxRgb=0,unresolved=0;
    const rgb=(v,k)=>(v>>>(k*8))&255;
    for(let i=0;i<W*H;i++){const j=i*3;if(!a.u[j]||a.u[j]!==b.u[j]||a.f[j+1]<=0||Math.abs(a.f[j+1]-b.f[j+1])/Math.max(1e-6,a.f[j+1])>.001)continue;
      stableReceivers++;const d=Math.max(...[0,1,2].map(k=>Math.abs(rgb(a.u[j+2],k)-rgb(b.u[j+2],k))));
      if(d>8)changed++;maxRgb=Math.max(maxRgb,d);if(rgb(a.u[j+2],3)!==0||rgb(b.u[j+2],3)!==0)unresolved++;
    }
    return {stableReceivers,changed,maxRgb,unresolved,pendingA:a.pending,pendingB:b.pending,otherAlphaA:a.otherAlpha,otherAlphaB:b.otherAlpha,producerConsumerMismatch:a.mismatch+b.mismatch};
  };
  const captureActiveWind=async(work=false)=>{
    const rt=renderer.devtools,cap=rt.capacities,frames=work?4:8;
    if(rt.captureState==="finalized"||rt.captureState==="partial")rt.releaseCapture();
    const profileId=prepareRendererProfile(rt,{mode:"capture",timestampEveryAttempts:1,commandSpan:true,
      geometryHeaders:work,vsmHeaders:work,producerGroups:work?["work","weather"]:[]});
    rt.startCapture({profileId,warmupSuccessfulFrames:0,conditions:{scene:"r219-real-WPO",camera:"near hero",residency:"observed",thermal:"uncontrolled"},
      limits:{maxFrames:frames,maxBytes:cap.budgetBytes,maxSpansPerFrame:cap.spansPerFrame,maxMetricSamplesPerFrame:cap.metricsPerFrame,
      maxJobs:cap.maxJobs,maxTopologyVersions:cap.maxTopologies,prepareTimeoutMs:60000,warmupTimeoutMs:60000,maxRecordDurationMs:60000,drainTimeoutMs:15000}});
    rt.capturePrepared();renderer.observeDevToolsResources();
    const sequence=[];
    for(let i=0;i<frames;i++){const phase=2+i*.65;scene.wind.configure({timeSeconds:phase});const index=renderer.frame_count;await renderN(1);
      sequence.push({phase,index,camera:Array.from(camera.worldMatrix),gi:renderer.globalIlluminationSettings.enabled});}
    const deadline=performance.now()+16000;
    while(rt.captureState!=="finalized"&&rt.captureState!=="partial"&&performance.now()<deadline){rt.poll();await new Promise(r=>setTimeout(r,10));}
    const document=rt.captureDocument(), state=rt.captureState;
    const metrics=document.frames.map(frame=>{const intervals=gpuFrameIntervals(rt.catalog,frame),sum=ids=>{
      const rows=frame.timings.filter(x=>ids.includes(x.scopeId));if(!rows.length||rows.some(x=>x.status!=="available"||x.rawStartNs==null||x.rawEndNs==null))return null;
      return rows.reduce((n,x)=>n+Number(BigInt(x.rawEndNs)-BigInt(x.rawStartNs))/1e6,0);};
      return {key:frame.key,context:frame.context,complete:intervals.complete,command:intervals.commandMs,geo245:sum([245]),geo247:sum([247]),
        directionalVsm:sum([127,128,198,199,200,202,205,206,209,210,300,336]),localVsm:sum([341,342,343]),s362:sum([362]),s378:sum([378]),s379:sum([379])};});
    assert.equal(document.frames.length,frames,"ordinary/work capture dropped frame identities");
    assert.ok(metrics.every(m=>m.complete&&m.command>0),"actual hardware command timing incomplete");
    rt.releaseCapture();
    return {state,sequence,metrics,document};
  };

  const settleVsm = async (maxFrames = 16) => {
    let st = null;
    for (let i = 0; i < maxFrames; i++) {
      await renderN(1);
      st = await readVsmStatus(renderer.device, renderer);
      assert.equal(st.failure, 0, `VSM settle frame ${i} failure: ${st.failure}`);
      if (i >= 1 && st.dirtyCount === 0) return { status: st, frames: i + 1 };
    }
    return { status: st, frames: maxFrames };
  };

  try {
    if(fullGeometryWpo){
      // Actual same hero tree, actual Native depth/identity and Sun producer
      // plus its real deferred consumer. Point filtering, no temporal/jitter,
      // no unrelated far trees or performance sweep. The old distance-cull
      // fixture below is retained as historical evidence, not a new PASS.
      const rows=[];
      const depthDiff=(a,b)=>{
        let matched=0,changed=0,maxDepth=0;
        for(let i=0;i<W*H;i++){
          const j=i*3;
          const x=a.f[j+1],y=b.f[j+1];
          if(!Number.isFinite(x)||!Number.isFinite(y)||x<=0||y<=0)continue;
          matched++;
          const relative=Math.abs(x-y)/Math.max(1e-6,x,y);
          maxDepth=Math.max(maxDepth,relative);
          if(relative>.001)changed++;
        }
        return {matched,changed,maxDepth};
      };
      const capturePhase=async(name,active,direction)=>{
        scene.wind.configure({speed:active?14:0,gust:0,direction:[direction,0],timeSeconds:0});
        const frames=[];
        let status;
        for(let frame=0;frame<16;frame++){
          await renderN(1);status=await readVsmStatus(renderer.device,renderer);
          assert.equal(status.failure,0,`${name} actual VSM raster failed`);
          frames.push(status);
          if(frame>=1&&status.dirtyCount===0&&status.debt.pending===0)break;
        }
        assert.equal(status.dirtyCount,0,`${name} page backlog incomplete ${JSON.stringify(status)}`);
        assert.equal(status.debt.pending,0,`${name} dirty debt remains ${JSON.stringify(status.debt)}`);
        assert.equal(status.debt.sampledMissing,0,`${name} missing sampled VSM support`);
        assert.equal(status.debt.sampledUnresolved,0,`${name} unresolved sampled VSM support`);
        const shadow=await readShadow();
        assert.equal(shadow.pending+shadow.otherAlpha,0,`${name} actual Sun mask not fully resolved`);
        return {shadow,frames};
      };
      for(const label of ["near","far"]){
        if(label==="far"){
          camera.position.set(0,14,29.5);
          camera.lookAt({x:3.2,y:4.5,z:-10});
          camera.update();
        }
        const distance=Math.hypot(camera.position.x-3.2,camera.position.y,camera.position.z+10);
        assert.ok(label==="near"?distance<35:distance>35,`${label} actual pivot distance ${distance}`);
        const rest=await capturePhase(label+"-rest",false,1);
        const positive=await capturePhase(label+"-positive",true,1);
        const reverse=await capturePhase(label+"-reverse",true,-1);
        const stop=await capturePhase(label+"-stop",false,1);
        const primaryForward=depthDiff(rest.shadow,positive.shadow);
        const primaryReverse=depthDiff(positive.shadow,reverse.shadow);
        const primaryRest=depthDiff(rest.shadow,stop.shadow);
        const shadowForward=shadowDiff(rest.shadow,positive.shadow);
        const shadowReverse=shadowDiff(positive.shadow,reverse.shadow);
        assert.ok(primaryForward.changed>=16&&primaryReverse.changed>=16,
          `${label}: real Native depth did not move with source wind ${JSON.stringify({primaryForward,primaryReverse})}`);
        assert.equal(primaryRest.changed,0,`${label}: stop did not restore actual Native rest geometry`);
        for(const d of [shadowForward,shadowReverse]){
          assert.ok(d.stableReceivers>0&&d.changed>0&&d.unresolved===0&&d.producerConsumerMismatch===0,
            `${label}: real directional visibility did not move on stable receivers ${JSON.stringify(d)}`);
        }
        assert.ok(reverse.frames.some(s=>s.dynamicOnlyPages>0&&s.dynamicTriangles>0),
          `${label}: current deforming source did not produce actual dynamic shadow pages`);
        rows.push({label,distance,primaryForward,primaryReverse,primaryRest,shadowForward,shadowReverse,
          actualWork:{rest:rest.frames,positive:positive.frames,reverse:reverse.frames,stop:stop.frames}});
      }
      return {passed:true,source:"same actual Native hero tree near/far, raw identity/depth plus actual directional producer/consumer",
        legacyDistancePolicyRetired:true,rows,errors};
    }
    // Phase A: Warmup at fixed t = 0.0 until cold VSM page backlog drains completely (dirtyCount === 0)
    const settledA = await settleVsm(16);
    const statusA = settledA.status;
    assert.equal(statusA.dirtyCount, 0, `Phase A cold backlog did not settle to 0 dirty pages: ${JSON.stringify(statusA)}`);
    assert.equal(statusA.staticAtlasBytes, 0, `VSM 2.0 single pool retires second _staticAtlasDepth, got ${statusA.staticAtlasBytes}`);
    if(l2Audit&&giEnabled){for(let i=0;i<90&&!renderer.globalIlluminationEvidence(scene)?.worldReady;i++)await renderN();assert.ok(renderer.globalIlluminationEvidence(scene)?.worldReady,"GI actual world query not ready");}
    const shadowT0=await readShadow(),shadowAudits=[];
    const frameT0 = await readTextureRgba8(renderer.device, target, W, H);
    images.push({ name: "m4-vsm-wind-t0", png: await encodePngBase64(frameT0, W, H) });

    // Phase B (M4-G3): First wind sweep caches any newly requested canopy-silhouette fine pages
    // without starvation (strictly bounded by static dirtyPageBudget and 0 static caster triangles),
    // and the second steady-state sweep across the exact same wind phases proves strictly
    // staticDirtyPages === 0 & staticTriangles === 0 while dynamicOnlyPages > 0 & near shadows sway!
    const phaseBStatuses = [];
    let maxNearChangedPx = 0;
    let maxNearDelta = 0;
    let bestFrameB = frameT0;
    for (let step = 1; step <= 6; step++) {
      scene.wind.configure({ timeSeconds: step * 0.65 });
      await renderN(1);
      const st = await readVsmStatus(renderer.device, renderer);
      phaseBStatuses.push(st);
      assert.equal(st.failure, 0, `Phase B sweep-1 step ${step} failure: ${st.failure}`);
      assert.ok(
        st.staticDirtyPages <= 48,
        `Phase B sweep-1 step ${step} exceeded VSM 2.0 static dirty budget (48): ${JSON.stringify(st)}`
      );
      assert.ok(
        st.dynamicOnlyPages > 0 && st.dynamicTriangles > 0,
        `Phase B sweep-1 step ${step} expected >0 dynamicOnlyPages & dynamicTriangles, got ${JSON.stringify(st)}`
      );
      const frameStep = await readTextureRgba8(renderer.device, target, W, H);
      const nearDiff = regionDiff(frameT0, frameStep, W, 160, 70, 440, 340);
      if(l2Audit)shadowAudits.push({phase:step*.65,status:st,...shadowDiff(shadowT0,await readShadow())});
      if (nearDiff.changedPx > maxNearChangedPx) {
        maxNearChangedPx = nearDiff.changedPx;
        maxNearDelta = nearDiff.maxDelta;
        bestFrameB = frameStep;
      }
    }
    // Second sweep across the already-cached sway envelope: strictly 0 staticDirtyPages & 0 staticTriangles
    for (let step = 1; step <= 6; step++) {
      scene.wind.configure({ timeSeconds: step * 0.65 });
      await renderN(1);
      const st = await readVsmStatus(renderer.device, renderer);
      assert.equal(st.failure, 0, `Phase B steady revisit step ${step} failure: ${st.failure}`);
      assert.equal(
        st.staticDirtyPages,
        0,
        `Phase B steady revisit step ${step} expected 0 staticDirtyPages, got ${JSON.stringify(st)}`
      );
      assert.equal(
        st.staticTriangles,
        0,
        `Phase B steady revisit step ${step} expected 0 staticTriangles, got ${JSON.stringify(st)}`
      );
      assert.ok(
        st.dynamicOnlyPages > 0 && st.dynamicTriangles > 0,
        `Phase B steady revisit step ${step} expected >0 dynamicOnlyPages & dynamicTriangles, got ${JSON.stringify(st)}`
      );
    }
    images.push({ name: "m4-vsm-wind-sway", png: await encodePngBase64(bestFrameB, W, H) });

    assert.ok(
      maxNearChangedPx >= 40 && maxNearDelta >= 0.15,
      `Expected visible near-tree + VSM shadow sway across wind phases, got changedPx=${maxNearChangedPx}, maxDelta=${maxNearDelta.toFixed(3)}`
    );

    // Static monolith ground shadow in left quadrant must stay dark and steady
    const staticStatsT0 = regionStats(frameT0, W, 15, 130, 155, 320);
    const staticStatsB = regionStats(bestFrameB, W, 15, 130, 155, 320);
    const staticDiff = regionDiff(frameT0, bestFrameB, W, 15, 130, 155, 320);
    assert.ok(
      staticStatsT0.darkPx >= 150 && staticStatsB.darkPx >= staticStatsT0.darkPx * 0.9,
      `Static monolith shadow corrupted during dynamic-only wind: t0=${staticStatsT0.darkPx}, B=${staticStatsB.darkPx}`
    );
    assert.ok(
      staticDiff.meanDelta < 0.02,
      `Static monolith shadow region drifted unexpectedly: meanDelta=${staticDiff.meanDelta.toFixed(5)}`
    );

    // Phase C (M4-G4): Move camera back so ALL 13 windy trees are genuinely >= D_wpo (35 m):
    // nearTree at (3.2, 0, -10) is 42.1 m from (0, 14, 29.5); 12 far trees are 82..97 m away.
    // Drain the one-time camera/boundary transition backlog, then advance strong wind and prove
    // 0 dirty pages & 0 raster work across sustained strong wind!
    camera.position.set(0, 14, 29.5);
    camera.lookAt({ x: 0, y: 2.0, z: -55 });
    camera.update();
    const settledC = await settleVsm(16);
    assert.equal(settledC.status.dirtyCount, 0, `Phase C transition did not settle: ${JSON.stringify(settledC.status)}`);
    const phaseCStatuses = [];
    for (let step = 1; step <= 4; step++) {
      scene.wind.configure({ timeSeconds: 10.0 + step * 0.5 });
      await renderN(1);
      const st = await readVsmStatus(renderer.device, renderer);
      phaseCStatuses.push(st);
      assert.equal(st.failure, 0, `Phase C step ${step} failure: ${st.failure}`);
      assert.equal(st.dirtyCount, 0, `Phase C step ${step} expected 0 dirtyCount, got ${JSON.stringify(st)}`);
      assert.equal(st.staticDirtyPages, 0, `Phase C step ${step} expected 0 staticDirtyPages`);
      assert.equal(st.dynamicOnlyPages, 0, `Phase C step ${step} expected 0 dynamicOnlyPages`);
      assert.equal(st.triangles, 0, `Phase C step ${step} expected 0 triangles`);
    }

    // Phase D (M4-G5): Lifecycle transitions
    // 1) Camera moves forward back to (0, 14, 10) -> nearTree crosses D_wpo = 35 m into dynamic WPO!
    //    One-time static rebuild drains, then steady wind returns to 0 static triangles!
    camera.position.set(0, 14, 10);
    camera.lookAt({ x: -2.0, y: 0.8, z: -13 });
    camera.update();
    scene.wind.configure({ timeSeconds: 14.0 });
    await renderN(1);
    const reenterTransition = await readVsmStatus(renderer.device, renderer);
    assert.ok(
      reenterTransition.staticDirtyPages > 0,
      `Phase D re-enter expected staticDirtyPages > 0 to update staticAtlasDepth, got ${JSON.stringify(reenterTransition)}`
    );
    await settleVsm(16);
    // Warm one alternate phase so both sway extremes' canopy receiver pages are resident,
    // then oscillate between them and prove strictly 0 staticDirtyPages & 0 staticTriangles!
    scene.wind.configure({ timeSeconds: 14.6 });
    await renderN(1);
    scene.wind.configure({ timeSeconds: 14.0 });
    await renderN(1);
    scene.wind.configure({ timeSeconds: 14.6 });
    await renderN(1);
    const reenterSteady = await readVsmStatus(renderer.device, renderer);
    assert.equal(reenterSteady.failure, 0);
    assert.equal(
      reenterSteady.staticDirtyPages,
      0,
      `Phase D re-enter steady expected staticDirtyPages=0, got ${JSON.stringify(reenterSteady)}`
    );
    assert.equal(reenterSteady.staticTriangles, 0);
    assert.ok(reenterSteady.dynamicOnlyPages > 0);

    // 2) Stop wind (speed = 0, gust = 0) -> rigid rest baked cleanly, then 0 dirty pages!
    scene.wind.configure({ speed: 0, gust: 0, timeSeconds: 15.0 });
    const settledRest = await settleVsm(16);
    const restSteady = settledRest.status;
    assert.equal(restSteady.failure, 0);
    assert.equal(restSteady.dirtyCount, 0, `Phase D rest expected 0 dirtyCount, got ${JSON.stringify(restSteady)}`);
    assert.equal(restSteady.triangles, 0);
    const frameRest = await readTextureRgba8(renderer.device, target, W, H);
    images.push({ name: "m4-vsm-rest", png: await encodePngBase64(frameRest, W, H) });

    // 3) Toggle separateStaticDynamicCache = false (unified-wind) then back to true
    scene.wind.configure({ speed: 12, gust: 2.0, timeSeconds: 16.0 });
    renderer.setVsmSettings({ separateStaticDynamicCache: false });
    await renderN(1);
    scene.wind.configure({ timeSeconds: 16.6 });
    await renderN(1);
    const unifiedWindStatus = await readVsmStatus(renderer.device, renderer);
    assert.equal(unifiedWindStatus.failure, 0);
    assert.ok(
      unifiedWindStatus.dirtyCount > 0 && unifiedWindStatus.staticDirtyPages > 0,
      `Phase D unified-wind expected dirtyCount>0 & staticDirtyPages>0, got ${JSON.stringify(unifiedWindStatus)}`
    );

    renderer.setVsmSettings({ separateStaticDynamicCache: true });
    scene.wind.configure({ timeSeconds: 17.2 });
    await settleVsm(16);
    scene.wind.configure({ timeSeconds: 17.8 });
    await renderN(1);
    const backToSeparated = await readVsmStatus(renderer.device, renderer);
    assert.equal(backToSeparated.failure, 0);
    assert.equal(
      backToSeparated.staticDirtyPages,
      0,
      `Phase D restore separated expected staticDirtyPages=0, got ${JSON.stringify(backToSeparated)}`
    );
    assert.equal(backToSeparated.staticTriangles, 0);
    assert.ok(backToSeparated.dynamicOnlyPages > 0);

    assert.deepEqual(errors, []);

    let l2=null;
    if(l2Audit){assert.ok(shadowAudits.some(x=>x.stableReceivers>0&&x.changed>0&&x.producerConsumerMismatch===0),"real WPO produced no changed shadow on same receiver");auditWanted=false;setSunShadowAuditCapture(false);
      scene.wind.configure({speed:14,gust:2.6,timeSeconds:0});await renderN(4);const ordinary=await captureActiveWind(false);
      scene.wind.configure({timeSeconds:0});await renderN(4);const work=await captureActiveWind(true);
      l2={filter:fullFilter?"stable-pcf":"point",giEnabled:renderer.globalIlluminationSettings.enabled,gi:renderer.globalIlluminationEvidence(scene),shadowAudits,ordinary,work};}
    let overlayEvidence=null;
    if(overlayAudit){
      const legs=[],locked={};
      for(const label of ["A0","A1","B1","B2","A2"]){
        const split=label.startsWith("B");renderer.setVsmSettings({separateStaticDynamicCache:split});
        scene.wind.configure({speed:14,gust:2.6,timeSeconds:0});
        await settleVsm(16);await renderN(8);
        const ordinary=await captureActiveWind(false);const work=await readVsmStatus(renderer.device,renderer);
        if(label==="A1"||label==="B1"){
          const saved=sunOwner.encode;sunOwner.encode=function(command,input){return saved.call(this,command,{...input,frameIndex:17,temporalReset:true});};
          auditWanted=true;setSunShadowAuditCapture(true);
          try{scene.wind.configure({timeSeconds:6.55});await renderN(1);locked[label]=await readShadow();}
          finally{auditWanted=false;setSunShadowAuditCapture(false);sunOwner.encode=saved;}
        }
        legs.push({label,split,ordinary,work});
      }
      const A=locked.A1,B=locked.B1;let matched=0,unmatched=0,sky=0,maskMismatch=0,maxRgb=0,pending=0,unknownAlpha=0;
      for(let i=0;i<W*H;i++){const j=i*3;if(A.u[j]!==B.u[j]||A.u[j+1]!==B.u[j+1]){unmatched++;continue;}if(A.u[j]===0||A.f[j+1]<=0){sky++;continue;}matched++;
        const a=A.u[j+2],b=B.u[j+2];const d=Math.max(...[0,1,2].map(k=>Math.abs(((a>>>(k*8))&255)-((b>>>(k*8))&255))));
        maskMismatch+=Number(d!==0);maxRgb=Math.max(maxRgb,d);const alphaA=a>>>24,alphaB=b>>>24;pending+=Number(alphaA===64||alphaB===64);unknownAlpha+=Number((alphaA!==0&&alphaA!==64)||(alphaB!==0&&alphaB!==64));}
      const avg=a=>a.reduce((n,x)=>n+x,0)/a.length;
      const summary={};for(const metric of ["command","directionalVsm","s362","s378","s379"]){
        const v=legs.map(l=>l.ordinary.metrics.map(m=>m[metric]));
        if(!v.every(series=>series.every(Number.isFinite))){summary[metric]={state:"missing"};continue;}
        const values=v.map(avg),meanA=avg([values[1],values[4]]),meanB=avg([values[2],values[3]]),delta=meanB-meanA,
         noiseAA=Math.max(Math.abs(values[1]-values[0]),Math.abs(values[4]-values[1])),half=Math.abs((values[2]-values[1])-(values[3]-values[4]))/2;
        summary[metric]={values,meanA,meanB,delta,noiseAA,pairHalfSpread:half,observedBeyondNoise:delta<0&&-delta-half>noiseAA};
      }
      const encodeWordBuffer=u=>{const b=new Uint8Array(u.buffer,u.byteOffset,u.byteLength);let x="";for(let i=0;i<b.length;i+=8192)x+=String.fromCharCode(...b.subarray(i,i+8192));return btoa(x);};
      overlayEvidence={legs,summary,lockedReceivers:{width:W,height:H,format:"u32 identity, f32 depth bits, rgba8 mask; three words per pixel",A1:encodeWordBuffer(A.u),B1:encodeWordBuffer(B.u)},quality:{matched,unmatched,sky,maskMismatch,maxRgb,pending,unknownAlpha,allPendingA:A.pending,allPendingB:B.pending,allOtherAlphaA:A.otherAlpha,allOtherAlphaB:B.otherAlpha,producerConsumerMismatch:A.mismatch+B.mismatch}};
      console.log("R2.08 real wind overlay ABBA "+JSON.stringify({summary,quality:overlayEvidence.quality,actualWork:legs.map(x=>({label:x.label,work:x.work}))}));
      assert.ok(matched>0&&A.mismatch===0&&B.mismatch===0,"actual overlay producer/consumer comparison missing");
    }
    return {
      passed: true,
      overlayEvidence,
      l2,
      statusA,
      phaseBSteady: phaseBStatuses[phaseBStatuses.length - 1],
      phaseCSteady: phaseCStatuses[phaseCStatuses.length - 1],
      reenterTransition,
      reenterSteady,
      restSteady,
      unifiedWindStatus,
      backToSeparated,
      nearChangedPx: maxNearChangedPx,
      nearMaxDelta: Number(maxNearDelta.toFixed(4)),
      staticShadowDarkPxT0: staticStatsT0.darkPx,
      staticShadowDarkPxPhaseB: staticStatsB.darkPx,
      staticShadowMeanDelta: Number(staticDiff.meanDelta.toFixed(5)),
      errors,
      images
    };
  } finally {
    if(l2Audit){setSunShadowAuditCapture(false);if(originalSunEncode)sunOwner.encode=originalSunEncode;auditBuffer?.destroy();}
    view.dispose();
    target.destroy();
    renderer.destroy();
  }
}

/** Same authored tree geometry, sun, camera, wind phases and native consumer
 * with GI off/on. Ordinary timestamps and separate work receipts retained. */
export async function runR219WindGiGpu() {
  const off=await runVsmFoliageStaticDynamicGpu({giEnabled:false,l2Audit:true});
  const on=await runVsmFoliageStaticDynamicGpu({giEnabled:true,l2Audit:true});
  assert.equal(off.l2.giEnabled,false);assert.equal(on.l2.giEnabled,true);
  assert.ok(on.l2.gi?.worldReady,"GI true label is not an actual ready world");
  const strip=({images,...x})=>x;
  return {passed:true,off:strip(off),on:strip(on),images:[...off.images.map(x=>({...x,name:x.name+"-gi-off"})),...on.images.map(x=>({...x,name:x.name+"-gi-on"}))]};
}
/** Ordinary production soft Sun filtering (not the original point-only VSM
 * isolation), exactly the same wind scene and GI-on/off options within a leg. */
export async function runR219WindFullGiGpu() {
  const off=await runVsmFoliageStaticDynamicGpu({giEnabled:false,l2Audit:true,fullFilter:true});
  const on=await runVsmFoliageStaticDynamicGpu({giEnabled:true,l2Audit:true,fullFilter:true});
  assert.equal(off.l2.giEnabled,false);assert.equal(on.l2.giEnabled,true);assert.ok(on.l2.gi?.worldReady);
  const strip=({images,...x})=>x;
  return {passed:true,off:strip(off),on:strip(on),images:[...off.images.map(x=>({...x,name:x.name+"-full-gi-off"})),...on.images.map(x=>({...x,name:x.name+"-full-gi-on"}))]};
}
export async function runR208RealWindOverlayGpu(){const result=await runVsmFoliageStaticDynamicGpu({giEnabled:true,l2Audit:true,fullFilter:true,overlayAudit:true});return result;}

/** GV-002 full-amplitude physical WPO: actual Native view and directional
 * shadow both consume the same authored geometry across the retired 35 m
 * shadow-only geometry policy. No old performance claims are reused. */
export async function runGv002NativeFarWpoGpu() {
  return runVsmFoliageStaticDynamicGpu({fullGeometryWpo:true});
}
