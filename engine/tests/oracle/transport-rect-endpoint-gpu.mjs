/** Actual Classroom source GLB endpoint regression. No scene-wide causal/performance claim.
 * Source canonical GLB SHA256 77d6398e9123425426117f417522b8773e5b033ba19e81d2ffbe67cdcc16d39c.
 * Receiver woodWindow.011 triangle264; fixed source q and independent real short blockers.
 * Key2 old full segment blocker is beyond existing 0.08m shortening: both actual rays clear.
 */
import * as generator from "../../.test-dist/shaders/lighting/megalights_v2.js";
import * as codec from "../../.test-dist/shaders/deferred_surface_read.js";
const hash=async text=>Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256",new TextEncoder().encode(text))),x=>x.toString(16).padStart(2,"0")).join("");
const cases={
  "2": {
    "q": [
      3.784358501434326,
      1.431441007182002,
      2.451087145775091
    ],
    "p": [
      3.6636749498355377,
      1.9002294482419095,
      0.686057682402939
    ],
    "geomN": [
      -4.768372083805572e-07,
      2.2350824097572466e-07,
      0.9999999999998612
    ],
    "bias": 0.002,
    "origin": [
      3.663674948881863,
      1.900229448688926,
      0.6880576824029386
    ],
    "physicalDirection": [
      0.06593985228773694,
      -0.25613963251972344,
      0.9643881088715955
    ],
    "physicalDistance": 1.830206580872679,
    "oldHit": [
      "wall.016",
      1.7804860207624356,
      11,
      [
        3.7811763286590576,
        0.9326767390854016,
        2.4051370314340694
      ],
      [
        3.5894131269305944,
        2.9527516186095535,
        2.4051378110462958
      ],
      [
        3.7811763286590576,
        2.9527516186095535,
        2.4051378110462958
      ]
    ],
    "correctedHit": null,
    "correctedDirection": [
      0.06600941453318666,
      -0.2564098413522012,
      0.9643115422158571
    ],
    "correctedDistance": 1.8282778813587044
  },
  "0": {
    "q": [
      3.784358501434326,
      1.431441007182002,
      0.6955682411789894
    ],
    "p": [
      3.6636749498355377,
      1.9002294482419095,
      0.686057682402939
    ],
    "geomN": [
      -4.768372083805572e-07,
      2.2350824097572466e-07,
      0.9999999999998612
    ],
    "bias": 0.002,
    "origin": [
      3.663674948881863,
      1.900229448688926,
      0.6880576824029386
    ],
    "physicalDirection": [
      0.2492602349760498,
      -0.9682373067799375,
      0.019643141785824478
    ],
    "physicalDistance": 0.48416688530516877,
    "oldHit": null,
    "correctedHit": null,
    "correctedDirection": [
      0.24927833741901378,
      -0.9683076179688717,
      0.015513461156754055
    ],
    "correctedDistance": 0.4841317292228451
  },
  "3": {
    "q": [
      3.784358501434326,
      0.9880948793143034,
      0.6955682411789894
    ],
    "p": [
      3.6636749498355377,
      1.9002294482419095,
      0.686057682402939
    ],
    "geomN": [
      -4.768372083805572e-07,
      2.2350824097572466e-07,
      0.9999999999998612
    ],
    "bias": 0.002,
    "origin": [
      3.663674948881863,
      1.900229448688926,
      0.6880576824029386
    ],
    "physicalDirection": [
      0.13115883536366793,
      -0.9913074828391697,
      0.010336071454637318
    ],
    "physicalDistance": 0.9201328394245475,
    "oldHit": [
      "woodWindow.011",
      0.0879472615287699,
      149,
      [
        3.6735372857219777,
        1.8142175514060246,
        0.6860575224822469
      ],
      [
        3.6833797759934725,
        1.8073278295800281,
        1.0855827631647161
      ],
      [
        3.683379969787263,
        1.8073278295800512,
        0.679167789033112
      ]
    ],
    "correctedHit": [
      "woodWindow.011",
      0.08794549340760527,
      149,
      [
        3.6735372857219777,
        1.8142175514060246,
        0.6860575224822469
      ],
      [
        3.6833797759934725,
        1.8073278295800281,
        1.0855827631647161
      ],
      [
        3.683379969787263,
        1.8073278295800512,
        0.679167789033112
      ]
    ],
    "correctedDirection": [
      0.13116147324341465,
      -0.9913274127674946,
      0.008162636358586156
    ],
    "correctedDistance": 0.9201143412631061
  }
};
export async function runTransportRectEndpointGpu(device){
 if(!device) throw Error("expected existing oracle GPU device");
  const src=generator.megaLightsV2StochRayGenWgsl(true);
  const begin=src.indexOf("fn ml_rect_visibility_ray("),end=src.indexOf("fn ml_intersect_rect_light(",begin);
  if(begin<0||end<=begin)throw Error("actual current production helper missing");
  const helper=src.slice(begin,end);
  for(const compact of [true,false]){
    const actual=generator.megaLightsV2StochRayGenWgsl(compact);
    if(actual.split("ml_rect_visibility_ray(q_pt,ray_orig,").length!==4)throw Error("not all 3 actual Rect producer branches use helper");
  }
  const endBias=generator.MEGALIGHTS_V2_RAY_END_BIAS_M;
  if(endBias!==0.08)throw Error("existing endpoint shortening changed");
  const entries=Object.entries(cases),input=new Float32Array(entries.length*12);
  entries.forEach(([,w],i)=>{input.set([...w.q,1,...w.origin,1,...w.physicalDirection,w.physicalDistance],i*12);});
  const source=helper+codec.DEFERRED_OCT_CODEC_WGSL+`
@group(0) @binding(0) var<storage,read> fixture_in:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> fixture_out:array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
 let q=fixture_in[id.x*3u].xyz;let o=fixture_in[id.x*3u+1u].xyz;let physical=fixture_in[id.x*3u+2u];
 let ray=ml_rect_visibility_ray(q,o,physical.xyz);
 let packedNew=pack2x16snorm(deferred_oct_encode(ray.xyz));
 let packedOld=pack2x16snorm(deferred_oct_encode(physical.xyz));
 let lenNew=unpack2x16float(pack2x16float(vec2f(ray.w,0.0))).x;
 let lenOld=unpack2x16float(pack2x16float(vec2f(physical.w,0.0))).x;
 fixture_out[id.x*4u]=ray;
 fixture_out[id.x*4u+1u]=vec4f(deferred_oct_decode(unpack2x16snorm(packedNew)),lenNew);
 fixture_out[id.x*4u+2u]=vec4f(deferred_oct_decode(unpack2x16snorm(packedOld)),lenOld);
 fixture_out[id.x*4u+3u]=vec4f(max(0.002,lenNew-${endBias}),max(0.002,lenOld-${endBias}),0,0);
}`;
  const module=device.createShaderModule({code:source,label:"Classroom actual Rect endpoint helper"});
  const info=await module.getCompilationInfo();if(info.messages.some(x=>x.type==="error"))throw Error(JSON.stringify(info.messages));
  const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});
  const inBuf=device.createBuffer({size:input.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
  const outBuf=device.createBuffer({size:entries.length*64,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  const read=device.createBuffer({size:entries.length*64,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  device.queue.writeBuffer(inBuf,0,input);
  const enc=device.createCommandEncoder(),pass=enc.beginComputePass();
  pass.setPipeline(pipe);pass.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:inBuf}},{binding:1,resource:{buffer:outBuf}}]}));
  pass.dispatchWorkgroups(entries.length);pass.end();enc.copyBufferToBuffer(outBuf,0,read,0,outBuf.size);device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();await read.mapAsync(GPUMapMode.READ);
  const values=Array.from(new Float32Array(read.getMappedRange().slice(0)));read.unmap();read.destroy();inBuf.destroy();outBuf.destroy();
 const rows=[];
 const sub=(a,b)=>a.map((x,i)=>x-b[i]),dot=(a,b)=>a.reduce((n,x,i)=>n+x*b[i],0),cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
 const tri=(o,d,max,hit)=>{if(!hit)return false;const [,t,index,a,b,c]=hit,e=sub(b,a),f=sub(c,a),p=cross(d,f),det=dot(e,p);if(Math.abs(det)<1e-10)return false;const z=sub(o,a),u=dot(z,p)/det,q=cross(z,e),v=dot(d,q)/det,tt=dot(f,q)/det;return u>=0&&v>=0&&u+v<=1&&tt>.002&&tt<max;};
 const endpoint=(o,d,l)=>o.map((x,i)=>x+d[i]*l),err=(a,b)=>Math.hypot(...sub(a,b));
 let passed=true;
 Object.entries(cases).forEach(([key,w],i)=>{
  const a=values.slice(i*16,i*16+4),n=values.slice(i*16+4,i*16+8),old=values.slice(i*16+8,i*16+12),short=values.slice(i*16+12,i*16+14);
  const exactError=err(endpoint(w.origin,a.slice(0,3),a[3]),w.q);
  const packedError=err(endpoint(w.origin,n.slice(0,3),n[3]),w.q);
  const physicalError=err(endpoint(w.origin,old.slice(0,3),old[3]),w.q);
  const oldOcclusion=tri(w.origin,old.slice(0,3),short[1],w.oldHit);
  const newOcclusion=tri(w.origin,n.slice(0,3),short[0],w.correctedHit??w.oldHit);
  // Source geometry controls: key3 is actually blocked even after production
  // endpoint shortening; key0 no actual blocker. Key2 blocker lies beyond
  // shortening and is NOT a current false-shadow claim.
  const expectedBlock=key==="3";
  const rowPassed=exactError<1e-5&&packedError<=Math.max(1e-4,a[3]/1024+a[3]*.0002)&&oldOcclusion===expectedBlock&&newOcclusion===expectedBlock;
  passed&&=rowPassed;rows.push({key,exactError,packedError,physicalError,short,oldOcclusion,newOcclusion,expectedBlock,rowPassed,actualSourceIdentity:w.oldHit?.slice(0,3)??null});
 });

 const receipt={passed,endBias,rows,helperSha256:await hash(helper),actualGeneratorSha256:await hash(src),rawValues:values,qualification:"ACTUAL_GENERATED_HELPER_GPU_PLUS_INDEPENDENT_REAL_GLTF_GEOMETRY_SHORTENED_CONTROL; NOT WHOLE SCENE CAUSALITY"};
 if(!passed)throw Error("Rect endpoint helper oracle RED: "+JSON.stringify(receipt));
 return receipt;
}
