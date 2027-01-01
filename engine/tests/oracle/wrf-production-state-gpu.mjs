import {sparseDirectSampleWgsl} from "../../.test-dist/shaders/gi/sparse_direct_sample.js";
import {
  WRF_COMMON_WGSL, WRF_ACTIVE_FACE_WGSL, WRF_TOTAL_VOXELS, WRF_TOTAL_FACES, WRF_MAX_ACTIVE_FACES,
  WRF_OCC_ARENA_WORDS, WRF_SURFACE_WORDS, WRF_FIELD_WORDS, WRF_FIELD_SURFACE_OFFSET, WRF_FIELD_DIRECT_OFFSET, WRF_FIELD_TOTAL_OFFSET, WRF_FIELD_QUALITY_OFFSET, WRF_TOTAL_MASK, WRF_TOTAL_COARSE_WORDS, WRF_ACTIVE_DENSE_FLAG,
  wrfBuildMipsAndCompactWgsl, wrfClearRegionWgsl, wrfDdaHelpersWgsl, wrfInjectDirectWgsl,wrfResolveDirectWgsl,wrfCollectLinksWgsl,wrfResolveLinksWgsl, wrfPropagateBounceWgsl,wrfVoxelizeWgsl,wrfSurfaceMaterialWgsl,
} from "../../.test-dist/shaders/gi/world_radiance_field.js";
import {
  GI_LIGHT_GRID_DIM, GI_LIGHT_GRID_K_LIGHT, GI_LIGHT_GRID_GLOBAL_MAX, GI_LIGHT_GRID_COUNTS_OFFSET,
  GI_LIGHT_GRID_INDICES_OFFSET, GI_LIGHT_GRID_TAIL_META_OFFSET, GI_LIGHT_GRID_TAIL_POOL_OFFSET,
} from "../../.test-dist/gpu/GiLightGridAbi.js";
import { giBuildLightGridCpu } from "../../.test-dist/render/gi/GiLightGrid.js";

function check(ok, reason) { if (!ok) throw new Error("WRF: " + reason); }
const ceil64 = (n) => Math.ceil(n / 64);
function rgb9e5Decode(word) {
  const s = 2 ** ((word >>> 27) - 24);
  return [word & 511, (word >>> 9) & 511, (word >>> 18) & 511].map(x => x * s);
}
function rgb9e5EncodeExactInteger(n) {
  // The test uses only exactly representable 0, 1 and 2 values, with shared exponent 17.
  return n === 0 ? 0 : ((17 << 27) | (n * 128) | (n * 128 << 9) | (n * 128 << 18)) >>> 0;
}
function closeRgb(word, expected, label) {
  const actual = rgb9e5Decode(word);
  for (let i = 0; i < 3; i++) check(Math.abs(actual[i] - expected) <= 0.025, label + " actual=" + actual + " expected=" + expected);
  return actual;
}

export async function runWrfProductionStateGpu(device) {
  const buffers = [], textures = [];
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
  const make = (size, usage = storage) => {
    const b = device.createBuffer({ size, usage }); buffers.push(b); return b;
  };
  const put = (b, data, offset = 0) => device.queue.writeBuffer(b, offset, data);
  const entries = (bs) => bs.map((buffer, binding) => ({ binding, resource: { buffer } }));
  async function pipeline(mod, entry, layout = "auto") {
    return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint: entry } });
  }
  function group(p, bs, index = 0) {
    return device.createBindGroup({ layout: p.getBindGroupLayout(index), entries: entries(bs) });
  }
  async function words(src, count, offset=0) {
    const dst = make(count * 4, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(src, offset, dst, 0, count * 4);
    device.queue.submit([enc.finish()]);
    await dst.mapAsync(GPUMapMode.READ);
    const value = new Uint32Array(dst.getMappedRange().slice(0));
    dst.unmap();
    return value;
  }
  async function compute(p, g, count, extra = null) {
    const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
    pass.setPipeline(p); pass.setBindGroup(0, g);
    for(const x of (extra??[]))pass.setBindGroup(x.index,x.group);
    pass.dispatchWorkgroups(count); pass.end(); device.queue.submit([enc.finish()]);
  }

  try {
    const occ = make(WRF_FIELD_WORDS * 4);
    const active = make((WRF_MAX_ACTIVE_FACES + 1) * 4);
    const args = make(32, storage | GPUBufferUsage.INDIRECT);
    const params = make(160, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const seen = make(WRF_TOTAL_FACES * 4);

    // Real producer module and real consumer function, not a copied algorithm.
    const mod = device.createShaderModule({ code: wrfBuildMipsAndCompactWgsl() });
    const layout = device.createBindGroupLayout({ entries: [0, 1, 2].map(binding => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } })) });
    const allLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const [mip1, mip2, compact, finalize] = await Promise.all(["wrf_build_mip1", "wrf_build_mip2", "wrf_compact_active", "wrf_finalize_active_args"].map(name => pipeline(mod, name, allLayout)));
    const pg = device.createBindGroup({ layout, entries: entries([occ, active, args]) });
    const consume = await pipeline(device.createShaderModule({ code: `
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(2) var<storage, read> wrf_active: array<u32>;
@group(0) @binding(3) var<storage, read_write> seen: array<atomic<u32>>;
${WRF_ACTIVE_FACE_WGSL}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let key = wrf_active_face(id.x);
  if (key != 0xffffffffu) { atomicAdd(&seen[(key >> 3u) * 6u + (key & 7u)], 1u); }
}` }), "main");
    const cg = group(consume, [params, occ, active, seen]);
    const pv = new ArrayBuffer(160), pu = new Uint32Array(pv), pf = new Float32Array(pv);
    pf.set([0,0,0,1, -64,-64,-64,3, -128,-128,-128,9], 0);
    const reset = () => {
      put(args, Uint32Array.from([0,1,1,0,0,1,1,0]));
      const e = device.createCommandEncoder(); e.clearBuffer(seen); device.queue.submit([e.finish()]);
    };
    async function publish() {
      const e = device.createCommandEncoder(), p = e.beginComputePass();
      p.setBindGroup(0, pg);
      for (const [pipe, n] of [[mip1, ceil64(WRF_TOTAL_MASK)], [mip2, ceil64(WRF_TOTAL_COARSE_WORDS)], [compact, ceil64(WRF_TOTAL_VOXELS)], [finalize, 1]]) {
        p.setPipeline(pipe); p.dispatchWorkgroups(n);
      }
      p.end(); device.queue.submit([e.finish()]);
    }
    async function consumePhase(full, phase) {
      pu[24] = phase; pu[31] = full ? 1 : 0; put(params, pu);
      const e = device.createCommandEncoder(), p = e.beginComputePass();
      p.setPipeline(consume); p.setBindGroup(0,cg); p.dispatchWorkgroupsIndirect(args,full ? 0 : 16); p.end();
      device.queue.submit([e.finish()]);
    }
    const domains = [];
    for (const n of [77, 50000]) {
      const occupied = new Uint32Array(WRF_OCC_ARENA_WORDS);
      for (let v = 0; v < n; v++) occupied[v] = 127;
      put(occ, occupied); reset(); await publish();
      const a = await words(args, 8), header = (await words(active, 1))[0];
      const demand = n * 6, dense = demand > WRF_MAX_ACTIVE_FACES;
      check(a[3] === demand, "producer dropped raw count");
      check(Boolean(header & WRF_ACTIVE_DENSE_FLAG) === dense, "dense selection mismatch");
      check((header & 0x7fffffff) === (dense ? WRF_TOTAL_FACES : demand), "domain size mismatch");
      // Evaluate all four steady slices (the full update uses the same domain, offset 0).
      for(let phase=0;phase<4;phase++) await consumePhase(false, phase);
      const visits = await words(seen, WRF_TOTAL_FACES);
      for(let i=0; i<visits.length;i++) check(visits[i] === (i < demand ? 1 : 0), "wrong coverage/duplicate at face "+i);
      domains.push({ activeFaces: demand, dense, visits: demand, missingOrDuplicate: 0 });
    }

    // A thin off-axis occupied strip forces >24 true individual DDA steps before the actual hit.
    // The old fixed iteration cap treated this occupied destination as a miss.
    const occupied = new Uint32Array(WRF_OCC_ARENA_WORDS);
    for (let x=0;x<64;x++) occupied[64+x]=65; // y=1 neighbouring ray's row
    occupied[50]=66;
    const anchored=new Uint32Array(WRF_SURFACE_WORDS); anchored[0]=(512<<22)>>>0;anchored[2]=0x02ffffff;
    put(occ,anchored,(WRF_FIELD_SURFACE_OFFSET+(50*6+1)*WRF_SURFACE_WORDS)*4);
    put(occ,occupied); reset(); await publish(); put(params,pu);
    const rayOut = make(16);
    const dda = await pipeline(device.createShaderModule({code:`
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(2) var<storage, read_write> out: array<u32>;
${wrfDdaHelpersWgsl("wrf_occ","wrf_occ",false,"wrf_occ",WRF_FIELD_TOTAL_OFFSET)}
@compute @workgroup_size(1) fn main() {
  let h = wrf_trace_dda(vec3f(0.1,0.5,0.5),vec3f(1.0,0.0,0.0),0.0,63.0,0u,false,false);
  out[0] = select(0u,1u,h.hit); out[1]=bitcast<u32>(h.t);
  let miss = wrf_trace_dda(vec3f(0.1,0.5,0.5),vec3f(1.0,0.0,0.0),0.0,30.0,0u,false,false);
  out[2] = select(0u,1u,miss.hit);
}`}),"main");
    await compute(dda,group(dda,[params,occ,rayOut]),1);
    const ray=await words(rayOut,4), t=new Float32Array(ray.buffer)[1];
    check(ray[0]===1 && Math.abs(t-49.9)<0.01 && ray[2]===0,"DDA remote blocker or finite interval incorrect: "+ray+" t="+t);

    // Execute the local clear production kernel with an independently enumerated box.
    // No neighboring field (including face radiance) may be overwritten.
    const vCount=256, fCount=vCount*6;
    const links=make(WRF_TOTAL_FACES*8*4), sentinel=0xdeadbeef;
    const ranges=[[occ,vCount,1,0],[occ,fCount*WRF_SURFACE_WORDS,6*WRF_SURFACE_WORDS,WRF_FIELD_SURFACE_OFFSET*4],
      [occ,fCount,6,WRF_FIELD_DIRECT_OFFSET*4],[occ,fCount,6,WRF_FIELD_TOTAL_OFFSET*4],
      [occ,fCount,6,WRF_FIELD_QUALITY_OFFSET*4],[links,fCount*8,48,0]];
    for(const [buffer,n,,offset] of ranges)put(buffer,new Uint32Array(n).fill(sentinel),offset);
    const clearParams = new Uint32Array(40);
    clearParams.set([3,1,0],33);
    clearParams.set([7,4,1,1],36);
    const cp=make(160,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    put(cp,clearParams);
    const clearP=await pipeline(device.createShaderModule({code:wrfClearRegionWgsl()}),"wrf_clear_region");
    const clearG=group(clearP,[cp,occ,links]);
    await compute(clearP,clearG,1);
    let checkedWords=0;
    for (const [buffer,n,stride,offset] of ranges) {
      const results=await words(buffer,n,offset);
      for(let k=0;k<n;k++) {
        const v=Math.floor(k/stride), x=v%64, y=Math.floor(v/64);
        const inside=x>=3&&x<7&&y>=1&&y<4;
        check(results[k]===(inside?0:sentinel),"dirty-region reset touched wrong word "+k);
        checkedWords++;
      }
    }

    // Execute the actual direct shader with 70 global sources + 40 local sources.
    // Both mandatory tail lists must contribute; CPU independent light integral is analytic.
    const lights=[];
    for (let i=0;i<70;i++) lights.push({id:i,type:2,posOrDir:[1,0,0],colorIntensity:[0.08,0.08,0.08],range:0,spotDir:[0,0,0],coneCos:0,penumbraCos:0,radius:0,castsShadow:false,importance:1});
    const receiver=[3071/4095,0.5,0.5], dist=2, range=5;
    for(let i=0;i<40;i++) lights.push({id:70+i,type:0,posOrDir:[receiver[0]+dist,receiver[1],receiver[2]],colorIntensity:[0.2,0.2,0.2],range,spotDir:[0,0,0],coneCos:0,penumbraCos:0,radius:0,castsShadow:false,importance:1});
    const built=giBuildLightGridCpu(lights,[0,0,0]);
    check(built.globalTailCount===6 && built.pageOverflows>0,"fixture failed to exercise tails");
    const gd = new Uint32Array(GI_LIGHT_GRID_TAIL_POOL_OFFSET+built.tailPool.length+1);
    gd.set(built.globalIndices,0);gd.set(built.pageCounts,GI_LIGHT_GRID_COUNTS_OFFSET);
    gd.set(built.pageIndices,GI_LIGHT_GRID_INDICES_OFFSET);gd.set(built.pageTailMeta,GI_LIGHT_GRID_TAIL_META_OFFSET);gd.set(built.tailPool,GI_LIGHT_GRID_TAIL_POOL_OFFSET);
    const lb=make(built.recordData.byteLength),grid=make(gd.byteLength),lu=make(32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    put(lb,built.recordData);put(grid,gd);put(lu,new Uint32Array([0,0,0,built.globalTailCount,built.lightCount,built.globalCount,GI_LIGHT_GRID_K_LIGHT,GI_LIGHT_GRID_DIM]));
    const anchor=(3071|(1023<<12)|(512<<22))>>>0;
    put(occ,new Uint32Array([anchor,0x007f007f,0x02ffffff,0,123,456,rgb9e5EncodeExactInteger(1),0,0x20000000]),WRF_FIELD_SURFACE_OFFSET*4);
    put(occ,new Uint32Array([rgb9e5EncodeExactInteger(1),0,0,0,0,0]),WRF_FIELD_DIRECT_OFFSET*4);
    put(occ,new Uint32Array([rgb9e5EncodeExactInteger(2),0,0,0,0,0]),WRF_FIELD_TOTAL_OFFSET*4);
    put(active,new Uint32Array([1,0]));pu[24]=0;pu[31]=1;put(params,pu);
    // Enumerate one seed per actual uniform selection interval, not many
    // random frames. The independent integral is the sum of all 110 real lights.
    function hash32(seed){const v=(Math.imul(seed,747796405)+2891336453)>>>0;
      const w=Math.imul((v>>>((v>>>28)+4))^v,277803737)>>>0;return ((w>>>22)^w)>>>0;}
    const n=lights.length,seeds=new Uint32Array(n),seenSupport=new Uint8Array(n);
    const threshold=(2**32)%n;
    for(let seed=0,filled=0;filled<n&&seed<100000;seed++){
      const h=hash32(seed);if(h<threshold)continue;const k=h%n;
      if(!seenSupport[k]){seenSupport[k]=1;seeds[k]=seed;filled++;}
    }
    check(seenSupport.every(x=>x===1),"complete exact selection support");
    const seedBuffer=make(n*4),sampleOutput=make(n*16);put(seedBuffer,seeds);
    const draw=await pipeline(device.createShaderModule({code:`
${WRF_COMMON_WGSL}
${sparseDirectSampleWgsl(0,0)}
@group(0) @binding(3) var<storage,read> seeds:array<u32>;
@group(0) @binding(4) var<storage,read_write> values:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=arrayLength(&seeds){return;}
 let n=vec3f(1,0,0);let r=WrfDirectReceiver(n,n,n,n,vec3f(1),vec4f(0),0x20000000u);
 let s=sparse_direct_sample(vec3f(${receiver.join(",")}),r,n,vec3f(0),0,seeds[id.x]);
 values[id.x]=vec4f(s.rgb,select(0.0,1.0,s.shadow));
}`}),"main");
    await compute(draw,group(draw,[lu,lb,grid,seedBuffer,sampleOutput]),Math.ceil(n/64));
    const samples=new Float32Array((await words(sampleOutput,n*4)).buffer);
    const directRgb=[0,0,0];for(let i=0;i<n;i++){for(let c=0;c<3;c++)directRgb[c]+=samples[i*4+c]/n;check(samples[i*4+3]===0,"shadowless light requested a query");}
    const window=(1-(dist/range)**4)**2;
    const expected=(70*0.08+40*0.2*window/(dist*dist))/Math.PI;
    for(const v of directRgb)check(Math.abs(v-expected)<=.025,"sample distribution/compensation: "+v+" != "+expected);
    // Execute actual direct publication with independently fixed true miss.
    const task=make(48),fakeHit=make(192),countBuf=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    const rec=new ArrayBuffer(48);new Float32Array(rec).set([0,0,0,0,expected,expected,expected,0]);put(task,new Uint32Array(rec));
    put(fakeHit,new Uint32Array(48));put(countBuf,new Uint32Array([1,1,1,1]));
    pf[19]=1;put(params,pu);
    const resolveDirect=await pipeline(device.createShaderModule({code:wrfResolveDirectWgsl()}),"main");
    await compute(resolveDirect,group(resolveDirect,[params,occ,task,fakeHit,countBuf]),1);
    const d=(await words(occ,1,WRF_FIELD_DIRECT_OFFSET*4))[0],totalWord=(await words(occ,1,WRF_FIELD_TOTAL_OFFSET*4))[0];
    closeRgb(d,expected,"actual sampled direct visibility");const rebased=closeRgb(totalWord,expected+1,"previous indirect retained");
    await pipeline(device.createShaderModule({code:wrfInjectDirectWgsl()}),"wrf_inject_direct");
    await pipeline(device.createShaderModule({code:wrfCollectLinksWgsl()}),"main");
    await pipeline(device.createShaderModule({code:wrfResolveLinksWgsl()}),"main");
    // Compile snapshot propagation's real production shader for both environment variants.
    await Promise.all(["atlas","phys-fallback"].map(mode=>pipeline(device.createShaderModule({code:wrfPropagateBounceWgsl(mode)}),"wrf_propagate_bounce")));
    await Promise.all([
      pipeline(device.createShaderModule({code:wrfVoxelizeWgsl()}),"wrf_voxelize"),
      ...["wrf_finalize_samples","wrf_resolve_surface"].map(name=>pipeline(device.createShaderModule({code:wrfSurfaceMaterialWgsl()}),name)),
    ]);
    return { dirtyRegion: { clearedVoxels: 12, checkedWords, outsidePreserved: true }, domains, longDda:{hit:true,t,shortIntervalMiss:true}, lightGrid:{count:lights.length,globalTail:built.globalTailCount,pageOverflow:built.pageOverflows,expected,directRgb,rebased}, propagationShadersCompiled:2 };
  } finally {
    for(const b of buffers) b.destroy();
    for(const t of textures) t.destroy();
  }
}
