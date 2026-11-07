import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GPU_MESHLET_RASTER_WORK_WGSL } from "../../gpu/GpuMeshletRasterWorkAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { transparentReceiverBoundsWgsl } from "../../shaders/transparent_receiver_bounds.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";

/** GPU final Work receiver bounds -> half-grid demand. Conservative screen
 * rectangle, including near-plane intersections; no visibility readback. */
export class CloudDemand {
  private readonly pipeline: PreparedComputePipeline;
  private readonly preparePipeline: PreparedComputePipeline;
  private readonly dispatch: GPUBuffer;
  constructor(private readonly device: GPUDevice) {
    this.dispatch = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
    });
    this.preparePipeline = new PreparedComputePipeline(device, {
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){let groups=(min(work[1],work[3])+63u)/64u;args[0]=min(groups,65535u);args[1]=(groups+65534u)/65535u;args[2]=1u;}
`,
        }),
      },
    });
    const shader = `${GPU_INSTANCE_RECORD_WGSL}\n${GPU_FRAME_INSTANCE_WGSL}\n${GPU_MESHLET_RASTER_WORK_WGSL}\n${PACKED_CAMERA_TYPE.wgsl_declaration}
${transparentReceiverBoundsWgsl(5)}
@group(0) @binding(0) var<storage,read> work:EEngineMeshletWorkQueueRead;
@group(0) @binding(1) var<storage,read> instances:array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<uniform> camera:CommandEncoder;
@group(0) @binding(3) var<storage,read_write> pages:array<atomic<u32>>;
@group(0) @binding(4) var<uniform> dimensions:vec4u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
 let slot=id.x+id.y*65535u*64u;
 if slot>=min(work.header.written_count,work.header.capacity) {return;}
 let record=work.elements[slot];
 if (record.packed_raster_flags&(64u|134217728u))!=64u||record.instance_slot>=arrayLength(&instances){return;}
 let instance=instances[record.instance_slot];if instance.generation!=work.header.generation{return;}
 let bounds=transparent_receiver_bounds(record,instance.source);
 let transform=eengine_instance_current_object_to_world(instance.source);
 var low=vec2f(1.0);var high=vec2f(-1.0);var near=false;var far_distance=0.0;
 for(var corner=0u;corner<8u;corner++){
  let local=select(bounds.low,bounds.high,vec3u(corner&1u,corner&2u,corner&4u)!=vec3u(0u));
  let world=transform*vec4f(local,1.0);
  far_distance=max(far_distance,length(world.xyz-camera.transform[3].xyz));
  let clip=camera.view_projection_matrix*world;
  if clip.w<=0.0 {near=true;}else{let p=clip.xy/clip.w;low=min(low,p);high=max(high,p);}
 }
 if near {low=vec2f(-1.0);high=vec2f(1.0);}
 let size=vec2f(dimensions.xy);
 let begin=vec2u(clamp(floor((vec2f(low.x,-high.y)*.5+.5)*size)-1.0,vec2f(0.0),size));
 let end=vec2u(clamp(ceil((vec2f(high.x,-low.y)*.5+.5)*size)+1.0,vec2f(0.0),size));
 for(var y=begin.y;y<end.y;y++){for(var x=begin.x;x<end.x;x++){atomicMax(&pages[y*dimensions.x+x],bitcast<u32>(far_distance));}}
}`;
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: 4,
      buffer: { type: "read-only-storage" },
    });
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: 4,
      buffer: { type: "uniform" },
    });
    const layout = device.createBindGroupLayout({
      entries: [
        read(0),
        read(1),
        uniform(2),
        { binding: 3, visibility: 4, buffer: { type: "storage" } },
        uniform(4),
        ...Array.from({ length: 6 }, (_, i) => read(5 + i)),
        uniform(11),
      ],
    });
    this.pipeline = new PreparedComputePipeline(device, {
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { entryPoint: "main", module: device.createShaderModule({ code: shader }) },
    });
  }
  prepare(): Promise<void> {
    return Promise.all([this.pipeline.prepare(), this.preparePipeline.prepare()]).then(() => undefined);
  }
  destroy(): void {
    this.dispatch.destroy();
  }
  encode(
    command: GPUCommandContext,
    geometry: NativeSurfaceGeometry,
    capacity: number,
    camera: GPUBuffer,
    table: GPUBuffer,
    parameters: GPUBuffer,
  ): void {
    const source = command.allocateTransientBufferAndLoad(
      new Uint32Array([geometry.source[1], 0, 0, 0]).buffer,
      GPUBufferUsage.UNIFORM,
    );
    const buffers = [
      geometry.meshletWork,
      geometry.instances,
      camera,
      table,
      parameters,
      geometry.arena,
      geometry.productHeap ?? geometry.arena,
      ...(geometry.productBanks ?? [geometry.arena, geometry.arena, geometry.arena, geometry.arena]),
      source,
    ];
    const prepare = this.preparePipeline.requirePrepared();
    let prepass = beginNativeComputePass(command, 251, { label: "Cloud/demand indirect" });
    prepass.setPipeline(prepare);
    prepass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: prepare.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: geometry.meshletWork } },
          { binding: 1, resource: { buffer: this.dispatch } },
        ],
      }),
    );
    prepass.dispatchWorkgroups(1);
    prepass.end();
    const pipeline = this.pipeline.requirePrepared();
    const pass = beginNativeComputePass(command, 251, { label: "Cloud/transparent receiver demand" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      }),
    );
    pass.dispatchWorkgroupsIndirect(this.dispatch, 0);
    pass.end();
  }
}
