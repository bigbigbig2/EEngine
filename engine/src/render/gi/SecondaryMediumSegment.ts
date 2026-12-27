import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { FogFrame } from "../environment/FogView.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { secondaryMediumSegmentWgsl } from "../../shaders/gi/gi_secondary_medium_segment.js";

export interface SecondaryMediumSegmentInput {
 readonly rays:GPUBuffer;readonly hits:GPUBuffer;readonly paths:GPUBuffer;readonly map:GPUBuffer|null;
 readonly args:GPUBuffer;readonly count:number;readonly dielectric:boolean;
 readonly primaryOrigins:GPUBuffer|null;readonly primary:boolean;readonly applyPrimaryMedium:boolean;readonly primaryCameraPresentation?:boolean;
 readonly fog:FogFrame;readonly physical:PhysicalEnvironmentView;readonly leaseSerial:number;readonly frameIndex:number;
}
type Task={ready:GPUComputePipeline|null;promise:Promise<GPUComputePipeline>};
const profiles=new WeakMap<GPUDevice,Map<string,Task>>();
function prepare(device:GPUDevice,rgb:boolean,directional:boolean,dielectric:boolean,primary:boolean,cameraPresentation=false):Task{
 let map=profiles.get(device);if(!map){map=new Map();profiles.set(device,map);}
 const key=[rgb,directional,dielectric,primary,cameraPresentation].map(Number).join("");let task=map.get(key);
 if(!task){const label="Secondary actual ordered medium interval "+key;
   const pending:Task={ready:null,promise:PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code:secondaryMediumSegmentWgsl(rgb,directional,dielectric,primary,cameraPresentation)}),entryPoint:"main"}}),label)};
   pending.promise.then(v=>{pending.ready=v;},()=>{if(map!.get(key)===pending)map!.delete(key);});map.set(key,pending);task=pending;
 }return task;
}
/** Per View actual fog segment producer, writing only the medium tail in the
 * current shared path arena. No allocation/dispatch in non-fog frames. */
export class SecondaryMediumSegment extends GiGpuOwner{
 private readonly params:GPUBuffer;
 constructor(graphics:GraphicsContext){super(graphics.device,"Secondary ordered gas intervals",80,graphics.resource_accounting);this.params=this.allocate("current world projection and lease",80,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);}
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
    if ((rgb && !fog.scatterExtinctionView) || (directional && !fog.incidentBuffer)) {
      return false;
    }
    const cameraPresentation = input.primary && input.primaryCameraPresentation === true;
    if (cameraPresentation && (!physical.atmosphereView || (rgb && !fog.integratedTransmittanceView))) {
      return false;
    }
    return prepare(this.device, rgb, directional, input.dielectric, input.primary, cameraPresentation).ready !== null;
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
    const p = prepare(this.device, rgb, directional, input.dielectric, input.primary, cameraPresentation).ready;
    if (!p) {
      return false;
    }
    if (!paramsPrepared) {
      this.prepareParams(command, fog, input.applyPrimaryMedium, input.leaseSerial, input.frameIndex);
    } else {
      this.observe(command);
    }
    const group0 = this.device.createBindGroup({
      layout: p.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input.args, size: 16 } },
        { binding: 1, resource: { buffer: input.rays } },
        { binding: 2, resource: { buffer: input.hits } },
        { binding: 3, resource: { buffer: input.paths } },
        { binding: 4, resource: { buffer: (input.primary ? input.primaryOrigins : input.map)! } },
        { binding: 5, resource: { buffer: this.params } }
      ]
    });
    const group1 = this.device.createBindGroup({
      layout: p.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: fog.parametersBuffer } },
        { binding: 1, resource: { buffer: physical.parameters } },
        { binding: 2, resource: fog.scatterView },
        { binding: 3, resource: physical.luts.views.transmittance },
        { binding: 4, resource: physical.luts.views.irradiance },
        { binding: 5, resource: physical.luts.sampler },
        ...(rgb ? [{ binding: 6, resource: fog.scatterExtinctionView! }] : []),
        ...(directional
          ? [
              { binding: 7, resource: { buffer: fog.incidentBuffer! } },
              { binding: 8, resource: physical.atmosphereView?.skyView ?? physical.luts.views.worldSkyView }
            ]
          : []),
        { binding: 9, resource: { buffer: fog.volumesBuffer } },
        { binding: 10, resource: { buffer: physical.wind.uniform } },
        { binding: 11, resource: physical.wind.gustView },
        { binding: 12, resource: physical.wind.sampler },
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
    pass.setPipeline(p);
    pass.setBindGroup(0, group0);
    pass.setBindGroup(1, group1);
    pass.dispatchWorkgroupsIndirect(input.args, 0);
    if (!sharedPass) {
      pass.end();
    }
    return true;
  }
}
