/**
 * Bend Studio Wavefront Screen-Space Contact Shadows (CPU dispatch + WGSL compute).
 *
 * Faithfully ported from Sony Interactive Entertainment / Bend Studio:
 *   `bend_sss_cpu.h` (`Bend::BuildDispatchList`)
 *   `bend_sss_gpu.h` (`ComputeWavefrontExtents`, `WriteScreenSpaceShadow`)
 * Archived verbatim in `WatchDogStudios/WDScreenSpaceShadows`
 * commit `81d04dcd755b98b26e280f166384a8b72ba174c1` (`External/BendSSS/`),
 * licensed under Apache-2.0 (`engine/src/render/assets/foliage/BendSSS-LICENSE.txt`).
 *
 * WebGPU adaptations:
 * - No `Clamp-To-Border` sampler in core WebGPU -> `textureLoad` with explicit
 *   integer bounds returning `far_depth_value` (`0.0` in reverse-Z).
 * - WGSL uniform control-flow requirement -> workgroup `atomicOr` +
 *   `workgroupUniformLoad` for whole-wavefront sky/depth-bounds early-out.
 * - Dynamic uniform offset (`256 B` stride, up to 8 quadrants) executes all
 *   quadrant dispatches inside a single compute pass with zero inter-dispatch sync.
 */

export const BEND_SSS_WAVE_SIZE = 64;
export const BEND_SSS_SAMPLE_COUNT = 60;
export const BEND_SSS_LOCAL_SAMPLE_COUNT = 24;
export const BEND_SSS_HARD_SHADOW_SAMPLES = 4;
export const BEND_SSS_FADE_OUT_SAMPLES = 8;
export const BEND_SSS_LOCAL_FADE_OUT_SAMPLES = 8;
export const BEND_SSS_READ_COUNT = Math.floor(BEND_SSS_SAMPLE_COUNT / BEND_SSS_WAVE_SIZE) + 2; // 2
export const BEND_SSS_MAX_DISPATCHES = 8;
export const BEND_SSS_UNIFORM_STRIDE = 256;

export interface BendSssDispatchData {
  readonly waveCount: [number, number, number];
  readonly waveOffset: [number, number];
}

export interface BendSssDispatchList {
  readonly lightCoordinate: [number, number, number, number];
  readonly dispatches: BendSssDispatchData[];
}

export interface BendSssParameters {
  readonly surfaceThickness: number;
  readonly bilinearThreshold: number;
  readonly shadowContrast: number;
  readonly ignoreEdgePixels: boolean;
  readonly usePrecisionOffset: boolean;
  readonly bilinearSamplingOffsetMode: boolean;
  readonly useEarlyOut: boolean;
  readonly depthBounds: readonly [number, number];
  /** Optional smooth Reverse-Z depth fade band above depthBounds[0] for local lights (0 = disabled). */
  readonly fadeBandDepth?: number;
  readonly farDepthValue: number;
  readonly nearDepthValue: number;
  readonly debugMode?: 0 | 1 | 2 | 3; // 0=off, 1=edgeMask, 2=threadIndex, 3=waveIndex
}

export const DEFAULT_BEND_SSS_PARAMETERS: BendSssParameters = {
  surfaceThickness: 0.005,
  bilinearThreshold: 0.06,
  shadowContrast: 4.0,
  ignoreEdgePixels: false,
  usePrecisionOffset: true,
  bilinearSamplingOffsetMode: false,
  useEarlyOut: true,
  // Reverse-Z: far = 0.0 (sky), near = 1.0. Skip sky and extreme far horizon beyond ~50-80 m where VSM dominates.
  depthBounds: [0.002, 1.0],
  farDepthValue: 0.0,
  nearDepthValue: 1.0,
  debugMode: 0
};

/**
 * Multiplies a column-major 4x4 matrix by a 4D vector: `out = M * v`.
 * For infinite directional sun light, pass `v = [sunDirToLight.x, sunDirToLight.y, sunDirToLight.z, 0]`.
 */
export function projectLightForBendSss(
  viewProjection: ArrayLike<number>,
  lightDirectionToLight: readonly [number, number, number],
  w = 0
): [number, number, number, number] {
  const x = lightDirectionToLight[0];
  const y = lightDirectionToLight[1];
  const z = lightDirectionToLight[2];
  return [
    viewProjection[0]! * x + viewProjection[4]! * y + viewProjection[8]! * z + viewProjection[12]! * w,
    viewProjection[1]! * x + viewProjection[5]! * y + viewProjection[9]! * z + viewProjection[13]! * w,
    viewProjection[2]! * x + viewProjection[6]! * y + viewProjection[10]! * z + viewProjection[14]! * w,
    viewProjection[3]! * x + viewProjection[7]! * y + viewProjection[11]! * z + viewProjection[15]! * w
  ];
}

/**
 * Direct TypeScript port of `Bend::BuildDispatchList` from `bend_sss_cpu.h` (L73–210).
 */
export function buildBendSssDispatchList(
  inLightProjection: readonly [number, number, number, number],
  inViewportSize: readonly [number, number],
  inMinRenderBounds: readonly [number, number] = [0, 0],
  inMaxRenderBounds: readonly [number, number] = inViewportSize,
  inExpandedZRange = false,
  inWaveSize = BEND_SSS_WAVE_SIZE
): BendSssDispatchList {
  let xyLightW = inLightProjection[3];
  const fpLimit = 0.000002 * inWaveSize;

  if (xyLightW >= 0 && xyLightW < fpLimit) {
    xyLightW = fpLimit;
  } else if (xyLightW < 0 && xyLightW > -fpLimit) {
    xyLightW = -fpLimit;
  }

  const lightCoordX = ((inLightProjection[0] / xyLightW) * 0.5 + 0.5) * inViewportSize[0];
  const lightCoordY = ((inLightProjection[1] / xyLightW) * -0.5 + 0.5) * inViewportSize[1];
  let lightCoordZ = inLightProjection[3] === 0 ? 0 : inLightProjection[2] / inLightProjection[3];
  const lightCoordW = inLightProjection[3] > 0 ? 1 : -1;

  if (inExpandedZRange) {
    lightCoordZ = lightCoordZ * 0.5 + 0.5;
  }

  const lightXY0 = Math.trunc(lightCoordX + 0.5);
  const lightXY1 = Math.trunc(lightCoordY + 0.5);

  const biasedBounds0 = inMinRenderBounds[0] - lightXY0;
  const biasedBounds1 = -(inMaxRenderBounds[1] - lightXY1);
  const biasedBounds2 = inMaxRenderBounds[0] - lightXY0;
  const biasedBounds3 = -(inMinRenderBounds[1] - lightXY1);

  const dispatches: BendSssDispatchData[] = [];

  for (let q = 0; q < 4; q++) {
    const vertical = q === 0 || q === 3;

    const b0 = Math.trunc(Math.max(0, (q & 1 ? biasedBounds0 : -biasedBounds2)) / inWaveSize);
    const b1 = Math.trunc(Math.max(0, (q & 2 ? biasedBounds1 : -biasedBounds3)) / inWaveSize);
    const b2 = Math.trunc(
      Math.max(0, (q & 1 ? biasedBounds2 : -biasedBounds0) + inWaveSize * (vertical ? 1 : 2) - 1) / inWaveSize
    );
    const b3 = Math.trunc(
      Math.max(0, (q & 2 ? biasedBounds3 : -biasedBounds1) + inWaveSize * (vertical ? 2 : 1) - 1) / inWaveSize
    );

    if (b2 - b0 > 0 && b3 - b1 > 0) {
      const biasX = q === 2 || q === 3 ? 1 : 0;
      const biasY = q === 1 || q === 3 ? 1 : 0;

      const disp: BendSssDispatchData = {
        waveCount: [inWaveSize, b2 - b0, b3 - b1],
        waveOffset: [(q & 1 ? b0 : -b2) + biasX, (q & 2 ? -b3 : b1) + biasY]
      };
      const dispIndex = dispatches.length;
      dispatches.push(disp);

      let axisDelta = biasedBounds0 - biasedBounds1;
      if (q === 1) {
        axisDelta = biasedBounds2 + biasedBounds1;
      }
      if (q === 2) {
        axisDelta = -biasedBounds0 - biasedBounds3;
      }
      if (q === 3) {
        axisDelta = -biasedBounds2 + biasedBounds3;
      }

      axisDelta = Math.trunc((axisDelta + inWaveSize - 1) / inWaveSize);

      if (axisDelta > 0) {
        const disp2: BendSssDispatchData = {
          waveCount: [disp.waveCount[0], disp.waveCount[1], disp.waveCount[2]],
          waveOffset: [disp.waveOffset[0], disp.waveOffset[1]]
        };
        const disp2Index = dispatches.length;
        dispatches.push(disp2);

        if (q === 0) {
          disp2.waveCount[2] = Math.min(disp.waveCount[2], axisDelta);
          disp.waveCount[2] -= disp2.waveCount[2];
          disp2.waveOffset[1] = disp.waveOffset[1] + disp.waveCount[2];
          disp2.waveOffset[0]--;
          disp2.waveCount[1]++;
        } else if (q === 1) {
          disp2.waveCount[1] = Math.min(disp.waveCount[1], axisDelta);
          disp.waveCount[1] -= disp2.waveCount[1];
          disp2.waveOffset[0] = disp.waveOffset[0] + disp.waveCount[1];
          disp2.waveCount[2]++;
        } else if (q === 2) {
          disp2.waveCount[1] = Math.min(disp.waveCount[1], axisDelta);
          disp.waveCount[1] -= disp2.waveCount[1];
          disp.waveOffset[0] += disp2.waveCount[1];
          disp2.waveCount[2]++;
          disp2.waveOffset[1]--;
        } else if (q === 3) {
          disp2.waveCount[2] = Math.min(disp.waveCount[2], axisDelta);
          disp.waveCount[2] -= disp2.waveCount[2];
          disp.waveOffset[1] += disp2.waveCount[2];
          disp2.waveCount[1]++;
        }

        // Remove degenerate splits identically to bend_sss_cpu.h L190-197
        if (disp2.waveCount[1] <= 0 || disp2.waveCount[2] <= 0) {
          const popped = dispatches.pop()!;
          if (disp2Index < dispatches.length) {
            dispatches[disp2Index] = popped;
          }
        }
        if (disp.waveCount[1] <= 0 || disp.waveCount[2] <= 0) {
          const popped = dispatches.pop()!;
          if (dispIndex < dispatches.length) {
            dispatches[dispIndex] = popped;
          }
        }
      }
    }
  }

  for (let i = 0; i < dispatches.length; i++) {
    dispatches[i]!.waveOffset[0] *= inWaveSize;
    dispatches[i]!.waveOffset[1] *= inWaveSize;
  }

  return {
    lightCoordinate: [lightCoordX, lightCoordY, lightCoordZ, lightCoordW],
    dispatches
  };
}

/**
 * Packs a contiguous half-res `r32float` depth buffer from full-res `depth32float` so up to 4
 * Hero Local Lights sample an L2-resident (~2 MiB @ 1080p) depth field instead of striding across
 * an 8 MiB full-res depth texture four times.
 */
export function bendSssHalfDepthDownsampleWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var src_depth: texture_depth_2d;
@group(0) @binding(1) var dst_depth: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let dst_dims = textureDimensions(dst_depth);
  if (gid.x >= dst_dims.x || gid.y >= dst_dims.y) {
    return;
  }
  let src_dims = vec2i(textureDimensions(src_depth));
  let p = min(vec2i(gid.xy) * 2, src_dims - vec2i(1));
  let d = textureLoad(src_depth, p, 0);
  textureStore(dst_depth, vec2i(gid.xy), vec4f(d, 0.0, 0.0, 0.0));
}
`;
}

/**
 * Generates the Bend SSS wavefront compute shader for the negotiated storage format.
 * Directional Sun uses `BEND_SSS_SAMPLE_COUNT` (60) over full-res `texture_depth_2d`;
 * Hero Local Lights use `BEND_SSS_LOCAL_SAMPLE_COUNT` (24) over contiguous half-res `r32float`
 * (`48` full-res px reach) for tight micro-contact grounding right before Local VSM takes over.
 */
export function bendSssComputeWgsl(
  outputFormat: "r8unorm" | "r32float",
  sampleCount: number = BEND_SSS_SAMPLE_COUNT,
  fadeOutSamples: number = BEND_SSS_FADE_OUT_SAMPLES,
  depthSource: "depth2d" | "r32float" = "depth2d"
): string {
  // Align counts to multiples of 4 so the 4-lane anti-aliasing reduction compiles to branchless register ops.
  const clampedSamples = Math.max(BEND_SSS_HARD_SHADOW_SAMPLES + 4, Math.min(BEND_SSS_WAVE_SIZE - 4, sampleCount));
  const safeSamples = Math.floor(clampedSamples / 4) * 4;
  const clampedFade = Math.max(4, Math.min(safeSamples - BEND_SSS_HARD_SHADOW_SAMPLES, fadeOutSamples));
  const safeFade = Math.floor(clampedFade / 4) * 4;
  const isFullResDepth = depthSource === "depth2d";
  const depthBindingDecl = isFullResDepth
    ? "@group(0) @binding(1) var depth_tex: texture_depth_2d;"
    : "@group(0) @binding(1) var depth_tex: texture_2d<f32>;";
  const depthLoadExpr = isFullResDepth
    ? "textureLoad(depth_tex, p, 0)"
    : "textureLoad(depth_tex, p, 0).x";
  return /* wgsl */ `
const WAVE_SIZE: u32 = ${BEND_SSS_WAVE_SIZE}u;
const WAVE_SIZE_F: f32 = ${BEND_SSS_WAVE_SIZE}.0;
const SAMPLE_COUNT: u32 = ${safeSamples}u;
const HARD_SHADOW_SAMPLES: u32 = ${BEND_SSS_HARD_SHADOW_SAMPLES}u;
const FADE_OUT_SAMPLES: u32 = ${safeFade}u;
const READ_COUNT: u32 = ${BEND_SSS_READ_COUNT}u;
const FULL_RES_EDGE_FILTER: bool = ${isFullResDepth ? "true" : "false"};

struct BendSssUniforms {
  // 0..15: LightCoordinate_Shader (x_px, y_px, z_ndc, w_sign)
  light_coordinate: vec4f,
  // 16..31: wave_offset.xy (i32), viewport_size.xy (i32)
  wave_and_viewport: vec4i,
  // 32..47: surface_thickness, bilinear_threshold, shadow_contrast, far_depth_value
  tuning: vec4f,
  // 48..63: near_depth_value, depth_bounds_min, depth_bounds_max, fade_band_depth
  depth_params: vec4f,
  // 64..79: flags_mask (bit0=ignoreEdge, bit1=precisionOffset, bit2=bilinearOffsetMode, bit3=useEarlyOut), debug_mode, 0, 0
  flags: vec4u,
}

@group(0) @binding(0) var<uniform> params: BendSssUniforms;
${depthBindingDecl}
@group(0) @binding(2) var output_tex: texture_storage_2d<${outputFormat}, write>;

var<workgroup> lds_depth: array<f32, ${BEND_SSS_READ_COUNT * BEND_SSS_WAVE_SIZE}>;

fn sample_depth_border(p: vec2i, dims: vec2i, far_depth: f32) -> f32 {
  if (p.x < 0 || p.y < 0 || p.x >= dims.x || p.y >= dims.y) {
    return far_depth;
  }
  return ${depthLoadExpr};
}

fn early_out_pixel(depth: f32) -> bool {
  return depth >= params.depth_params.z || depth <= params.depth_params.y;
}

struct WavefrontExtents {
  delta_xy: vec2f,
  pixel_xy: vec2f,
  pixel_distance: f32,
  x_axis_major: bool,
}

fn compute_wavefront_extents(group_id: vec3i, thread_id: u32) -> WavefrontExtents {
  var xy = group_id.yz * i32(WAVE_SIZE) + params.wave_and_viewport.xy;

  let light_xy = floor(params.light_coordinate.xy) + vec2f(0.5);
  let light_xy_fraction = params.light_coordinate.xy - light_xy;
  let reverse_direction = params.light_coordinate.w > 0.0;

  let sign_xy = sign(xy);
  let horizontal = abs(xy.x + sign_xy.y) < abs(xy.y - sign_xy.x);

  var axis = vec2i(0, 0);
  axis.x = select(0, sign_xy.y, horizontal);
  axis.y = select(-sign_xy.x, 0, horizontal);

  xy = axis * group_id.x + xy;
  let xy_f = vec2f(xy);

  let x_axis_major = abs(xy_f.x) > abs(xy_f.y);
  let major_axis = select(xy_f.y, xy_f.x, x_axis_major);

  let major_axis_start = abs(major_axis);
  let major_axis_end = major_axis_start - WAVE_SIZE_F;

  var ma_light_frac = select(light_xy_fraction.y, light_xy_fraction.x, x_axis_major);
  ma_light_frac = select(ma_light_frac, -ma_light_frac, major_axis > 0.0);

  let start_xy = xy_f + light_xy;
  let denom = major_axis_start + ma_light_frac;
  let safe_denom = select(denom, 1.0, abs(denom) < 1e-6);
  let end_xy = mix(params.light_coordinate.xy, start_xy, (major_axis_end + ma_light_frac) / safe_denom);

  let xy_delta = start_xy - end_xy;

  let thread_step = f32(thread_id ^ select(WAVE_SIZE - 1u, 0u, reverse_direction));
  let pixel_xy = mix(start_xy, end_xy, thread_step / WAVE_SIZE_F);
  let pixel_distance = major_axis_start - thread_step + ma_light_frac;

  return WavefrontExtents(xy_delta, pixel_xy, pixel_distance, x_axis_major);
}

@compute @workgroup_size(${BEND_SSS_WAVE_SIZE}, 1, 1)
fn main(
  @builtin(workgroup_id) group_id_u: vec3u,
  @builtin(local_invocation_index) thread_id: u32
) {
  let dims = params.wave_and_viewport.zw;
  if (group_id_u.x == 0u && group_id_u.y == 0u && group_id_u.z == 0u && thread_id == 0u) {
    let lc_xy = vec2i(floor(params.light_coordinate.xy));
    if (lc_xy.x >= 0 && lc_xy.y >= 0 && lc_xy.x < dims.x && lc_xy.y < dims.y) {
      textureStore(output_tex, lc_xy, vec4f(1.0, 0.0, 0.0, 1.0));
    }
  }
  let ext = compute_wavefront_extents(vec3i(group_id_u), thread_id);

  let direction = -params.light_coordinate.w;
  let far_depth = params.tuning.w;
  let near_depth = params.depth_params.x;
  let z_sign = select(1.0, -1.0, near_depth > far_depth);

  let ignore_edge = (params.flags.x & 1u) != 0u;
  let use_precision_offset = (params.flags.x & 2u) != 0u;
  let bilinear_offset_mode = (params.flags.x & 4u) != 0u;
  let debug_mode = params.flags.y;

  var sampling_depth0 = far_depth;
  var depth_thickness_scale0 = 0.0;
  var sample_distance0 = ext.pixel_distance;

  var pixel_xy = ext.pixel_xy;
  let write_xy = vec2i(floor(pixel_xy));
  let write_in_bounds = write_xy.x >= 0 && write_xy.y >= 0 && write_xy.x < dims.x && write_xy.y < dims.y;

  var is_edge = false;
  let edge_skip = 1e20;

  for (var i = 0u; i < READ_COUNT; i = i + 1u) {
    let dist_i = ext.pixel_distance + f32(WAVE_SIZE * i) * direction;
    // Only lanes 0..(SAMPLE_COUNT - 1) populate the second LDS tile read by the wavefront.
    if (i > 0u && thread_id >= SAMPLE_COUNT) {
      lds_depth[i * WAVE_SIZE + thread_id] = 1e10;
      pixel_xy += ext.delta_xy * direction;
      continue;
    }
    let read_xy_i = vec2i(floor(pixel_xy));
    let dx = sample_depth_border(read_xy_i, dims, far_depth);
    let thickness_scale_i = abs(far_depth - dx);

    var sample_d = dx;
    var shadow_d = dx;
    if (FULL_RES_EDGE_FILTER) {
      let minor_axis = select(pixel_xy.x, pixel_xy.y, ext.x_axis_major);
      var bilinear = fract(minor_axis) - 0.5;
      let bias = select(-1, 1, bilinear > 0.0);
      let offset_xy = vec2i(select(bias, 0, ext.x_axis_major), select(0, bias, ext.x_axis_major));
      let dy = sample_depth_border(read_xy_i + offset_xy, dims, far_depth);
      let use_point_filter = abs(dx - dy) > thickness_scale_i * params.tuning.y;
      if (i == 0u) {
        is_edge = use_point_filter;
      }
      if (bilinear_offset_mode) {
        bilinear = select(bilinear, 0.0, use_point_filter);
        let s = mix(dx, dy, abs(bilinear));
        sample_d = s;
        shadow_d = select(s, edge_skip, ignore_edge && use_point_filter);
      } else {
        let edge_depth = select(dx, edge_skip, ignore_edge);
        let s_depth = dx + abs(dx - dy) * z_sign;
        shadow_d = select(s_depth, edge_depth, use_point_filter);
      }
    }

    if (i == 0u) {
      sampling_depth0 = sample_d;
      depth_thickness_scale0 = thickness_scale_i;
      sample_distance0 = dist_i;
    }

    let safe_dist_i = select(dist_i, 1e-4, abs(dist_i) < 1e-4);
    var stored_depth = (shadow_d - params.light_coordinate.z) / safe_dist_i;
    if (i != 0u) {
      stored_depth = select(1e10, stored_depth, dist_i > 0.0);
    }
    lds_depth[i * WAVE_SIZE + thread_id] = stored_depth;
    pixel_xy += ext.delta_xy * direction;
  }

  workgroupBarrier();

  let is_early_out = debug_mode == 0u && early_out_pixel(sampling_depth0);
  if (!write_in_bounds) {
    return;
  }
  if (is_early_out) {
    textureStore(output_tex, write_xy, vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }

  var start_depth = sampling_depth0;
  if (use_precision_offset) {
    start_depth = mix(start_depth, far_depth, -1.0 / 65535.0);
  }
  let dist0 = sample_distance0;
  let safe_dist0 = select(dist0, 1e-4, abs(dist0) < 1e-4);
  start_depth = (start_depth - params.light_coordinate.z) / safe_dist0;

  let sample_index = thread_id + 1u;
  var shadow_value = vec4f(1.0);
  var hard_shadow = 1.0;

  let inv_thickness = 1.0 / max(params.tuning.x, 1e-5);
  let safe_scale0 = max(depth_thickness_scale0, 1e-6);
  let depth_scale = min(dist0 + direction, inv_thickness) * safe_dist0 / safe_scale0;
  start_depth = start_depth * depth_scale - z_sign;

  // Hard shadow samples near receiver for tight contact grounding (unrolled 4-tap)
  let h0 = abs(start_depth - lds_depth[sample_index + 0u] * depth_scale);
  let h1 = abs(start_depth - lds_depth[sample_index + 1u] * depth_scale);
  let h2 = abs(start_depth - lds_depth[sample_index + 2u] * depth_scale);
  let h3 = abs(start_depth - lds_depth[sample_index + 3u] * depth_scale);
  hard_shadow = min(min(hard_shadow, min(h0, h1)), min(h2, h3));

  // Main samples reduced across 4 register lanes (zero dynamic indexing)
  for (var i = HARD_SHADOW_SAMPLES; i < SAMPLE_COUNT - FADE_OUT_SAMPLES; i = i + 4u) {
    let base_idx = sample_index + i;
    let d4 = vec4f(
      lds_depth[base_idx + 0u],
      lds_depth[base_idx + 1u],
      lds_depth[base_idx + 2u],
      lds_depth[base_idx + 3u]
    );
    shadow_value = min(shadow_value, abs(vec4f(start_depth) - d4 * depth_scale));
  }

  // Soft fade-out at end of ray range (4-lane branchless)
  let fade_step = 0.75 / f32(FADE_OUT_SAMPLES + 1u);
  let fade_start = SAMPLE_COUNT - FADE_OUT_SAMPLES;
  for (var i = fade_start; i < SAMPLE_COUNT; i = i + 4u) {
    let base_idx = sample_index + i;
    let d4 = vec4f(
      lds_depth[base_idx + 0u],
      lds_depth[base_idx + 1u],
      lds_depth[base_idx + 2u],
      lds_depth[base_idx + 3u]
    );
    let step_base = f32(i - fade_start);
    let fade4 = (vec4f(1.0, 2.0, 3.0, 4.0) + step_base) * fade_step;
    shadow_value = min(shadow_value, abs(vec4f(start_depth) - d4 * depth_scale) + fade4);
  }

  let contrast = params.tuning.z;
  shadow_value = saturate(shadow_value * contrast + (1.0 - contrast));
  hard_shadow = saturate(hard_shadow * contrast + (1.0 - contrast));

  var result = min(hard_shadow, dot(shadow_value, vec4f(0.25)));
  if (params.depth_params.w > 0.0) {
    let dist_fade = smoothstep(
      params.depth_params.y,
      params.depth_params.y + params.depth_params.w,
      sampling_depth0
    );
    result = mix(1.0, result, dist_fade);
  }

  if (debug_mode == 1u) {
    result = select(0.0, 1.0, is_edge);
  } else if (debug_mode == 2u) {
    result = f32(thread_id) / WAVE_SIZE_F;
  } else if (debug_mode == 3u) {
    result = fract(f32(group_id_u.x) / WAVE_SIZE_F);
  }

  textureStore(output_tex, write_xy, vec4f(result, 0.0, 0.0, 1.0));
}
`;
}
