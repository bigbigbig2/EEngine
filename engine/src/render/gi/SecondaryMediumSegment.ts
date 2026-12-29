import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { FogFrame } from "../environment/FogView.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type {GiLightGridResources} from "./GiLightGrid.js";
import {GI_DELTA_SOURCE_ENABLED,GI_DELTA_SOURCE_GRID} from "../../shaders/gi/gi_forward_delta_source.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { secondaryMediumSegmentWgsl,secondaryMediumDeltaSourceWgsl } from "../../shaders/gi/gi_secondary_medium_segment.js";

export interface SecondaryMediumSegmentInput {
 readonly rays:GPUBuffer;readonly hits:GPUBuffer;readonly paths:GPUBuffer;readonly map:GPUBuffer|null;
 readonly args:GPUBuffer;readonly count:number;readonly dielectric:boolean;
 readonly primaryOrigins:GPUBuffer|null;readonly primary:boolean;readonly applyPrimaryMedium:boolean;readonly primaryCameraPresentation?:boolean;readonly compactHits?:boolean;
 readonly deltaProfile?:number;readonly deltaGrid?:GiLightGridResources|null;
 readonly fog:FogFrame;readonly physical:PhysicalEnvironmentView;readonly leaseSerial:number;readonly frameIndex:number;
}
type Task={ready:GPUComputePipeline|null;promise:Promise<GPUComputePipeline>};
const profiles=new WeakMap<GPUDevice,Map<string,Task>>();
function prepare(device:GPUDevice,rgb:boolean,directional:boolean,dielectric:boolean,primary:boolean,cameraPresentation=false,compactHits=false,analyticOnly=false,deltaProfile=0):Task{
 let map=profiles.get(device);if(!map){map=new Map();profiles.set(device,map);}
 // Once actual density is analytically represented, no view-grid RGB or
 // directional incident layout enters this ordinary world transport profile.
 if(analyticOnly){rgb=false;directional=false;}
 const hasDelta=!primary&&(deltaProfile&GI_DELTA_SOURCE_ENABLED)!==0;
 const key=[rgb,directional,dielectric,primary,cameraPresentation,compactHits,analyticOnly,hasDelta].map(Number).join("");let task=map.get(key);
 if(!task){const label="Secondary actual ordered medium interval "+key;
   const pending:Task={ready:null,promise:PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code:secondaryMediumSegmentWgsl(rgb,directional,dielectric,primary,cameraPresentation,compactHits,analyticOnly,hasDelta?GI_DELTA_SOURCE_ENABLED:0)}),entryPoint:"main"}}),label)};
   pending.promise.then(v=>{pending.ready=v;},()=>{if(map!.get(key)===pending)map!.delete(key);});map.set(key,pending);task=pending;
 }return task;
}
const deltaProfiles=new WeakMap<GPUDevice,Map<string,Task>>();
function prepareDelta(device:GPUDevice,dielectric:boolean,compact:boolean,profile:number):Task{
 let map=deltaProfiles.get(device);if(!map){map=new Map();deltaProfiles.set(device,map);}
 const key=[dielectric,compact,profile].map(Number).join("/"),prior=map.get(key);if(prior)return prior;
 const C=GPUShaderStage.COMPUTE;
 const buffer=(binding:number,type:GPUBufferBindingType):GPUBindGroupLayoutEntry=>({binding,visibility:C,buffer:{type}});
 const tex=(binding:number):GPUBindGroupLayoutEntry=>({binding,visibility:C,texture:{}});
 const g0=device.createBindGroupLayout({entries:[buffer(0,"uniform"),buffer(1,"read-only-storage"),buffer(2,"read-only-storage"),buffer(3,"storage"),buffer(4,"read-only-storage"),buffer(5,"uniform")]});
 const g1=device.createBindGroupLayout({entries:[buffer(0,"uniform"),buffer(1,"uniform"),tex(3),{binding:5,visibility:C,sampler:{type:"filtering"}}]});
 const g2=(profile&GI_DELTA_SOURCE_GRID)!==0?device.createBindGroupLayout({entries:[buffer(0,"uniform"),buffer(1,"read-only-storage"),buffer(2,"read-only-storage")]}):null;
 const layout=device.createPipelineLayout({bindGroupLayouts:g2?[g0,g1,g2]:[g0,g1]});
 const label="Secondary isolated actual delta emitter edge "+key;
 const task:Task={ready:null,promise:PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout,compute:{module:device.createShaderModule({label,code:secondaryMediumDeltaSourceWgsl(dielectric,compact,profile)}),entryPoint:"main"}}),label)};
 task.promise.then(p=>{task.ready=p;},()=>{if(map!.get(key)===task)map!.delete(key);});map.set(key,task);return task;
}
export const SECONDARY_MEDIUM_OWNER_BYTES=80;
/** Authoring-certified analytic density; all actual Air, chromatic, escape,
 * and sampled scattering events are retained by its one complete solver. */
export function secondaryUsesAnalyticDensity(fog:FogFrame,cameraPresentation:boolean):boolean{
 return !cameraPresentation&&!fog.froxelEnabled&&fog.volumeCount===0&&Math.fround(fog.snapshot.height.noiseStrength)===0;
}
/** Per View actual fog segment producer, writing only the medium tail in the
 * current shared path arena. No allocation/dispatch in non-fog frames. */
export class SecondaryMediumSegment extends GiGpuOwner{
 private readonly params:GPUBuffer;
 constructor(graphics:GraphicsContext){super(graphics.device,"Secondary ordered gas intervals",SECONDARY_MEDIUM_OWNER_BYTES,graphics.resource_accounting);this.params=this.allocate("current world projection and lease",80,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);}
 /** Actual source visibility generator uses the same current density field;
  * only transmittance is evaluated on its selected light segment. */
 directGroup(command:GPUCommandContext,pipeline:GPUComputePipeline,fog:FogFrame,physical:PhysicalEnvironmentView,group=2):GPUBindGroup|null{
  if(!this.valid||command.closed||!fog.enabled)return null;
  this.observe(command);
  return this.device.createBindGroup({layout:pipeline.getBindGroupLayout(group),entries:[
   {binding:0,resource:{buffer:fog.parametersBuffer}},{binding:1,resource:{buffer:fog.volumesBuffer}},
   {binding:2,resource:{buffer:physical.wind.uniform}},{binding:3,resource:physical.wind.gustView},{binding:4,resource:physical.wind.sampler}
  ]});
 }

  canEncode(command: GPUCommandContext, input: SecondaryMediumSegmentInput): boolean {
    const fog = input.fog;
    const physical = input.physical;
    if (
      !this.valid ||
      command.closed ||
      !fog.enabled ||
      input.count < 1 ||
      (input.primary ? input.primaryOrigins === null : input.map === null)
    ) {
      return false;
    }
    const rgb = fog.rgbExtinction;
    const directional = fog.directionalIncident;
    if (((input.deltaProfile??0)&GI_DELTA_SOURCE_GRID)!==0&&!input.deltaGrid)return false;
    const cameraPresentation = input.primary && input.primaryCameraPresentation === true;
    const analytic=secondaryUsesAnalyticDensity(fog,cameraPresentation);
    if (!analytic&&((rgb && !fog.scatterExtinctionView) || (directional && !fog.incidentBuffer))) {
      return false;
    }
    if (cameraPresentation && (!physical.atmosphereView || (rgb && !fog.integratedTransmittanceView))) {
      return false;
    }
    const deltaProfile=input.primary?0:input.deltaProfile??0;
    const segment=prepare(this.device,rgb,directional,input.dielectric,input.primary,cameraPresentation,input.compactHits===true,analytic,deltaProfile);
    const delta=deltaProfile&GI_DELTA_SOURCE_ENABLED?prepareDelta(this.device,input.dielectric,input.compactHits===true,deltaProfile):null;
    return segment.ready!==null&&(delta===null||delta.ready!==null);
  }

  prepareParams(
    command: GPUCommandContext,
    fog: FogFrame,
    applyPrimaryMedium: boolean,
    leaseSerial: number,
    frameIndex: number
  ): void {
    const directional = fog.directionalIncident;
    const h = fog.snapshot.height;
    const local = fog.snapshot.volumes.slice(0, fog.volumeCount);
    const primaryScattering = h.enabled && Array.from(h.scattering).some((v) => Math.fround(v) > 0);
    const localScattering = local.filter((v) =>
      Array.from(v.particle_spec.scattering).some((c) => Math.fround(c) > 0)
    );
    const phaseQualified =
      directional ||
      localScattering.length === 0 ||
      ((!primaryScattering || Math.fround(h.g) === 0) &&
        localScattering.every((v) => Math.fround(v.particle_spec.g) === 0));
    const bytes = new ArrayBuffer(80);
    new Float32Array(bytes).set(fog.viewProjection, 0);
    new Uint32Array(bytes).set(
      [Number(applyPrimaryMedium), Number(phaseQualified), leaseSerial >>> 0, frameIndex >>> 0],
      16
    );
    this.observe(command);
    command.writeBuffer(this.params, 0, bytes, 0, 80);
  }

  encode(
    command: GPUCommandContext,
    input: SecondaryMediumSegmentInput,
    sharedPass?: GPUComputePassEncoder,
    paramsPrepared = false
  ): boolean {
    const fog = input.fog;
    const physical = input.physical;
    if (!this.canEncode(command, input)) {
      return false;
    }
    const rgb = fog.rgbExtinction;
    const directional = fog.directionalIncident;
    const cameraPresentation = input.primary && input.primaryCameraPresentation === true;
    const analytic=secondaryUsesAnalyticDensity(fog,cameraPresentation);
    const deltaProfile=input.primary?0:input.deltaProfile??0;
    const p=prepare(this.device,rgb,directional,input.dielectric,input.primary,cameraPresentation,input.compactHits===true,analytic,deltaProfile).ready;
    const delta=deltaProfile&GI_DELTA_SOURCE_ENABLED?prepareDelta(this.device,input.dielectric,input.compactHits===true,deltaProfile).ready:null;
    if (!p||((deltaProfile&GI_DELTA_SOURCE_ENABLED)!==0&&!delta)||((deltaProfile&GI_DELTA_SOURCE_GRID)!==0&&!input.deltaGrid)) return false;
    if (!paramsPrepared) {
      this.prepareParams(command, fog, input.applyPrimaryMedium, input.leaseSerial, input.frameIndex);
    } else {
      this.observe(command);
    }
    const commonEntries:GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: input.args, size: 16 } },
        { binding: 1, resource: { buffer: input.rays } },
        { binding: 2, resource: { buffer: input.hits } },
        { binding: 3, resource: { buffer: input.paths } },
        { binding: 4, resource: { buffer: (input.primary ? input.primaryOrigins : input.map)! } },
        { binding: 5, resource: { buffer: this.params } }
    ];
    const group0 = this.device.createBindGroup({layout:p.getBindGroupLayout(0),entries:commonEntries});
    const group1 = this.device.createBindGroup({
      layout: p.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: fog.parametersBuffer } },
        { binding: 1, resource: { buffer: physical.parameters } },
        ...(!analytic?[{ binding: 2, resource: fog.scatterView }]:[]),
        { binding: 3, resource: physical.luts.views.transmittance },
        { binding: 4, resource: physical.luts.views.irradiance },
        { binding: 5, resource: physical.luts.sampler },
        ...(!analytic&&rgb ? [{ binding: 6, resource: fog.scatterExtinctionView! }] : []),
        ...(!analytic&&directional
          ? [
              { binding: 7, resource: { buffer: fog.incidentBuffer! } },
              { binding: 8, resource: physical.atmosphereView?.skyView ?? physical.luts.views.worldSkyView }
            ]
          : []),
        ...(!analytic?[{ binding: 9, resource: { buffer: fog.volumesBuffer } },
        { binding: 10, resource: { buffer: physical.wind.uniform } },
        { binding: 11, resource: physical.wind.gustView },
        { binding: 12, resource: physical.wind.sampler }]:[]),
        { binding: 13, resource: physical.luts.views.multiScattering },
        ...(cameraPresentation
          ? [
              { binding: 14, resource: fog.integratedView },
              ...(rgb ? [{ binding: 15, resource: fog.integratedTransmittanceView! }] : []),
              { binding: 16, resource: physical.atmosphereView!.skyView },
              { binding: 17, resource: physical.atmosphereView!.aerialPerspective }
            ]
          : [])
      ]
    });
    const pass =
      sharedPass ?? command.beginComputePass({ label: "Shared actual ordered medium interval" }, 326);
    if(delta){
      // Actual delta event is a separate compiled source path: ordinary
      // rays do not load a single light or carry its loop's live registers.
      pass.setPipeline(delta);
      pass.setBindGroup(0,this.device.createBindGroup({layout:delta.getBindGroupLayout(0),entries:commonEntries}));
      pass.setBindGroup(1,this.device.createBindGroup({layout:delta.getBindGroupLayout(1),entries:[
        {binding:0,resource:{buffer:fog.parametersBuffer}},{binding:1,resource:{buffer:physical.parameters}},
        {binding:3,resource:physical.luts.views.transmittance},{binding:5,resource:physical.luts.sampler}
      ]}));
      const grid=input.deltaGrid;
      if(grid&&(deltaProfile&GI_DELTA_SOURCE_GRID)!==0)pass.setBindGroup(2,this.device.createBindGroup({layout:delta.getBindGroupLayout(2),entries:[
        {binding:0,resource:{buffer:grid.uniform}},{binding:1,resource:{buffer:grid.records}},{binding:2,resource:{buffer:grid.gridData}}
      ]}));
      pass.dispatchWorkgroupsIndirect(input.args,0);
    }
    pass.setPipeline(p);
    pass.setBindGroup(0, group0);
    pass.setBindGroup(1, group1);
    pass.dispatchWorkgroupsIndirect(input.args,0);
    if (!sharedPass) {
      pass.end();
    }
    return true;
  }
}
