// Read-only observations of actual AO -> Native Temporal -> RCAS products.
// Phase freezing is a diagnostic control; production has no such switch.
export const grainRegions = [[60,60], [475,180], [600,260], [820,560], [450,495]];
const side = 64, pixels = side * side * grainRegions.length;
const channels = 16, byteSize = (pixels * channels + 16) * 4;

function observationWgsl(ao) {
  return `
struct Frame { size: vec2u, valid: u32, pad: u32, jitter: vec2f, previous: vec2f, delta: f32, far: f32, pad2: vec2f }
@group(0) @binding(9) var<uniform> frame: Frame;
${ao ? `struct Ao { values: array<vec4f,6> }
@group(0) @binding(0) var final_ao: texture_2d<f32>;
@group(0) @binding(1) var raw_ao: texture_2d<f32>;
@group(0) @binding(2) var edges: texture_2d<f32>;
@group(0) @binding(10) var<uniform> ao: Ao;` : ''}
@group(0) @binding(3) var source: texture_2d<f32>;
@group(0) @binding(4) var history: texture_2d<f32>;
@group(0) @binding(5) var sharpened: texture_2d<f32>;
@group(0) @binding(6) var masks: texture_2d<f32>;
@group(0) @binding(7) var seed: texture_2d<f32>;
@group(0) @binding(8) var response: texture_2d<f32>;
@group(0) @binding(11) var<storage,read_write> output: array<vec4f>;
fn luminance(rgb: vec3f) -> f32 { return dot(rgb, vec3f(0.2126,0.7152,0.0722)); }
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= 64u || id.y >= ${side*grainRegions.length}u) { return; }
  let regions = array<vec2i,${grainRegions.length}>(${grainRegions.map(([x,y])=>`vec2i(${x},${y})`).join(',')});
  let p = regions[id.y / 64u] + vec2i(i32(id.x), i32(id.y % 64u));
  let index = id.y * 64u + id.x;
  let mask = textureLoad(masks,p,0);
  let facts = textureLoad(seed,p,0);
  let native = textureLoad(response,p,0);
  output[index*4u] = vec4f(${ao ? 'textureLoad(raw_ao,p,0).x,textureLoad(final_ao,p,0).x,textureLoad(edges,p,0).x' : '1.0,1.0,1.0'},luminance(textureLoad(source,p,0).rgb));
  output[index*4u+1u] = vec4f(luminance(textureLoad(history,p,0).rgb),luminance(textureLoad(sharpened,p,0).rgb),mask.xy);
  output[index*4u+2u] = vec4f(mask.zw,facts.xy*vec2f(frame.size));
  output[index*4u+3u] = vec4f(native.xy,facts.w,f32(frame.valid));
  if (index == 0u) {
    output[${pixels*4}u] = vec4f(frame.jitter,frame.previous);
    output[${pixels*4+1}u] = vec4f(${ao ? 'ao.values[3].w' : '0.0'},f32(frame.valid),vec2f(frame.size));
  }
}`;
}

function summarize(frames) {
  const names = ['wall','door-edge','door-panel','floor','step-silhouette'];
  return grainRegions.map((origin, region) => {
    const begin = region * side * side, end = begin + side * side;
    const metrics = { name: names[region], origin, pixels: end-begin };
    for (const [name, channel] of [['rawAO',0],['finalAO',1],['inputHDR',3],['historyHDR',4],['sharpenedHDR',5]]) {
      let variance = 0, mean = 0, bias = 0, count = 0;
      for (let p = begin; p < end; p++) {
        let sum = 0, squares = 0, target = 0;
        for (const f of frames) { const v = f[p*channels+channel]*(channel===0?1.5:1); sum+=v; squares+=v*v; target+=f[p*channels+3]; }
        const m = sum/frames.length;
        variance += Math.max(0,squares/frames.length-m*m);
        mean += m; bias += (frames.at(-1)[p*channels+channel]-target/frames.length)**2; count++;
      }
      metrics[name] = { mean: mean/count, temporalRms: Math.sqrt(variance/count),
        rawWorkingScaleRestored: channel===0,
        distanceToUnreconstructedInputMean: channel>=3 ? Math.sqrt(bias/count) : null };
    }
    for (const [name,channel] of [['coverage',6],['reactive',7],['shadingChange',8],['confidence',9],['sourceReactive',12],['motionValid',13]]) {
      let sum=0, zeros=0, count=0;
      for(const f of frames)for(let p=begin;p<end;p++){const v=f[p*channels+channel];sum+=v;zeros+=Number(v<.01);count++;}
      metrics[name]={mean:sum/count,zeroFraction:zeros/count};
    }
    let motionSquared=0;
    for(const f of frames) {
      const at=pixels*channels,jx=f[at],jy=f[at+1],px=f[at+2],py=f[at+3];
      for(let p=begin;p<end;p++) motionSquared+=(-f[p*channels+10]+jx-px)**2+(-f[p*channels+11]+jy-py)**2;
    }
    metrics.unjitteredMotionRmsPixels=Math.sqrt(motionSquared/((end-begin)*frames.length));
    const gradient = channel => {
      let squared=0,count=0;
      for(let y=0;y<side-1;y++)for(let x=0;x<side-1;x++){
        const p=begin+y*side+x;
        const mean=at=>frames.reduce((sum,f)=>sum+f[at*channels+channel],0)/frames.length;
        squared+=(mean(p+1)-mean(p))**2+(mean(p+side)-mean(p))**2;count+=2;
      }
      return Math.sqrt(squared/count);
    };
    metrics.meanImageGradient={input:gradient(3),history:gradient(4),sharpened:gradient(5)};
    return metrics;
  });
}

// Replay only the ROI invocations with the real Resolve bindings, before the
// production dispatch. Strip both stores: the probe never writes histories.
function resolveProbeWgsl(source) {
  const replacements = [
    ['  let pixel = vec2i(id.xy);', `  if (id.x >= 64u || id.y >= ${side*grainRegions.length}u) { return; }
  let origins = array<vec2i,${grainRegions.length}>(${grainRegions.map(([x,y])=>`vec2i(${x},${y})`).join(',')});
  let pixel = origins[id.y / 64u] + vec2i(i32(id.x), i32(id.y % 64u));`],
    ['  textureStore(output_luma_history, pixel, data.history);', '  // Probe: no luma-history write.'],
    ['  let transformed = (history_color - sampled.box.center)', '  let history_before_clip = history_color;\n  let transformed = (history_color - sampled.box.center)'],
    ['  textureStore(current_history, pixel, vec4f(result, lock));', `  let index = (id.y * 64u + id.x) * 2u;
  probe[index] = vec4f(alpha, base_weight, accumulation, f32(length(transformed) > 1.0));
  probe[index+1u] = vec4f(length(history_color-history_before_clip), lock_contribution, instability, velocity);`],
  ];
  for (const [before, after] of replacements) {
    if (source.split(before).length !== 2) throw new Error(`Resolve probe seam changed: ${before}`);
    source = source.replace(before, after);
  }
  return '@group(1) @binding(0) var<storage,read_write> probe: array<vec4f>;\n'+source;
}

function resolveSummary(frames, region) {
  const result = {};
  for (const [name,channel] of [['currentAlpha',0],['baseHistoryWeight',1],['accumulation',2],['outsideVarianceBox',3],
    ['rectificationDistanceYCoCg',4],['lockContribution',5],['instability',6],['velocity4kPixels',7]]) {
    let sum=0, count=0, nonzero=0, maximum=0;
    for(const f of frames)for(let p=region*side*side;p<(region+1)*side*side;p++){
      const value=f[p*8+channel];sum+=value;count++;nonzero+=Number(value>1e-7);maximum=Math.max(maximum,value);
    }
    result[name]={mean:sum/count,maximum,nonzeroFraction:nonzero/count};
  }
  return result;
}

function visualize(frames) {
  const labels=['Raw AO ×1.5','Denoised AO','Input HDR RMS','Pre-RCAS RMS','Post-RCAS RMS'];
  const canvas=document.createElement('canvas');canvas.width=5*144;canvas.height=5*156+36;
  const context=canvas.getContext('2d');context.fillStyle='#111827';context.fillRect(0,0,canvas.width,canvas.height);
  context.font='12px sans-serif';context.fillStyle='white';
  labels.forEach((label,i)=>context.fillText(label,i*144+4,17));
  const names=['wall','door edge','door panel','floor','step silhouette'];
  for(let r=0;r<grainRegions.length;r++)for(let col=0;col<labels.length;col++){
    const image=new ImageData(side,side),channel=[0,1,3,4,5][col];
    for(let i=0;i<side*side;i++){
      const values=frames.map(f=>f[(r*side*side+i)*channels+channel]*(col===0?1.5:1));
      const mean=values.reduce((a,b)=>a+b,0)/values.length;
      // RMS uses the same linear scale for input/history/post. No auto contrast.
      const value=col<2?values[0]:Math.sqrt(values.reduce((sum,v)=>sum+(v-mean)**2,0)/values.length)*20;
      const byte=Math.round(Math.min(1,Math.max(0,value))*255);
      image.data.set([byte,byte,byte,255],i*4);
    }
    const tile=document.createElement('canvas');tile.width=side;tile.height=side;tile.getContext('2d').putImageData(image,0,0);
    context.imageSmoothingEnabled=false;context.drawImage(tile,col*144+4,r*156+32,128,128);
    context.fillText(names[r],col*144+4,r*156+175);
  }
  return canvas.toDataURL('image/png');
}

export async function runTemporalStudy(renderer, renderOnce, camera, resolveTextureView, sourceDenoise, resolveWgsl) {
  const device=renderer.device, gpu=device.createBuffer({size:byteSize,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  const cpu=device.createBuffer({size:byteSize,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  const pipelines = await Promise.all([false,true].map(ao=>device.createComputePipelineAsync({layout:'auto',
    compute:{module:device.createShaderModule({code:observationWgsl(ao)}),entryPoint:'main'}})));
  const native=renderer._nativeTemporal, preparation=renderer._xeGtaoPreparation, denoise=renderer._xeGtaoDenoise;
  const probeSize=pixels*8*4;
  const probeGpu=device.createBuffer({label:'AO study/Resolve probe',size:probeSize,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  const probeCpu=device.createBuffer({label:'AO study/Resolve readback',size:probeSize,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  const probeLayout=device.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:'storage'}}]});
  const probePipeline=await device.createComputePipelineAsync({label:'AO study/read-only Resolve replay',
    layout:device.createPipelineLayout({bindGroupLayouts:[native.resolve.layout,probeLayout]}),
    compute:{module:device.createShaderModule({code:resolveProbeWgsl(resolveWgsl)}),entryPoint:'main'}});
  const probeGroup=device.createBindGroup({layout:probeLayout,entries:[{binding:0,resource:{buffer:probeGpu}}]});
  const dispatchOriginal=native.dispatch;
  const prepareOriginal=preparation.addToGraph,denoiseOriginal=denoise.addToGraph,nativeOriginal=native.addToGraph;
  const aoProducts=new WeakMap();
  const control={freeze:false,capture:false,encoded:0};
  const originalPosition=camera.transform.position.toArray();
  const results=[];
  const scenarios=[
    {name:'fixed-phase-no-jitter',freeze:true,jitter:false,enabled:true},
    {name:'rotating-phase-no-jitter',freeze:false,jitter:false,enabled:true},
    {name:'ao-off-no-jitter',freeze:false,jitter:false,enabled:false},
    {name:'ao-off-jitter',freeze:false,jitter:true,enabled:false},
    {name:'ao-on-jitter',freeze:false,jitter:true,enabled:true},
    {name:'ao-on-slow-motion',freeze:false,jitter:true,enabled:true,motion:true},
    {name:'ao-on-stopped',freeze:false,jitter:true,enabled:true},
  ];
  const advance=async()=>{
    const before=renderer.frame_count;
    for(let attempt=0;attempt<100;attempt++){
      renderOnce();await device.queue.onSubmittedWorkDone();
      if(renderer.frame_count>before)return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    throw new Error('Temporal study frame did not submit');
  };
  try {
    native.dispatch=function(command,owner,entries,...rest){
      if(owner===this.resolve&&control.capture){
        const pass=command.beginComputePass({label:'AO study/Resolve ROI replay'});
        pass.setPipeline(probePipeline);
        pass.setBindGroup(0,device.createBindGroup({layout:owner.layout,entries}));pass.setBindGroup(1,probeGroup);
        pass.dispatchWorkgroups(8,side*grainRegions.length/8);pass.end();
      }
      return dispatchOriginal.call(this,command,owner,entries,...rest);
    };
    preparation.addToGraph=function(graph,input){
      const frame=new Proxy(input.frame,{get(target,key){if(key==='noiseIndex'&&control.freeze)return 0;return Reflect.get(target,key);}});
      return prepareOriginal.call(this,graph,{...input,frame});
    };
    denoise.addToGraph=function(graph,input){const result=denoiseOriginal.call(this,graph,input);
      aoProducts.set(graph,{...input,visibility:result});return result;};
    native.addToGraph=function(graph,input,bind){
      let analysis;
      const add=graph.add;
      graph.add=function(name,...args){
        const pass=add.call(this,name,...args);
        if(name==='Native Temporal V2/Analyze'){
          const create=pass.create;
          pass.create=function(label,...rest){const id=create.call(this,label,...rest);if(label.endsWith('/analysis'))analysis=id;return id;};
        }
        return pass;
      };
      let finalColor;
      try{finalColor=nativeOriginal.call(this,graph,input,bind);}finally{graph.add=add;}
      if(analysis===undefined)throw new Error('Temporal study missing real analysis product');
      const ao=aoProducts.get(graph);
      const frame=graph.import_resource('AO temporal observation/frame',{kind:'imported'},bind('ao-diagnostic-frame',owner=>owner.constants));
      const history=graph.import_resource('AO temporal observation/history',{kind:'imported'},bind('ao-diagnostic-history',owner=>owner.history('color','write')));
      const observer=graph.add('AO temporal observation/read actual products',{},(_data,values,context)=>{
        if(!control.capture)return;
        control.encoded++;
        const entries=[
          [3,input.color],[4,history],[5,finalColor],[6,analysis],[7,input.seed],[8,input.response],
          ...(ao?[[0,ao.visibility.scalarTexture],[1,ao.main.rawAo],[2,ao.main.edges]]:[]),
        ].map(([binding,id])=>({binding,resource:resolveTextureView(values.get(id))}));
        entries.push({binding:9,resource:{buffer:values.get(frame)}},{binding:11,resource:{buffer:gpu}});
        if(ao)entries.push({binding:10,resource:{buffer:values.get(ao.prepared.constants)}});
        const pipeline=pipelines[Number(!!ao)],encoder=context.encoder.gpu_encoder;
        const pass=encoder.beginComputePass({label:'AO temporal diagnostic ROI read'});
        pass.setPipeline(pipeline);pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
        pass.dispatchWorkgroups(8,side*grainRegions.length/8);pass.end();encoder.copyBufferToBuffer(gpu,0,cpu,0,byteSize);
        encoder.copyBufferToBuffer(probeGpu,0,probeCpu,0,probeSize);
      });
      for(const id of [input.color,history,finalColor,analysis,input.seed,input.response,frame])observer.read(id);
      if(ao)for(const id of [ao.visibility.scalarTexture,ao.main.rawAo,ao.main.edges,ao.prepared.constants])observer.read(id);
      observer.make_side_effect();return finalColor;
    };
    renderer.fsr3_enabled=true;
    renderer.render_debug_view='none';
    await device.queue.onSubmittedWorkDone();renderer._graphCache.destroy();
    for(const scenario of scenarios){
      control.freeze=scenario.freeze;control.capture=false;
      renderer.temporal_jitter_enabled=scenario.jitter;
      renderer.setAmbientOcclusionSettings({enabled:scenario.enabled,denoisePasses:1,quality:'high'});
      if(!scenario.motion&&scenario.name!=='ao-on-stopped'){
        camera.transform.position.set(...originalPosition);camera.update();
        renderer._temporal.invalidate();native.invalidate();
      }
      const warmupFrames=128;
      let resetWitness;
      for(let warm=0;warm<warmupFrames;warm++){
        control.capture=warm===0;
        await advance();
        if(warm===0){await cpu.mapAsync(GPUMapMode.READ);
          resetWitness=new Float32Array(cpu.getMappedRange()).slice(pixels*channels,pixels*channels+8);cpu.unmap();}
      }
      const frames=[],probeFrames=[],phase=[],valid=[];
      control.capture=true;
      for(let i=0;i<64;i++){
        if(scenario.motion){camera.transform.position.x+=.001;camera.update();}
        const before=control.encoded;await advance();
        if(control.encoded!==before+1)throw new Error('Temporal observer must encode exactly once per submitted frame');
        await cpu.mapAsync(GPUMapMode.READ);
        const data=Float32Array.from(new Float32Array(cpu.getMappedRange()));cpu.unmap();
        await probeCpu.mapAsync(GPUMapMode.READ);
        probeFrames.push(Float32Array.from(new Float32Array(probeCpu.getMappedRange())));probeCpu.unmap();
        frames.push(data);phase.push(data[pixels*channels+4]);valid.push(data[pixels*channels+5]);
      }
      control.capture=false;
      let denoiseOracle=null;
      if(scenario.enabled){
        denoiseOracle={max:0,pixels:0,overOneByte:0};
        for(const frame of [frames[0],frames[17],frames[63]])for(let region=0;region<grainRegions.length;region++){
          const begin=region*side*side;
          const raw=Uint8Array.from({length:side*side},(_,i)=>Math.round(frame[(begin+i)*channels]*255));
          const edges=Uint8Array.from(raw,(_,i)=>Math.round(frame[(begin+i)*channels+2]*255));
          const expected=sourceDenoise(raw,edges,side,side,true,1.2,1);
          for(let y=1;y<side-1;y++)for(let x=1;x<side-1;x++){
            const at=y*side+x,d=Math.abs(expected[at]-Math.round(frame[(begin+at)*channels+1]*255));
            denoiseOracle.max=Math.max(denoiseOracle.max,d);denoiseOracle.pixels++;denoiseOracle.overOneByte+=Number(d>1);
          }
        }
        if(denoiseOracle.overOneByte)throw new Error(`Actual Bistro denoise/source mismatch: ${JSON.stringify(denoiseOracle)}`);
      }
      results.push({scenario,phases:phase,valid,warmupFrames,resetWitness:Array.from(resetWitness),denoiseOracle,
        visualization:visualize(frames),regions:summarize(frames).map((region,i)=>({...region,resolve:resolveSummary(probeFrames,i)})),
        note:(scenario.jitter||scenario.motion?'Spatially moving input: temporal variance includes jitter/motion; not pure AO error.':'Fixed projection: input phase mean is a convergence diagnostic, not ray-traced ground truth.')+
          ' Distance to unreconstructed input also contains the current reconstruction filter response; it is not a quality score.'});
      console.log('temporal study',scenario.name,JSON.stringify(results.at(-1).regions));
    }
    return {results,regions:grainRegions,samplesPerScenario:64,filterPasses:1,beta:1.2,
      sourceNoiseIsFrozenOnlyForDiagnostic:true};
  } finally {
    control.capture=false;
    preparation.addToGraph=prepareOriginal;denoise.addToGraph=denoiseOriginal;native.addToGraph=nativeOriginal;
    native.dispatch=dispatchOriginal;
    camera.transform.position.set(...originalPosition);camera.update();
    await device.queue.onSubmittedWorkDone();renderer._graphCache.destroy();gpu.destroy();cpu.destroy();probeGpu.destroy();probeCpu.destroy();
  }
}
