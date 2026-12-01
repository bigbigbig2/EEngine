import type { Scene } from "../../scene/Scene.js";
import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { CloudSelection } from "./CloudResources.js";
import type { PhysicalEnvironmentView } from "./PhysicalEnvironmentRuntime.js";
import type { LocalLightWorkFrame } from "../lighting/LocalLightWorkGenerator.js";
import { mat4Invert } from "../../core/math/Mat4.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import {
  FOG_TYPES_WGSL,
  FOG_CELL_VECTORS,
  FOG_GRID_PIXEL_SIZE,
  FOG_DEPTH_SLICES,
  FOG_LIGHTING_DISTANCE,
  fogBindingsWgsl
} from "../../shaders/fog.js";
import { cloudBindingsWgsl, fogAtmosphereWgsl, CLOUD_TRANSPORT_WGSL } from "../../shaders/clouds.js";
import { cloudEntries } from "./CloudResources.js";
import {
  LIGHT_DATABASE_READ_CHUNK,
  POINT_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../../gpu/LightDatabase.js";
import { LOCAL_LIGHT_TYPES_WGSL, LOCAL_LIGHT_HEADER_WORDS } from "../../gpu/GpuLocalLightWorkAbi.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { vsmSamplingWgsl } from "../../shaders/vsm/vsm_sampling.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../shaders/atmosphere/runtime.js";
import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";

export interface FogFrame {
  readonly buffer: GPUBuffer;
  readonly grid: readonly [number, number, number];
  readonly cells: number;
  readonly complex: boolean;
  readonly revision: number;
  readonly bytes: number;
  readonly shadowOffset: number;
  readonly shadowDescriptors: number;
  readonly snapshot: ReturnType<Scene["volumetrics"]["snapshot"]>;
}
const HEADER_VECTORS = 21;
const VOLUME_VECTORS = 7;
const LIGHT_VECTORS = 4;

const MAX_FRAME_ROLES = 3;
/** View-owned current incident and camera-column transport; no optical history. */
export class FogView {
  private readonly allocations: {
    buffer: GPUBuffer;
    busy: boolean;
    retired: boolean;
    handle?: ResourceHandle;
  }[] = [];
  private stopped = false;
  private emptyConstants!: GPUBuffer;
  private emptyDescriptors!: GPUBuffer;
  private emptyDepth!: GPUTexture;

  private inject!: PreparedComputePipeline;
  private density!: PreparedComputePipeline;
  private lights!: PreparedComputePipeline;
  private prefix!: PreparedComputePipeline;
  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}
  private destroyAllocation(allocation: { buffer: GPUBuffer; handle?: ResourceHandle }): void {
    allocation.buffer.destroy();
    if (allocation.handle) {
      this.accounting?.destroyed(allocation.handle);
    }
  }
  private initialize(): void {
    if (this.inject) {
      return;
    }
    const device = this.device;
    this.emptyConstants = device.createBuffer({ size: 1024, usage: GPUBufferUsage.UNIFORM });
    this.emptyDescriptors = device.createBuffer({
      size: (LOCAL_LIGHT_HEADER_WORDS + 1) * 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.emptyDepth = device.createTexture({
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });

    const common = `${FOG_TYPES_WGSL}
@group(0) @binding(0) var<storage,read_write> output:array<vec4f>;`;
    this.lights = new PreparedComputePipeline(device, {
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
${common}
fn saturate(v:f32)->f32{return clamp(v,0.0,1.0);}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LOCAL_LIGHT_TYPES_WGSL}
@group(0) @binding(1) var<storage,read> database:array<u32>;
@group(0) @binding(2) var<storage,read> work:LocalLightData;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let count=bitcast<u32>(output[0].z);if id.x>=count{return;}
 let tuple=work.ids[work.all_offset+id.x];let slot=tuple&0xffffffu;
 var position:vec3f;var color:vec3f;var radius:f32;var cutoff:f32;var direction=vec3f(0.0);var cone=vec4f(0.0);
 if tuple>>24u==0u {let l=read_point(&database,slot);position=l.position;color=l.color;radius=l.radius;cutoff=l.distance;}
 else {let l=read_spot(&database,slot);position=l.position;color=l.color;radius=l.radius;cutoff=l.distance;direction=l.direction;cone=vec4f(l.coneCos,l.penumbraCos,1.0,0.0);}
 let scale=output[7].z;let at=bitcast<vec4u>(output[20]).y+id.x*4u;
 output[at]=vec4f(position*scale+vec3f(0.0,6360000.0,0.0),radius*scale);
 output[at+1u]=vec4f(color*scale*scale,cutoff*scale);
 output[at+2u]=vec4f(direction,0.0);output[at+3u]=cone;
}`
            .replace("read_point", POINT_LIGHT_DESCRIPTOR.marshalling_method_read)
            .replace("read_spot", SPOT_LIGHT_DESCRIPTOR.marshalling_method_read)
        })
      }
    });
    const sample = `${ATMOSPHERE_RUNTIME_WGSL}
${cloudBindingsWgsl(1, 0, true)}
@group(1) @binding(6) var cloud_irradiance:texture_2d<f32>;
${fogAtmosphereWgsl("fog_trans", "fog_sampler")}
fn fog_geometry_visibility(p:vec3f)->f32{return 1.0;}
${LOCAL_LIGHT_TYPES_WGSL}
@group(0) @binding(2) var<storage,read> local_data:LocalLightData;
@group(0) @binding(3) var<storage,read> local_lookup:array<LocalLightLookup>;
@group(0) @binding(4) var<uniform> local_parameters:LocalLightParameters;
var<private> fog_local_range:LocalLightLookup;
var<private> fog_local_sparse:bool;
fn fog_light_count()->u32 {
 if fog_local_sparse {return local_data.global_count+fog_local_range.count;}
 return fog_header().control.z;
}
fn fog_light_index(index:u32)->u32 {
 if !fog_local_sparse {return index;}
 var tuple=0u;
 if index<local_data.global_count {tuple=local_data.ids[local_data.global_offset+index];}
 else {tuple=local_data.ids[local_data.indices_offset+fog_local_range.offset+index-local_data.global_count];}
 let slot=tuple&0xffffffu;
 return select(slot,bitcast<u32>(output[5].w)+slot,tuple>>24u==1u);
}
${fogBindingsWgsl(0, false).replace("@group(0) @binding(34) var<storage,read> fog_words: array<vec4f>;", "").replaceAll("fog_words", "output")}`;
    this.inject = new PreparedComputePipeline(device, {
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
${common.replace(FOG_TYPES_WGSL, "")}
${sample}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${vsmSamplingWgsl(false, "point")}
@group(1) @binding(8) var<uniform> vsm_constants:VsmSamplingConstants;
@group(1) @binding(9) var<storage,read> vsm_sampling_descriptors:array<VsmSamplingDescriptor>;
@group(1) @binding(10) var vsm_atlas_depth:texture_depth_2d;
@group(1) @binding(11) var vsm_atlas_sampler:sampler;
@group(1) @binding(12) var fog_trans:texture_2d<f32>;
@group(1) @binding(13) var fog_sampler:sampler;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
 let h=fog_header();if any(id>=h.grid.xyz){return;}
 let point=fog_cell_point(id);
 let direction=normalize(point-(h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0)));
 fog_local_sparse = h.control.z>0u && local_data.mode==2u && local_data.flags==0u;
 if fog_local_sparse {
  let world=(point-vec3f(0.0,6360000.0,0.0))/h.domain.z;
  let depth=-(local_parameters.view*vec4f(world,1.0)).z;
  let pixel=min(vec2u((vec2f(id.xy)+.5)/vec2f(h.grid.xy)*vec2f(local_parameters.grid.xy)),local_parameters.grid.xy-1u);
  fog_local_range=local_lookup[local_light_cluster(pixel,depth,local_parameters)];
 }
 let sigma = output[h.offsets.z + (id.x + (id.y + id.z * h.grid.y) * h.grid.x) * FOG_CELL_VECTORS].rgb;
 var visibility = 1.0;
 if h.domain.w > 0.0 && any(sigma > vec3f(0.0)) {
   let position = (point - vec3f(0.0, 6360000.0, 0.0)) / h.domain.z;
   let incident = GpuPrimitiveTypeTable(h.sun.xyz, vec3f(1.0), 0.0, 0.0);
   visibility = vsm_sample_directional(position, h.sun.xyz, incident, vec2f(id.xy));
 }
 let sky = fog_skylight(point);
 let solar = h.sun.w * fog_sunlight(point) * cloud_solar_world((point - vec3f(0.0, 6360000.0, 0.0)) / h.domain.z);
 let local = max(vec3f(0.0), fog_lighting(point, direction, 0.0) - sky - solar * fog_phase(0.0, 0.0));
 let at = h.offsets.z + (id.x + (id.y + id.z * h.grid.y) * h.grid.x) * FOG_CELL_VECTORS;
 output[at] = vec4f(sigma, visibility);
 output[at + 1u] = vec4f(solar * visibility, 0.0);
 output[at + 2u] = vec4f(sky, 0.0);
 output[at + 3u] = vec4f(local, 0.0);
}`
        })
      }
    });
    const densitySource = `${FOG_TYPES_WGSL}
@group(0) @binding(0) var<storage,read_write> output:array<vec4f>;
${fogBindingsWgsl(0, false).replace(FOG_TYPES_WGSL, "").replace("@group(0) @binding(34) var<storage,read> fog_words: array<vec4f>;", "").replaceAll("fog_words", "output")}
// Density entry has no dependency on light/shadow or their products.
fn cloud_solar_world(p:vec3f)->vec3f {return vec3f(1.0);}
fn fog_sunlight(p:vec3f)->vec3f {return vec3f(0.0);}
fn fog_skylight(p:vec3f)->vec3f {return vec3f(0.0);}
fn fog_geometry_visibility(p:vec3f)->f32{return 1.0;}
fn fog_light_count()->u32{return 0u;}
fn fog_light_index(i:u32)->u32{return i;}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
 let h=fog_header();if any(id>=h.grid.xyz){return;}
 let point=fog_cell_point(id);
 let at=h.offsets.z+(id.x+(id.y+id.z*h.grid.y)*h.grid.x)*FOG_CELL_VECTORS;
 output[at]=vec4f(fog_density(point),0.0);
 for (var i = 1u; i < 4u; i++) { output[at + i] = vec4f(0.0); }
}`;
    this.density = new PreparedComputePipeline(device, {
      layout: "auto",
      compute: { entryPoint: "main", module: device.createShaderModule({ code: densitySource }) }
    });
    const prefixSource = `${ATMOSPHERE_RUNTIME_WGSL}
${cloudBindingsWgsl(1, 0)}
${CLOUD_TRANSPORT_WGSL}
@group(0) @binding(0) var<storage, read_write> prefix_words: array<vec4f>;
@group(1) @binding(7) var air_t: texture_2d<f32>;
@group(1) @binding(8) var air_s: texture_2d<f32>;
@group(1) @binding(9) var air_h: texture_2d<f32>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let h = fog_header();
  if any(id.xy >= h.grid.xy) { return; }
  let uv = (vec2f(id.xy) + .5) / vec2f(h.grid.xy);
  let near = h.inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 1.0, 1.0);
  let direction = normalize(near.xyz / near.w - h.camera[3].xyz);
  let origin = h.camera[3].xyz * h.domain.z + vec3f(0.0, 6360000.0, 0.0);
  let ground = cloud_sphere(origin, direction, 6360000.0);
  let maximum = select(h.domain.y, min(h.domain.y, ground.x), ground.x > 0.0);
  let intervals = cloud_transport_intervals(origin, direction, maximum);
  var state = cloud_ray_state(direction);
  var previous = 0.0;
  for (var node = 0u; node < h.grid.z; node++) {
    let distance = min(maximum, h.domain.x * pow(h.domain.y / h.domain.x, f32(node + 1u) / f32(h.grid.z)));
    var cursor = previous;
    for (var span = 0u; span < intervals.count; span++) {
      let range = intervals.ranges[span];
      let begin = max(cursor, range.x);
      let end = min(distance, range.y);
      if end <= begin { continue; }
      if begin > cursor {
        state.optics = cloud_compose(state.optics, cloud_air(origin + direction * cursor, origin + direction * begin, air_t, air_s, air_h, cloud_sampler));
      }
      cloud_advance_limit(&state, origin, direction, begin, end, range.y,
        max(50.0, intervals.length / 494.0), 0.0, air_t, air_s, air_h, cloud_sampler);
      cursor = end;
    }
    if cursor < distance {
      state.optics = cloud_compose(state.optics, cloud_air(origin + direction * cursor, origin + direction * distance, air_t, air_s, air_h, cloud_sampler));
    }
    let at = h.offsets.w + 1u + (id.x + (id.y + node * h.grid.y) * h.grid.x) * 2u;
    prefix_words[at] = vec4f(state.optics.luminance, state.weighted_depth);
    prefix_words[at + 1u] = vec4f(state.optics.transmittance, state.depth_weight);
    previous = distance;
  }
  if all(id.xy == vec2u(0u)) { prefix_words[h.offsets.w] = vec4f(1.0, 0.0, 0.0, 0.0); }
}`
      .replace("@group(1) @binding(34) var<storage,read> fog_words: array<vec4f>;", "")
      .replaceAll("fog_words", "prefix_words");
    this.prefix = new PreparedComputePipeline(device, {
      label: "Fog/camera joint transmission prefix",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: prefixSource }), entryPoint: "main" }
    });
  }
  async prepare(): Promise<void> {
    this.initialize();
    await Promise.all([
      this.inject.prepare(),
      this.density.prepare(),
      this.lights.prepare(),
      this.prefix.prepare()
    ]);
  }
  stage(
    command: GPUCommandContext,
    scene: Scene,
    camera: PerspectiveCamera,
    width: number,
    height: number,
    local: LocalLightWorkFrame | null,
    snapshot = scene.volumetrics.snapshot(),
    shadowDescriptors = 1
  ): FogFrame | null {
    if (!snapshot.height.enabled && snapshot.volumes.length === 0) {
      return null;
    }
    if (this.stopped) {
      throw new Error("Fog owner retired");
    }
    const scale = scene.physical_environment.worldToUnit * 1000;
    if (
      !Number.isFinite(scale) ||
      scale <= 0 ||
      snapshot.height.maxDistance <= Math.max(0.1, camera.near * scale)
    ) {
      throw new RangeError("Fog maxDistance must exceed camera near in metres");
    }
    if (!Number.isInteger(shadowDescriptors) || shadowDescriptors < 1) {
      throw new RangeError("Invalid fog shadow descriptor capacity");
    }
    const complex = snapshot.volumes.length > 0 || snapshot.height.localLighting || snapshot.height.shadows;
    const grid = [
      Math.ceil(width / FOG_GRID_PIXEL_SIZE),
      Math.ceil(height / FOG_GRID_PIXEL_SIZE),
      FOG_DEPTH_SLICES
    ] as const;
    if (
      Math.ceil(grid[0] / 8) > this.device.limits.maxComputeWorkgroupsPerDimension ||
      Math.ceil(grid[1] / 8) > this.device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("Fog camera columns exceed negotiated dispatch capacity");
    }
    const cells = grid[0] * grid[1] * grid[2];
    const lightCount = snapshot.height.localLighting ? (local?.request.publication.ids.length ?? 0) : 0;
    const volumes = HEADER_VECTORS,
      lights = volumes + snapshot.volumes.length * VOLUME_VECTORS,
      coeff = lights + lightCount * LIGHT_VECTORS,
      prefix = coeff + (complex ? cells * FOG_CELL_VECTORS : 0),
      shadow = prefix + 1 + (snapshot.volumes.length === 0 ? cells * 2 : 0);
    const bytes = Math.max(16, shadow * 16 + VSM_PROJECTION_CONSTANT_BYTES + 16 + shadowDescriptors * 16);
    if (bytes > this.device.limits.maxStorageBufferBindingSize || bytes > this.device.limits.maxBufferSize) {
      throw new RangeError("Fog working set exceeds negotiated storage capacity");
    }
    let allocation = this.allocations.find((a) => !a.busy && !a.retired && a.buffer.size === bytes);
    if (!allocation) {
      for (const old of [...this.allocations]) {
        if (!old.busy) {
          this.destroyAllocation(old);
          this.allocations.splice(this.allocations.indexOf(old), 1);
        }
      }
      if (this.allocations.length >= MAX_FRAME_ROLES) {
        throw new RangeError("Fog publication requires completed frame capacity");
      }
      allocation = {
        buffer: this.device.createBuffer({
          label: "Fog/current coefficients and source",
          size: bytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        busy: false,
        retired: false
      };
      allocation.handle = this.accounting?.created(
        {
          kind: "buffer",
          category: "transient",
          owner: "FogView",
          bytes,
          label: "Fog/current incident and camera prefix"
        },
        allocation.buffer
      );
      this.allocations.push(allocation);
    }
    allocation.busy = true;
    const held = allocation;
    let settled = false;
    const release = () => {
      if (settled) {
        return;
      }
      settled = true;
      held.busy = false;
      if (held.retired) {
        this.destroyAllocation(held);
        this.allocations.splice(this.allocations.indexOf(held), 1);
      }
    };
    command.observeSubmission({
      submitted: (done) => {
        void command.gpuDone.then(release, release);
      },
      aborted: release,
      failed: release
    });
    const data = new ArrayBuffer(coeff * 16),
      f = new Float32Array(data),
      u = new Uint32Array(data);
    const h = snapshot.height;
    u.set([1, snapshot.volumes.length, lightCount, Number(complex)], 0);
    f.set([h.baseHeight, h.heightFalloff, h.maxDistance, h.g], 4);
    f.set([...h.scattering, Number(h.enabled)], 8);
    f.set([...h.extinction, 0], 12);
    const sun = scene.physical_environment.sunDirectionWorld;
    f.set([...sun, Number(h.solarLighting && scene.physical_environment.solarEnabled)], 16);
    f.set([0, 0, 0, 0], 20);
    u.set([...grid, cells], 24);
    f.set(
      [
        Math.max(0.1, camera.near * scale),
        Math.min(h.maxDistance, FOG_LIGHTING_DISTANCE),
        scale,
        Number(h.shadows)
      ],
      28
    );
    f.set(camera.worldMatrix, 32);
    const inverseCamera = new Float32Array(16);
    mat4Invert(inverseCamera, camera.viewProjectionMatrix);
    f.set(inverseCamera, 48);
    f.set(camera.viewProjectionMatrix, 64);
    u.set([volumes, lights, coeff, prefix], 80);
    for (let i = 0; i < snapshot.volumes.length; i++) {
      const v = snapshot.volumes[i]!,
        matrix = new Float32Array(v.transform.matrix);
      matrix[12] = matrix[12]! * scale;
      matrix[13] = matrix[13]! * scale;
      matrix[14] = matrix[14]! * scale;
      for (let column = 0; column < 3; column++) {
        for (let row = 0; row < 3; row++) {
          matrix[column * 4 + row] = matrix[column * 4 + row]! * scale;
        }
      }
      const inverse = new Float32Array(16);
      mat4Invert(inverse, matrix);
      const at = (volumes + i * VOLUME_VECTORS) * 4;
      f.set(inverse, at);
      f.set([...Array.from(v.particle_spec.scattering), v.particle_spec.g], at + 16);
      f.set([...Array.from(v.particle_spec.extinction), 0], at + 20);
      const minScale = Math.min(
        Math.hypot(matrix[0]!, matrix[1]!, matrix[2]!),
        Math.hypot(matrix[4]!, matrix[5]!, matrix[6]!),
        Math.hypot(matrix[8]!, matrix[9]!, matrix[10]!)
      );
      f.set([v.density, v.fade_distance / Math.max(minScale, 1e-12), 0, 0], at + 24);
    }
    command.writeBuffer(allocation.buffer, 0, data, 0, data.byteLength);
    command.clearBuffer(allocation.buffer, prefix * 16, 16);
    return {
      buffer: allocation.buffer,
      grid,
      cells,
      complex,
      revision: snapshot.revision,
      bytes,
      snapshot,
      shadowOffset: shadow * 16,
      shadowDescriptors
    };
  }
  encodeDensity(command: GPUCommandContext, frame: FogFrame): void {
    if (!frame.complex) {
      return;
    }
    const pipeline = this.density.requirePrepared();
    const pass = beginNativeComputePass(command, 266, { label: "Fog/media coefficients" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: frame.buffer } }]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(frame.grid[0] / 8), Math.ceil(frame.grid[1] / 8), frame.grid[2]);
    pass.end();
  }
  encode(
    command: GPUCommandContext,
    frame: FogFrame,
    environment: PhysicalEnvironmentView,
    selection: CloudSelection,
    local: LocalLightWorkFrame | null,
    shadow?: {
      constants: GPUBuffer;
      descriptors: GPUBufferBinding;
      atlas: GPUTextureView;
      sampler: GPUSampler;
    }
  ): void {
    command.clearBuffer(
      frame.buffer,
      frame.shadowOffset,
      VSM_PROJECTION_CONSTANT_BYTES + 16 + frame.shadowDescriptors * 16
    );
    if (shadow && frame.snapshot.height.shadows) {
      command.copyBufferToBuffer(
        shadow.constants,
        0,
        frame.buffer,
        frame.shadowOffset,
        VSM_PROJECTION_CONSTANT_BYTES
      );
      const bytes = shadow.descriptors.size ?? shadow.descriptors.buffer.size;
      command.copyBufferToBuffer(
        shadow.descriptors.buffer,
        shadow.descriptors.offset ?? 0,
        frame.buffer,
        frame.shadowOffset + VSM_PROJECTION_CONSTANT_BYTES + 16,
        bytes
      );
      const count = new Float32Array([bytes / 16, 0, 0, 0]);
      command.writeBuffer(
        frame.buffer,
        frame.shadowOffset + VSM_PROJECTION_CONSTANT_BYTES,
        count.buffer,
        0,
        16
      );
    }
    const points = local?.request.publication.ids.filter((id) => id >>> 24 === 0).length ?? 0;
    const irradiance = new Float32Array([...selection.sunlight, 0]);
    new Uint32Array(irradiance.buffer)[3] = points;
    command.writeBuffer(frame.buffer, 80, irradiance.buffer, 0, 16);
    const run = (owner: PreparedComputePipeline, entries: GPUBindGroupEntry[], x: number, y = 1, z = 1) => {
      const pipeline = owner.requirePrepared();
      const p = beginNativeComputePass(command, 265, { label: "Fog/light records" });
      p.setPipeline(pipeline);
      p.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
      p.dispatchWorkgroups(x, y, z);
      p.end();
    };
    if (frame.snapshot.height.localLighting && local && local.request.publication.ids.length) {
      run(
        this.lights,
        [
          { binding: 0, resource: { buffer: frame.buffer } },
          { binding: 1, resource: { buffer: local.request.publication.buffer } },
          { binding: 2, resource: { buffer: local.data } }
        ],
        Math.ceil(local.request.publication.ids.length / 64)
      );
    }
    if (frame.complex) {
      // Records are immutable; this dispatch publishes every current source cell.
      const p = this.inject.requirePrepared();
      const pass = beginNativeComputePass(command, 265, { label: "Fog/current coefficient injection" });
      pass.setPipeline(p);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: p.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: frame.buffer } },
            { binding: 2, resource: { buffer: local?.data ?? this.emptyDescriptors } },
            { binding: 3, resource: local?.lookupBinding ?? { buffer: this.emptyDescriptors } },
            { binding: 4, resource: { buffer: local?.parameters ?? this.emptyConstants } }
          ]
        })
      );
      pass.setBindGroup(
        1,
        this.device.createBindGroup({
          layout: p.getBindGroupLayout(1),
          entries: [
            ...cloudEntries(selection, 0, true),
            { binding: 6, resource: selection.irradiance },
            { binding: 8, resource: { buffer: shadow?.constants ?? this.emptyConstants } },
            { binding: 9, resource: shadow?.descriptors ?? { buffer: this.emptyDescriptors } },
            { binding: 10, resource: shadow?.atlas ?? this.emptyDepth.createView() },
            { binding: 12, resource: environment.luts.views.transmittance },
            { binding: 13, resource: environment.luts.sampler }
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(frame.grid[0] / 8), Math.ceil(frame.grid[1] / 8), frame.grid[2]);
      pass.end();
    }
    recordNativeFact(command.gpu_encoder, "fog.cells", frame.cells);
    recordNativeFact(command.gpu_encoder, "fog.bytes", frame.bytes);
    this.encodePrefix(command, frame, environment, selection);
  }

  encodePrefix(
    command: GPUCommandContext,
    frame: FogFrame,
    environment: PhysicalEnvironmentView,
    selection: CloudSelection
  ): void {
    if (frame.snapshot.volumes.length > 0) {
      return;
    }
    const prefix = this.prefix.requirePrepared();
    const pass = beginNativeComputePass(command, 301, { label: "Fog/camera joint transmission prefix" });
    pass.setPipeline(prefix);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: prefix.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: frame.buffer } }]
      })
    );
    pass.setBindGroup(
      1,
      this.device.createBindGroup({
        layout: prefix.getBindGroupLayout(1),
        entries: [
          ...cloudEntries(selection, 0).filter((entry) => [0, 1, 2, 3, 4, 5, 6, 31].includes(entry.binding)),
          { binding: 7, resource: environment.luts.views.transmittance },
          { binding: 8, resource: environment.atmosphereView?.skyView ?? environment.luts.views.worldSkyView },
          { binding: 9, resource: environment.luts.views.multiScattering }
        ]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(frame.grid[0] / 8), Math.ceil(frame.grid[1] / 8));
    pass.end();
  }
  release(done: Promise<unknown>): void {
    for (const a of [...this.allocations]) {
      a.retired = true;
      if (!a.busy) {
        this.allocations.splice(this.allocations.indexOf(a), 1);
        void done.then(
          () => this.destroyAllocation(a),
          () => this.destroyAllocation(a)
        );
      }
    }
  }
  private destroyDefaults(): void {
    this.emptyConstants?.destroy();
    this.emptyDescriptors?.destroy();
    this.emptyDepth?.destroy();
  }
  get evidence() {
    return {
      roles: this.allocations.length,
      inFlight: this.allocations.filter((a) => a.busy).length,
      bytes: this.allocations.reduce((sum, a) => sum + a.buffer.size, 0)
    };
  }
  destroy(): void {
    this.stopped = true;
    this.release(Promise.resolve());
    void this.device.queue.onSubmittedWorkDone().then(
      () => this.destroyDefaults(),
      () => this.destroyDefaults()
    );
  }
}
