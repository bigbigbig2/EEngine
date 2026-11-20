import { Renderer, Scene, Mesh, PerspectiveCamera } from '../../engine/src/index.ts';
import { GltfLoader } from '../../engine/src/loaders/gltf/GltfLoader.ts';
import { primitiveToGeometry } from '../../engine/src/loaders/gltf/gltfGeometry.ts';
import { AssetRelease } from '../../engine/src/assets/AssetRelease.ts';
import { instantiateMaterialProduct } from '../../engine/src/assets/MaterialProduct.ts';
import { readImageTextureDirectory } from '../../engine/src/assets/ImageTextureProduct.ts';
import { ImageTextureSource } from '../../engine/src/assets/ImageTextureSource.ts';
import { AppearanceMaterialDefinition } from '../../engine/src/material/AppearanceMaterialDefinition.ts';
import { evaluationImageKernels } from '../../engine/tests/oracle/texture-fixture.mjs';

const results = [], errors = [];
Object.assign(window, { __foliageDiagnostic: { results, errors, done: false, failure: null } });
async function run() {
  const release = await AssetRelease.open(new URL('/__pine/release.json',location.href).href);
  const product = await release.json<any>(release.root.scene, 8*1024**2);
  const materialProduct = await release.json<any>(product.material,8*1024**2);
  const selection = await (await fetch('/__probe/selection.json')).json();
  const document = await new GltfLoader().loadFromUrl(new URL('/__probe/geometry.gltf',location.href).href);
  const sources = new Map();
  const indices = selection.metadata.map(m=>m.material);
  const imageIds = new Set(indices.flatMap(i=>materialProduct.bindings[materialProduct.instances[i].bindings]
    .flatMap(b=>b.image ? [b.image] : [])));
  for (const id of imageIds) {
    const directory = readImageTextureDirectory(await release.read(id,8*1024**2));
    sources.set(id,ImageTextureSource.fromDirectory(id,release.url,directory,
      await release.locations(directory.items.map(i=>i.sha256))));
  }
  const renderer = new Renderer({ imageTextureKernels: await evaluationImageKernels(), enableVsm:false,
    enablePhysicalEnvironment:true, autoExposure:false, fixedExposure:4,
    ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},globalIllumination:{enabled:false} });
  const canvas = documentQuery();
  await renderer.initialize({context:canvas.getContext('webgpu')!});
  renderer.shadowVisibilityEnabled=false;
  renderer.device.addEventListener('uncapturederror',e=>errors.push(e.error.message));
  renderer.resize(512,512); renderer.fsr3_enabled=false; renderer.bloom_enabled=false; renderer.temporal_jitter_enabled=false;
  const target = renderer.device.createTexture({size:[512,512],format:'rgba8unorm',
    usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  try {
    for (let i=0;i<selection.metadata.length;i++) {
      const meta=selection.metadata[i];
      const geometry=primitiveToGeometry(document,document.meshes[i].primitives[0],meta.name);
      const center=meta.min.map((v,j)=>(v+meta.max[j])*.5);
      const radius=Math.hypot(...meta.max.map((v,j)=>(v-meta.min[j])*.5));
      const modes = new URLSearchParams(location.search).has('candidates')
        ? ['coverage-025','coverage-01','shaded-025','albedo-025']
        : ['shaded','coverage','albedo','opaque','flat-normal'];
      for (const mode of modes) {
        const [material]=instantiateMaterialProduct(materialProduct,sources,[meta.material]);
        const original=material.appearance_definition!.graph!;
        const nodes=[...original.nodes];
        const constant=(value:number[])=>nodes.push({kind:'constant',width:value.length,value} as any)-1;
        let outputs={...original.outputs};
        if (mode.startsWith('coverage')||mode==='opaque'||mode.startsWith('albedo')) {
          material.is_unlit=true;
          outputs={baseColor: mode.startsWith('albedo')?outputs.baseColor:constant([1,1,1]),
            alpha:mode==='opaque'?constant([1]):outputs.alpha};
        }
        // Diagnostic thresholds only. Never update the frozen source or release.
        if (mode.endsWith('-025')) material.alpha_cutoff=.25;
        if (mode.endsWith('-01')) material.alpha_cutoff=.1;
        if(mode==='flat-normal') outputs.normalTS=constant([0,0,1]);
        material.appearance_definition=new AppearanceMaterialDefinition({nodes,outputs});
        const scene=new Scene(); scene.add(new Mesh(geometry,material));
        scene.physical_environment.setSource('none'); scene.physical_environment.setSolarEnabled(true);
        scene.physical_environment.setSun([.1/Math.sqrt(1.17),1/Math.sqrt(1.17),.4/Math.sqrt(1.17)],[3,3,3]);
        const camera=new PerspectiveCamera({fovDegrees:30,near:.001,far:100,aspect:1});
        const view=renderer.createView({scene,camera,target,fixedExposure:4,temporal:false});
        try {
          await renderer.prepare(scene);
          for(const scale of [1,5]) {
            const distance=radius*4*scale;
            camera.position.set(center[0],center[1]+distance/Math.sqrt(1.16),center[2]+distance*.4/Math.sqrt(1.16));
            camera.lookAt({x:center[0],y:center[1],z:center[2]}); camera.update();
            const started=performance.now();
            let stable=0;
            while(stable<4) {
              if(performance.now()-started>90000) throw Error(`${meta.name}/${mode} refinement timeout`);
              renderer.render(view);
              await new Promise(r=>setTimeout(r,15));
              const evidence=renderer.sceneRefinementEvidence(scene);
              stable=evidence?.phase==='view-settled'?stable+1:0;
            }
            await renderer.device.queue.onSubmittedWorkDone();
            const buffer=renderer.device.createBuffer({size:512*512*4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
            const encoder=renderer.device.createCommandEncoder();
            encoder.copyTextureToBuffer({texture:target},{buffer,bytesPerRow:2048},[512,512]);
            renderer.device.queue.submit([encoder.finish()]); await buffer.mapAsync(GPUMapMode.READ);
            const pixels=new Uint8ClampedArray(buffer.getMappedRange().slice(0));buffer.unmap();buffer.destroy();
            let nonzero=0,sum=0;for(let p=0;p<pixels.length;p+=4){const v=pixels[p]+pixels[p+1]+pixels[p+2];sum+=v;nonzero+=Number(v>0);}
            const image=new OffscreenCanvas(512,512);image.getContext('2d')!.putImageData(new ImageData(pixels,512,512),0,0);
            const bytes=new Uint8Array(await(await image.convertToBlob()).arrayBuffer());
            let binary='';for(let p=0;p<bytes.length;p+=8192)binary+=String.fromCharCode(...bytes.subarray(p,p+8192));
            results.push({name:meta.name,mode,scale,nonzero,sum,png:btoa(binary),refinement:renderer.sceneRefinementEvidence(scene),streaming:renderer.geometryStreamingEvidence(scene)});
            console.log('PROBE',meta.name,mode,scale,nonzero,sum);
          }
        } finally {view.dispose();await renderer.releaseScene(scene);}
      }
    }
  } finally {await renderer.device.queue.onSubmittedWorkDone();renderer.destroy();target.destroy();for(const s of sources.values())s.close();release.close();}
  (window as any).__foliageDiagnostic.done=true;
}
function documentQuery(){return window.document.querySelector('canvas')!;}
void run().catch(e=>{console.error(e);(window as any).__foliageDiagnostic.failure=e.stack??String(e);});
