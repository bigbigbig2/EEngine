import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import {
  cloudBindingsWgsl,
  CLOUD_TYPES_WGSL,
  CLOUD_DENSITY_WGSL,
  CLOUD_STRUCTURED_SAMPLING_WGSL,
} from "../../shaders/clouds.js";
import { packCloudParameters } from "./PhysicalWeather.js";
import type { PhysicalEnvironmentSnapshot } from "./PhysicalEnvironmentState.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";

export interface CloudSelection {
  readonly parameters: GPUBuffer;
  readonly shadow: GPUTextureView;
  readonly weather: GPUTextureView;
  readonly shape: GPUTextureView;
  readonly detail: GPUTextureView;
  readonly sampler: GPUSampler;
  readonly key: string;
  readonly shadowTexture: GPUTexture;
  readonly sampledTime: number;
  readonly revision: number;
  readonly prefixBudgetBytes: number;
  readonly irradiance: GPUTextureView;
}
export function cloudLayoutEntries(
  first: number,
  stage: GPUShaderStageFlags,
  solarOnly = false,
): GPUBindGroupLayoutEntry[] {
  return [
    { binding: first, visibility: stage, buffer: { type: "uniform" } },
    {
      binding: first + 1,
      visibility: stage,
      texture: { sampleType: "unfilterable-float", viewDimension: "2d-array" },
    },
    ...(solarOnly
      ? []
      : [
          {
            binding: first + 2,
            visibility: stage,
            texture: { sampleType: "float" as const, viewDimension: "2d" as const },
          },
          {
            binding: first + 3,
            visibility: stage,
            texture: { sampleType: "float" as const, viewDimension: "3d" as const },
          },
          {
            binding: first + 4,
            visibility: stage,
            texture: { sampleType: "float" as const, viewDimension: "3d" as const },
          },
          { binding: first + 5, visibility: stage, sampler: { type: "filtering" as const } },
          { binding: first + 6, visibility: stage, texture: { sampleType: "float" as const } },
        ]),
  ];
}
export function cloudEntries(
  selection: CloudSelection,
  first: number,
  solarOnly = false,
): GPUBindGroupEntry[] {
  return [
    { binding: first, resource: { buffer: selection.parameters } },
    { binding: first + 1, resource: selection.shadow },
    ...(solarOnly
      ? []
      : [
          { binding: first + 2, resource: selection.weather },
          { binding: first + 3, resource: selection.shape },
          { binding: first + 4, resource: selection.detail },
          { binding: first + 5, resource: selection.sampler },
          { binding: first + 6, resource: selection.irradiance },
        ]),
  ];
}

interface SolarSet {
  key: string;
  selection: CloudSelection;
  buffers: GPUBuffer[];
  textures: GPUTexture[];
}
/** World-scoped immutable weather/BSM publication. Up to four current scopes
 * plus four IBL snapshots; committed outputs retire only after queue completion. */
export class CloudResources {
  private assets: readonly GPUTexture[] | null = null;
  private loading: Promise<void> | null = null;
  private active: SolarSet[] = [];
  private pending: SolarSet[] = [];
  private destroyed = false;
  private readonly retired = new Set<SolarSet>();
  private readonly lastUse = new WeakMap<SolarSet, Promise<unknown>>();
  get evidence() {
    const all = new Set([...this.active, ...this.pending, ...this.retired]);
    return {
      active: this.active.length,
      pending: this.pending.length,
      retiring: this.retired.size,
      bytes: [...all].reduce(
        (n, s) =>
          n +
          s.textures.reduce(
            (v, t) =>
              v +
              t.width *
                t.height *
                t.depthOrArrayLayers *
                (t.format === "rgba32float" ? 16 : t.format === "rgba16float" ? 8 : 4),
            0,
          ) +
          s.buffers.reduce((v, b) => v + b.size, 0),
        0,
      ),
    };
  }
  readonly sampler: GPUSampler;
  private readonly pipeline: PreparedComputePipeline;
  constructor(private readonly device: GPUDevice) {
    if (
      device.limits.maxTextureDimension3D < 128 ||
      device.limits.maxTextureDimension2D < 512 ||
      device.limits.maxTextureArrayLayers < 18
    ) {
      throw new RangeError("Cloud assets and solar knots exceed negotiated texture limits");
    }
    this.sampler = device.createSampler({
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
      addressModeW: "repeat",
    });
    const source = `${CLOUD_TYPES_WGSL}
@group(0) @binding(0) var<uniform> cloud_parameters: CloudParameters;
@group(0) @binding(2) var cloud_weather: texture_2d<f32>;
@group(0) @binding(3) var cloud_shape: texture_3d<f32>;
@group(0) @binding(4) var cloud_detail: texture_3d<f32>;
@group(0) @binding(5) var cloud_sampler: sampler;
@group(0) @binding(6) var output_shadow: texture_storage_2d_array<rgba16float, write>;
${CLOUD_DENSITY_WGSL}
${CLOUD_STRUCTURED_SAMPLING_WGSL}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u) {
  let resolution=textureDimensions(output_shadow);
  if any(id.xy>=resolution) || id.z>=3u { return; }
  let p=cloud_parameters;
  let uv=(vec2f(id.xy)+.5)/vec2f(resolution)*2.0-1.0;
  let world=p.anchor.xyz+(p.light_x.xyz*uv.x+p.light_y.xyz*uv.y)*p.extents[id.z];
  let point=world+vec3f(0.0,6360000.0,0.0);
  let top=max(max(p.layers[0].y,p.layers[1].y),p.layers[2].y);
  let to_top=cloud_sphere(point,p.sun_scattering.xyz,6360000.0+top).y;
  let origin=point+p.sun_scattering.xyz*max(0.0,to_top);
  let direction=-p.sun_scattering.xyz;
  let minimum=cloud_sphere(origin,direction,6360000.0+min(min(p.layers[0].x,p.layers[1].x),p.layers[2].x)).x;
  let total=max(0.0,minimum);
  let period=max(total/50.0,1.0);
  let strata=cloud_strata(origin,direction,period);
  let phase=fract(strata.x/max(strata.y,1e-5));
  // Independent depth-aware record for each authored shell. Equal shell
  // sampling preserves thin layers;48 density samples/cascade feed8 knots/layer.
  for(var layer=0u;layer<3u;layer++) {
    let high=cloud_sphere(origin,direction,6360000.0+p.layers[layer].y).x;
    let low=cloud_sphere(origin,direction,6360000.0+p.layers[layer].x).x;
    let begin=max(0.0,high);let end=max(begin,low);
    let count=16u;let ds=(end-begin)/f32(count);
    var tau=0.0;var knots:array<f32,8>;
    for(var i=0u;i<count;i++) {
      let distance=begin+(f32(i)+phase)*ds;
      let media=cloud_media(origin+direction*distance,f32(id.z)*.5);
      // Extract this layer's contribution from the shared overlapping kernel.
      let extinction=media.extinction*media.weight[layer];
      tau+=extinction*ds;
      if (i&1u)==1u {knots[i/2u]=min(tau,65504.0);}
    }
    textureStore(output_shadow,vec2i(id.xy),i32((id.z*3u+layer)*2u),vec4f(knots[0],knots[1],knots[2],knots[3]));
    textureStore(output_shadow,vec2i(id.xy),i32((id.z*3u+layer)*2u+1u),vec4f(knots[4],knots[5],knots[6],knots[7]));
  }
}`;
    const entries = cloudLayoutEntries(0, 4).filter((e) => e.binding !== 1 && e.binding !== 6);
    entries.push({
      binding: 6,
      visibility: 4,
      storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d-array" },
    });
    const layout = device.createBindGroupLayout({ entries });
    this.pipeline = new PreparedComputePipeline(device, {
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: device.createShaderModule({ code: source }), entryPoint: "main" },
    });
  }
  async prepare(): Promise<void> {
    if (!this.loading) this.loading = this.loadAssets();
    await Promise.all([this.loading, this.pipeline.prepare()]);
  }
  private async loadAssets(): Promise<void> {
    const definitions = [
      [new URL("../assets/clouds/shape.bin", import.meta.url), 128, 128, 128, "r8unorm"],
      [new URL("../assets/clouds/shape_detail.bin", import.meta.url), 32, 32, 32, "r8unorm"],
      [new URL("../assets/clouds/local_weather.rgba", import.meta.url), 512, 512, 1, "rgba8unorm"],
    ] as const;
    const textures: GPUTexture[] = [];
    try {
      for (const [url, width, height, depth, format] of definitions) {
        const name = url.pathname.split("/").at(-1)!;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Cloud asset unavailable: ${name}`);
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength !== width * height * depth * (format === "r8unorm" ? 1 : 4))
          throw new Error(`Cloud asset length mismatch: ${name}`);
        const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(width, height, depth)));
        const texture = this.device.createTexture({
          label: `Cloud/${name}`,
          size: [width, height, depth],
          mipLevelCount,
          dimension: depth > 1 ? "3d" : "2d",
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        textures.push(texture);
        // Immutable donor noise: build the ordinary box-filter mip chain once
        // during loading. Sampling explicit LOD must not silently clamp to0.
        const channels = format === "r8unorm" ? 1 : 4;
        let level = new Uint8Array(bytes);
        let w: number = width,
          h: number = height,
          d: number = depth;
        for (let mip = 0; mip < mipLevelCount; mip++) {
          this.device.queue.writeTexture(
            { texture, mipLevel: mip },
            level,
            { bytesPerRow: w * channels, rowsPerImage: h },
            [w, h, d],
          );
          if (mip + 1 === mipLevelCount) break;
          const nw = Math.max(1, w >> 1),
            nh = Math.max(1, h >> 1),
            nd = Math.max(1, d >> 1);
          const next = new Uint8Array(nw * nh * nd * channels);
          for (let z = 0; z < nd; z++)
            for (let y = 0; y < nh; y++)
              for (let x = 0; x < nw; x++)
                for (let c = 0; c < channels; c++) {
                  let sum = 0,
                    count = 0;
                  for (let dz = 0; dz < (d > 1 ? 2 : 1); dz++)
                    for (let dy = 0; dy < (h > 1 ? 2 : 1); dy++)
                      for (let dx = 0; dx < (w > 1 ? 2 : 1); dx++) {
                        sum += level[(((z * 2 + dz) * h + y * 2 + dy) * w + x * 2 + dx) * channels + c]!;
                        count++;
                      }
                  next[((z * nh + y) * nw + x) * channels + c] = Math.round(sum / count);
                }
          level = next;
          w = nw;
          h = nh;
          d = nd;
        }
      }
      if (this.destroyed) throw new Error("Cloud assets completed after owner destruction");
      this.assets = textures;
    } catch (error) {
      textures.forEach((t) => t.destroy());
      throw error;
    }
  }
  select(
    command: GPUCommandContext,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    anchor: readonly [number, number, number],
    time = snapshot.timeSeconds,
    irradiance?: GPUTextureView,
  ): CloudSelection | null {
    const weather = snapshot.weather;
    if (!weather?.enabled) return null;
    if (this.destroyed || !this.assets) throw new Error("Cloud selection requires prepared live resources");
    if (!irradiance) throw new Error("Cloud solar selection requires atmosphere irradiance");
    const meters = anchor.map((v) => v * snapshot.worldToUnit * 1000);
    const key = JSON.stringify([
      weather.revision,
      time,
      meters,
      snapshot.sunDirectionWorld,
      snapshot.sunIrradiance,
      snapshot.solarEnabled,
      snapshot.worldToUnit,
      snapshot.source,
    ]);
    const existing = [...this.pending, ...this.active].find((s) => s.key === key);
    if (existing) {
      if (!this.pending.includes(existing)) this.pending.push(existing);
      return existing.selection;
    }
    if (this.pending.length >= 8)
      throw new RangeError("Cloud batch exceeds four current and four lighting scopes");
    if (this.retired.size >= 16) throw new RangeError("Cloud solar retirement capacity requires queue drain");
    const data = packCloudParameters(
      weather,
      time,
      snapshot.worldToUnit,
      snapshot.sunDirectionWorld,
      snapshot.solarEnabled ? snapshot.sunIrradiance : [0, 0, 0],
      meters,
    );
    const z = snapshot.sunDirectionWorld;
    const up = Math.abs(z[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
    const x = [up[1]! * z[2] - up[2]! * z[1], up[2]! * z[0] - up[0]! * z[2], up[0]! * z[1] - up[1]! * z[0]];
    const length = Math.hypot(...x);
    x.forEach((v, i) => (x[i] = v / length));
    const y = [z[1] * x[2]! - z[2] * x[1]!, z[2] * x[0]! - z[0] * x[2]!, z[0] * x[1]! - z[1] * x[0]!];
    data.set(x, 56);
    data.set(y, 60);
    data.set(z, 64);
    data.set([8000, 40000, 200000, 0], 68);
    data[72] = Number(snapshot.source === "physical");
    const parameters = this.device.createBuffer({
      label: "Cloud/scoped immutable parameters",
      size: data.byteLength,
      usage: GPUBufferUsage.UNIFORM,
      mappedAtCreation: true,
    });
    new Float32Array(parameters.getMappedRange()).set(data);
    parameters.unmap();
    const shadow = this.device.createTexture({
      label: "Cloud/depth-aware optical knots",
      size: [256, 256, 18],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const textures = [shadow];
    let field = this.assets[2]!;
    if (weather.field) {
      field = this.device.createTexture({
        size: [weather.field.width, weather.field.height],
        format: "rgba8unorm",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      });
      textures.push(field);
      this.device.queue.writeTexture(
        { texture: field },
        weather.field.rgba,
        { bytesPerRow: weather.field.width * 4 },
        [weather.field.width, weather.field.height],
      );
    }
    const selection: CloudSelection = {
      key,
      sampledTime: time,
      revision: weather.revision,
      prefixBudgetBytes: weather.prefixBudgetBytes,
      shadowTexture: shadow,
      irradiance,
      parameters,
      shadow: shadow.createView({ dimension: "2d-array" }),
      weather: field.createView(),
      shape: this.assets[0]!.createView(),
      detail: this.assets[1]!.createView(),
      sampler: this.sampler,
    };
    const set = { key, selection, buffers: [parameters], textures };
    this.pending.push(set);
    const pipeline = this.pipeline.requirePrepared();
    const entries = cloudEntries(selection, 0).filter((e) => e.binding !== 1 && e.binding !== 6);
    entries.push({ binding: 6, resource: selection.shadow });
    const pass = beginNativeComputePass(command, 248, { label: "Cloud/solar BSM" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
    pass.dispatchWorkgroups(Math.ceil(shadow.width / 8), Math.ceil(shadow.height / 8), 3);
    pass.end();
    return selection;
  }
  commit(done: Promise<unknown>): void {
    const keep = this.pending.splice(0);
    const previous = this.active;
    this.active = keep;
    keep.forEach((set) => this.lastUse.set(set, done));
    const retired = previous.filter((s) => !keep.includes(s));
    retired.forEach((s) => this.retired.add(s));
    const release = () =>
      retired.forEach((s) => {
        this.retired.delete(s);
        this.release(s);
      });
    void done.then(release, release);
  }
  abort(): void {
    this.pending
      .splice(0)
      .filter((s) => !this.active.includes(s))
      .forEach((s) => this.release(s));
  }
  private release(set: SolarSet): void {
    set.textures.forEach((t) => t.destroy());
    set.buffers.forEach((b) => b.destroy());
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abort();
    for (const set of this.active) {
      const release = () => this.release(set);
      void (this.lastUse.get(set) ?? Promise.resolve()).then(release, release);
    }
    this.active = [];
    this.assets?.forEach((t) => t.destroy());
  }
}
