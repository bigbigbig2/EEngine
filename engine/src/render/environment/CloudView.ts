import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { CloudTemporal } from "./CloudTemporal.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { CLOUD_TRANSPORT_WGSL, cloudBindingsWgsl } from "../../shaders/clouds.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../shaders/atmosphere/runtime.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { cloudEntries, cloudLayoutEntries, type CloudSelection } from "./CloudResources.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";

export interface CloudViewProducts {
  readonly luminance: GPUTexture;
  readonly transmission: GPUTexture;
  readonly table: GPUBuffer;
  readonly prefix: GPUBuffer;
  readonly parameters: GPUBuffer;
}
export const CLOUD_PREFIX_QUERY_WGSL = /* wgsl */ `
struct CloudViewParameters { size:vec4u, origin:vec4f }
@group(1) @binding(28) var<uniform> cloud_view:CloudViewParameters;
@group(1) @binding(29) var<storage,read> cloud_page_table:array<u32>;
@group(1) @binding(30) var<storage,read> cloud_prefix:array<vec4u>;
fn cloud_prefix_value(page:u32,node:u32)->CloudOptics {
  let packed=cloud_prefix[page*32u+node];
  let a=unpack2x16float(packed.x);let b=unpack2x16float(packed.y);
  let c=unpack2x16float(packed.z);
  return CloudOptics(vec3f(a,b.x),vec3f(b.y,c));
}
fn cloud_to_depth(pixel:vec2u,origin:vec3f,endpoint:vec3f,
  trans:texture_2d<f32>,scattering:texture_3d<f32>,higher:texture_3d<f32>,s:sampler)->CloudOptics {
  let scale=cloud_parameters.control.w*1000.0;
  let start=cloud_planet(origin,cloud_parameters);
  let delta=(endpoint-origin)*scale;let maximum=length(delta);
  if maximum<=1e-5 { return cloud_identity(); }
  let direction=delta/maximum;
  let intervals=cloud_intervals(start,direction,min(maximum,200000.0),cloud_parameters);
  if intervals.count==0u { return cloud_air(start,start+delta,trans,scattering,higher,s); }
  let ray=min(pixel/2u,cloud_view.size.xy-1u);
  let page=cloud_page_table[ray.y*cloud_view.size.x+ray.x];
  if page>=cloud_view.size.z {
    return cloud_segment(start,direction,maximum,trans,scattering,higher,s);
  }
  // Stored rays use the same pixel centre in the half grid as background
  // reconstruction. Reconstruct depth within its own spherical intervals.
  let stored_direction=normalize(vec3f(bitcast<f32>(cloud_prefix[page*32u].w),bitcast<f32>(cloud_prefix[page*32u+1u].w),bitcast<f32>(cloud_prefix[page*32u+2u].w)));
  let stored_maximum=bitcast<f32>(cloud_prefix[page*32u+3u].w);
  if maximum>stored_maximum+max(1.0,stored_maximum*.01) {
    return cloud_segment(start,direction,maximum,trans,scattering,higher,s);
  }
  let full_intervals=cloud_intervals(start,stored_direction,stored_maximum,cloud_parameters);
  var previous=cloud_identity();var previous_depth=0.0;
  for(var node=0u;node<32u;node++) {
    let distance=cloud_checkpoint_distance(full_intervals,node);
    let value=cloud_prefix_value(page,node);
    if maximum<=distance {
      let midpoint=.5*(previous_depth+distance);
      let h=length(start+stored_direction*midpoint)-6360000.0;
      var in_cloud=false;
      for(var layer=0u;layer<3u;layer++){in_cloud=in_cloud||(h>=cloud_parameters.layers[layer].x&&h<=cloud_parameters.layers[layer].y);}
      if !in_cloud {return cloud_compose(previous,cloud_air(start+stored_direction*previous_depth,start+stored_direction*maximum,trans,scattering,higher,s));}
      return cloud_partial(previous,value,clamp((maximum-previous_depth)/max(distance-previous_depth,1e-5),0.0,1.0));
    }
    previous=value;previous_depth=distance;
  }
  return cloud_compose(previous,cloud_air(start+stored_direction*previous_depth,start+stored_direction*maximum,trans,scattering,higher,s));
}
`;

/** View-owned optical scratch. Current rays always computed; bounded complete
 * ray pages are allocated from GPU demand and shared with transparent shading.
 * A miss evaluates the identical transport kernel, never substitutes a sky
 * endpoint or truncates a ray. Resource roles change only on submitted frames. */
export class CloudView {
  private products: CloudViewProducts | null = null;
  private readonly temporal: CloudTemporal;
  private resolved: readonly [GPUTexture, GPUTexture] | null = null;
  get luminance(): GPUTexture {
    if (!this.resolved) throw new Error("Cloud reconstruction is not encoded");
    return this.resolved[0];
  }
  get transmission(): GPUTexture {
    if (!this.resolved) throw new Error("Cloud reconstruction is not encoded");
    return this.resolved[1];
  }
  private readonly integrate: PreparedComputePipeline;
  private readonly clear: PreparedComputePipeline;
  private stopped = false;
  private lastFence: Promise<unknown> = Promise.resolve();
  get evidence() {
    const p = this.products;
    return p
      ? {
          width: p.luminance.width,
          height: p.luminance.height,
          currentBytes: p.luminance.width * p.luminance.height * 16,
          prefixBytes: p.prefix.size,
          tableBytes: p.table.size,
          historyBytes: p.luminance.width * p.luminance.height * 32,
        }
      : null;
  }
  constructor(private readonly device: GPUDevice) {
    this.temporal = new CloudTemporal(device);
    const extra: GPUBindGroupLayoutEntry[] = [
      { binding: 6, visibility: 4, buffer: { type: "uniform" } },
      { binding: 7, visibility: 4, texture: { sampleType: "float" } },
      { binding: 8, visibility: 4, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 9, visibility: 4, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 10, visibility: 4, sampler: { type: "filtering" } },
      { binding: 11, visibility: 4, texture: { sampleType: "depth" } },
      { binding: 12, visibility: 4, storageTexture: { access: "write-only", format: "rgba16float" } },
      { binding: 13, visibility: 4, storageTexture: { access: "write-only", format: "rgba16float" } },
      { binding: 14, visibility: 4, buffer: { type: "storage" } },
      { binding: 15, visibility: 4, buffer: { type: "storage" } },
      { binding: 16, visibility: 4, buffer: { type: "uniform" } },
    ];
    const source = `${ATMOSPHERE_RUNTIME_WGSL}\n${cloudBindingsWgsl(0, 0).replace("@binding(6) var cloud_irradiance", "@binding(17) var cloud_irradiance")}\n${CLOUD_TRANSPORT_WGSL}\n${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(6) var<uniform> camera:CommandEncoder;
@group(0) @binding(7) var air_t:texture_2d<f32>;
@group(0) @binding(8) var air_s:texture_3d<f32>;
@group(0) @binding(9) var air_h:texture_3d<f32>;
@group(0) @binding(10) var air_sampler:sampler;
@group(0) @binding(11) var depth:texture_depth_2d;
@group(0) @binding(12) var output_l:texture_storage_2d<rgba16float,write>;
@group(0) @binding(13) var output_t:texture_storage_2d<rgba16float,write>;
@group(0) @binding(14) var<storage,read_write> pages:array<atomic<u32>>;
@group(0) @binding(15) var<storage,read_write> prefix:array<vec4u>;
struct View { size:vec4u, origin:vec4f }
@group(0) @binding(16) var<uniform> view:View;
fn ray(pixel:vec2u)->vec3f {
  let uv=(vec2f(pixel*2u)+1.0)/vec2f(textureDimensions(depth));
  let point=camera.view_projection_matrix_inverse*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),1.0,1.0);
  return normalize(point.xyz/point.w-camera.transform[3].xyz);
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u) {
  if any(id.xy>=view.size.xy) { return; }
  let origin=cloud_planet(camera.transform[3].xyz,cloud_parameters);
  let direction=ray(id.xy);
  let ground=cloud_sphere(origin,direction,6360000.0);
  var maximum=select(200000.0,min(200000.0,ground.x),ground.x>0.0);
  let full_pixel=min(id.xy*2u,textureDimensions(depth)-1u);
  let z=textureLoad(depth,vec2i(full_pixel),0);
  var endpoint_distance=0.0;
  if z>0.0 {
    let uv=(vec2f(full_pixel)+.5)/vec2f(textureDimensions(depth));
    let endpoint=camera.view_projection_matrix_inverse*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),z,1.0);
    endpoint_distance=length(endpoint.xyz/endpoint.w-camera.transform[3].xyz)*(cloud_parameters.control.w*1000.0);
    maximum=min(maximum,endpoint_distance);
  }
  let intervals=cloud_intervals(origin,direction,maximum,cloud_parameters);
  let index=id.y*view.size.x+id.x;
  var page=0xffffffffu;
  // Only rays crossing clouds can consume a complete depth page. The demand
  // flag is written by the final transparent receiver pass before this kernel.
  let requested_world=bitcast<f32>(atomicLoad(&pages[index]));
  if intervals.count>0u && requested_world*(cloud_parameters.control.w*1000.0)>=intervals.ranges[0].x {
    page=0xfffffffeu;
    let allocation=atomicAdd(&pages[view.size.x*view.size.y],1u);
    if allocation<view.size.z { page=allocation; }
  }
  atomicStore(&pages[index],page);
  var result=cloud_identity();var previous=0.0;
  if page<view.size.z {
    // One integration stream writes every checkpoint; interval boundaries are
    // explicit, including gaps. Steps cover all32 cells without discarded tail.
    for(var node=0u;node<32u;node++) {
      let distance=cloud_checkpoint_distance(intervals,node);
      let middle=.5*(previous+distance);
      let height=length(origin+direction*middle)-6360000.0;
      var inside=false;
      for(var layer=0u;layer<3u;layer++) { inside=inside||(height>=cloud_parameters.layers[layer].x&&height<=cloud_parameters.layers[layer].y); }
      if distance>previous && any(result.transmittance>vec3f(.001)) {
        if inside {
          let steps=clamp(u32(ceil((distance-previous)/50.0)),1u,15u);
          result=cloud_compose(result,cloud_integrate_span(origin,direction,previous,distance,steps,air_t,air_s,air_h,air_sampler));
        }
        else { result=cloud_compose(result,cloud_air(origin+direction*previous,origin+direction*distance,air_t,air_s,air_h,air_sampler)); }
      }
      prefix[page*32u+node]=vec4u(pack2x16float(result.luminance.xy),pack2x16float(vec2f(result.luminance.z,result.transmittance.x)),pack2x16float(result.transmittance.yz),bitcast<u32>(direction[min(node,2u)]));
      previous=distance;
    }
    prefix[page*32u+3u].w=bitcast<u32>(maximum);
    if z==0.0 && cloud_parameters.reserved.x>0.0 {
      let tail=atmosphere_sky_transport((origin+direction*previous)*.001,direction,cloud_parameters.sun_scattering.xyz,air_t,air_s,air_h,air_sampler);
      result=cloud_compose(result,CloudOptics(tail.luminance,tail.transmittance));
    } else if z>0.0 {
      result=cloud_compose(result,cloud_air(origin+direction*previous,origin+direction*endpoint_distance,air_t,air_s,air_h,air_sampler));
    } else {
      result=cloud_compose(result,cloud_air(origin+direction*previous,origin+direction*maximum,air_t,air_s,air_h,air_sampler));
    }
  } else {
    if z>0.0 {
      result=cloud_segment(origin,direction,endpoint_distance,air_t,air_s,air_h,air_sampler);
    } else if cloud_parameters.reserved.x==0.0 {
      result=cloud_segment(origin,direction,maximum,air_t,air_s,air_h,air_sampler);
    } else if intervals.count>0u {
      let end=intervals.ranges[intervals.count-1u].y;
      result=cloud_segment(origin,direction,end,air_t,air_s,air_h,air_sampler);
      let tail=atmosphere_sky_transport((origin+direction*end)*.001,direction,cloud_parameters.sun_scattering.xyz,air_t,air_s,air_h,air_sampler);
      result=cloud_compose(result,CloudOptics(tail.luminance,tail.transmittance));
    } else {
      let sky=atmosphere_sky_transport(origin*.001,direction,cloud_parameters.sun_scattering.xyz,air_t,air_s,air_h,air_sampler);
      result=CloudOptics(sky.luminance,sky.transmittance);
    }
  }
  textureStore(output_l,vec2i(id.xy),vec4f(result.luminance,select(200.0,.0005*(intervals.ranges[0].x+intervals.ranges[0].y),intervals.count>0u)));
  textureStore(output_t,vec2i(id.xy),vec4f(result.transmittance,endpoint_distance*.001));
}`;
    const layout = device.createBindGroupLayout({
      entries: [
        ...cloudLayoutEntries(0, 4).map((e) => (e.binding === 6 ? { ...e, binding: 17 } : e)),
        ...extra,
      ],
    });
    this.integrate = new PreparedComputePipeline(device, {
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { entryPoint: "main", module: device.createShaderModule({ code: source }) },
    });
    const clearLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 4, buffer: { type: "storage" } }],
    });
    this.clear = new PreparedComputePipeline(device, {
      layout: device.createPipelineLayout({ bindGroupLayouts: [clearLayout] }),
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
@group(0) @binding(0) var<storage,read_write> pages:array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id:vec3u) {
 let index=id.x+id.y*65535u*256u;
 if index<arrayLength(&pages) { pages[index]=0u; }
}`,
        }),
      },
    });
  }
  async prepare(): Promise<void> {
    await Promise.all([this.integrate.prepare(), this.clear.prepare(), this.temporal.prepare()]);
  }
  allocate(
    width: number,
    height: number,
    hasTransparency: boolean,
    prefixBudgetBytes = 16 * 1024 * 1024,
  ): CloudViewProducts {
    const w = Math.ceil(width / 2),
      h = Math.ceil(height / 2),
      budget = hasTransparency ? Math.min(prefixBudgetBytes, w * h * 512) : 512;
    const existing = this.products;
    if (
      existing &&
      existing.luminance.width === w &&
      existing.luminance.height === h &&
      existing.prefix.size === budget
    )
      return existing;
    if (existing) this.release(this.lastFence);
    if (
      budget > this.device.limits.maxStorageBufferBindingSize ||
      (w * h + 1) * 4 > this.device.limits.maxStorageBufferBindingSize
    )
      throw new RangeError("Cloud prefix exceeds negotiated capacity");
    const texture = () =>
      this.device.createTexture({
        size: [w, h],
        format: "rgba16float",
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST,
      });
    const table = this.device.createBuffer({
      size: (w * h + 1) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const prefix = this.device.createBuffer({
      size: budget,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const parameters = this.device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.products = { luminance: texture(), transmission: texture(), table, prefix, parameters };
    this.device.queue.writeBuffer(parameters, 0, new Uint32Array([w, h, budget / 512, 0, 0, 0, 0, 0]));
    return this.products;
  }
  encode(
    command: GPUCommandContext,
    selection: CloudSelection,
    camera: GPUBuffer,
    depth: GPUTexture,
    luts: readonly GPUTextureView[],
    sampler: GPUSampler,
    demand: (table: GPUBuffer) => void,
    time = 0,
    key = "",
    reset = false,
  ): void {
    const p = this.products;
    if (!p || this.stopped) throw new Error("Cloud View requires allocated live products");
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
      },
      aborted: () => {},
      failed: () => {
        this.stopped = true;
      },
    });
    const clear = this.clear.requirePrepared();
    let pass = beginNativeComputePass(command, 249, { label: "Cloud/reset demand" });
    pass.setPipeline(clear);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: clear.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: p.table } }],
      }),
    );
    const groups = Math.ceil(p.table.size / 4 / 256);
    pass.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
    pass.end();
    demand(p.table);
    const pipeline = this.integrate.requirePrepared();
    const entries = [
      ...cloudEntries(selection, 0).map((e) => (e.binding === 6 ? { ...e, binding: 17 } : e)),
      { binding: 6, resource: { buffer: camera } },
      ...luts.map((resource, i) => ({ binding: 7 + i, resource })),
      { binding: 10, resource: sampler },
      { binding: 11, resource: depth.createView() },
      { binding: 12, resource: p.luminance.createView() },
      { binding: 13, resource: p.transmission.createView() },
      { binding: 14, resource: { buffer: p.table } },
      { binding: 15, resource: { buffer: p.prefix } },
      { binding: 16, resource: { buffer: p.parameters } },
    ];
    pass = beginNativeComputePass(command, 249, { label: "Cloud/current optical integration and prefix" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
    pass.dispatchWorkgroups(Math.ceil(p.luminance.width / 8), Math.ceil(p.luminance.height / 8));
    pass.end();
    this.resolved = this.temporal.encode(
      command,
      [p.luminance, p.transmission],
      p.table,
      camera,
      selection,
      time,
      key,
      reset,
    );
    for (let i = 0; i < 2; i++)
      command.gpu_encoder.copyTextureToTexture(
        { texture: this.resolved[i]! },
        { texture: i === 0 ? p.luminance : p.transmission },
        [p.luminance.width, p.luminance.height],
      );
  }
  release(done: Promise<unknown>): void {
    const p = this.products;
    this.products = null;
    this.resolved = null;
    this.temporal.release(done);
    if (p) {
      const release = () => this.destroyProducts(p);
      void done.then(release, release);
    }
  }
  private destroyProducts(p: CloudViewProducts): void {
    p.luminance.destroy();
    p.transmission.destroy();
    p.table.destroy();
    p.prefix.destroy();
    p.parameters.destroy();
  }
  destroy(): void {
    this.stopped = true;
    this.release(this.lastFence);
  }
}
