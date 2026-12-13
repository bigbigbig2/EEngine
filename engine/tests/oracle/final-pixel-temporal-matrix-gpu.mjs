import assert from "node:assert/strict";
import { FrameGraph, FrameGraphContext } from "../../.test-dist/framegraph/FrameGraph.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_FORMAT,
  TEMPORAL_SEED_CODEC_WGSL,
  packNativeTemporalSeedView,
} from "../../.test-dist/gpu/FinalPixelAbi.js";
import { fsr3JitterPhaseCount, radicalInverse } from "../../.test-dist/render/TemporalJitterController.js";
import { Fsr3UpscalerRuntime } from "../../.test-dist/render/passes/fsr3/Fsr3UpscalerRuntime.js";
import { NativeTaaRuntime } from "../../.test-dist/render/temporal/NativeTaaRuntime.js";
import {
  LINEAR_REC2020_TO_REC709_WGSL,
  LINEAR_REC709_TO_REC2020_WGSL,
} from "../../.test-dist/shaders/working_color.js";
import { NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL } from "../../.test-dist/shaders/native/native_temporal_seed.js";
import {
  applySyntheticUnsharpHalo,
  evaluateTsrCandidateGates,
  measureSlantedEdgeIso12233,
} from "./lib/tsr-slanted-edge-metrics.mjs";
import { Fsr3UpscalerRuntime as Reference } from "./reference/phase4/Fsr3UpscalerRuntime.mjs";

// Frozen, algorithm-independent scene stimuli. Analytic box integrals are used
// for axis-aligned coverage and sine; only the small Siemens disk needs 8x8
// quadrature. The same scene functions feed both chains, never either estimator.
const SCENE = `
struct Fixture { size: vec2u, family: u32, frame: u32, jitter: vec2f, previous_jitter: vec2f, exposure: f32, previous_exposure: f32, pad: vec2f };
@group(0) @binding(0) var<uniform> fixture: Fixture;
fn phase(f: u32) -> f32 { return clamp(f32(f) - 64.0, 0.0, 128.0); }
fn movement(f: u32) -> f32 {
  let t = phase(f);
  return select(t, 128.0 - t, t > 64.0) * 8.0;
}
fn coverage(p: vec2f, lo: vec2f, hi: vec2f, integral: bool) -> f32 {
  if (!integral) { return select(0.0, 1.0, all(p >= lo) && all(p < hi)); }
  let overlap = max(vec2f(0.0), min(p + 0.5, hi) - max(p - 0.5, lo));
  return overlap.x * overlap.y;
}
fn wave(p: vec2f, integral: bool) -> f32 {
  let mean = select(1.0, sin(0.3) / 0.3 * sin(0.35) / 0.35, integral);
  return 0.4 + 0.25 * sin(0.6 * p.x) * cos(0.7 * p.y) * mean;
}
fn revision(f: u32) -> u32 { return select(select(select(1u, 2u, f >= 96u), 3u, f >= 128u), 4u, f >= 160u); }
fn scene(p: vec2f, f: u32, integral: bool) -> vec3f {
  var value = vec3f(wave(p, integral));
  let family = fixture.family;
  if (family == 0u) {
    let wire = max(coverage(p, vec2f(601.2, 2.0), vec2f(601.65, 1078.0), integral), coverage(p, vec2f(2.0, 430.2), vec2f(1918.0, 430.8), integral));
    value = mix(value, vec3f(4.0, 2.6, 0.8), wire);
    if (distance(p, vec2f(1200.0, 540.0)) < 49.0) {
      var sum = 0.0;
      let count = select(1u, 8u, integral);
      for (var y = 0u; y < count; y++) { for (var x = 0u; x < count; x++) {
        let d = p + (vec2f(f32(x), f32(y)) + 0.5) / f32(count) - 0.5 - vec2f(1200.0, 540.0);
        sum += select(0.1, 3.0, sin(atan2(d.y, d.x) * 16.0) > 0.0);
      } }
      value = vec3f(sum / f32(count * count));
    }
    // Analytic MASK coverage boundary, distinct from thin/Siemens fixtures.
    let mask = coverage(p, vec2f(1450.3, 280.4), vec2f(1650.7, 700.6), integral);
    value = mix(value, vec3f(2.0, 0.4, 0.1), mask);
  } else if (family == 1u) {
    let fast = coverage(p, vec2f(300.3 + movement(f), 300.2), vec2f(400.7 + movement(f), 700.6), integral);
    let slow = coverage(p, vec2f(1100.2 - phase(f) * 0.25, 350.3), vec2f(1250.6 - phase(f) * 0.25, 650.7), integral);
    value = mix(value, vec3f(2.0, 0.15, 0.1), fast);
    value = mix(value, vec3f(0.1, 1.5, 0.2), slow);
  } else if (family == 2u) {
    let mask = coverage(p, vec2f(500.2, 300.3), vec2f(1000.7, 800.6), integral);
    let edit = select(select(select(0.5, 2.0, f >= 96u), 0.25, f >= 128u), 0.5, f >= 160u);
    value = mix(value, vec3f(edit, 0.3, 0.1), mask);
  } else if (family == 3u) {
    let light = select(1.0, select(4.0, 4.0 - clamp(f32(f) - 128.0, 0.0, 32.0) * 3.0 / 32.0, f >= 128u), f >= 96u);
    let shadow = coverage(p, vec2f(500.2 + movement(f) * 0.5, 250.3), vec2f(700.7 + movement(f) * 0.5, 850.7), integral);
    value *= light * mix(1.0, 0.2, shadow);
  } else if (family == 4u) {
    // High dynamic range plateaus, isolated highlight and oscillating grazing
    // specular/coat-like radiance. Material/normal evaluation is tested by the
    // actual Native writer oracle; this fixture tests their temporal input.
    value = vec3f(select(select(0.5, 128.0, p.x >= 640.0), 8192.0, p.x >= 1280.0));
    let point = coverage(p, vec2f(1858.2, 1058.3), vec2f(1859.3, 1059.4), integral);
    value = mix(value, vec3f(4096.0, 1024.0, 2867.2), point);
    let edge = coverage(p, vec2f(400.2, 520.3), vec2f(900.8, 523.6), integral);
    value += edge * vec3f(32.0 * (1.0 + sin(phase(f) * 0.03)), 16.0, 24.0);
  } else {
    let cut = select(0.0, 7.25, f >= 160u);
    value = vec3f(wave(p - cut, integral));
  }
  return value;
}
fn linear_depth(p: vec2f, f: u32) -> f32 {
  if (fixture.family == 1u && coverage(p, vec2f(300.3 + movement(f), 300.2), vec2f(400.7 + movement(f), 700.6), false) > 0.0) { return 0.125; }
  return 0.5;
}
fn raw_motion(p: vec2f) -> vec2f {
  var motion = vec2f(0.0);
  let f = fixture.frame;
  if (fixture.family == 1u && linear_depth(p, f) < 0.5) { motion.x = movement(f) - movement(max(f, 1u) - 1u); }
  if (fixture.family == 1u && coverage(p, vec2f(1100.2 - phase(f) * 0.25, 350.3), vec2f(1250.6 - phase(f) * 0.25, 650.7), false) > 0.0) { motion.x = -(phase(f) - phase(max(f, 1u) - 1u)) * 0.25; }
  return (motion + fixture.jitter - fixture.previous_jitter) / vec2f(fixture.size);
}
`;
const WRITER =
  SCENE +
  `
@group(0) @binding(1) var color: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var seed: texture_storage_2d<rgba32float, write>;
@group(0) @binding(3) var response: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(4) var identity: texture_storage_2d<rgba32uint, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= fixture.size)) { return; }
  let pixel = vec2i(id.xy); let p = vec2f(id.xy) + 0.5 - fixture.jitter;
  let depth = linear_depth(p, fixture.frame);
  textureStore(color, pixel, vec4f(scene(p, fixture.frame, false) * fixture.exposure, 1.0));
  textureStore(seed, pixel, vec4f(raw_motion(p), depth, depth));
  let invalid = fixture.family == 5u && fixture.frame == 128u && p.x < 960.0;
  textureStore(response, pixel, vec4f(0.0, select(1.0, 0.0, invalid), 0.0, 0.0));
  let replacement_owner = fixture.family == 2u && all(p > vec2f(500.0, 300.0)) && all(p < vec2f(1001.0, 801.0));
  let owner = select(1u, 2u, depth < 0.5 || replacement_owner);
  let rev = select(1u, revision(fixture.frame), replacement_owner);
  textureStore(identity, pixel, vec4u(owner, rev, rev, 1u));
}
`;
const METRICS =
  SCENE +
  `
@group(0) @binding(1) var output: texture_2d<f32>;
@group(0) @binding(2) var previous_phase: texture_2d<f32>;
struct Metric { a: vec4f, b: vec4f, c: vec4f };
@group(0) @binding(3) var<storage, read_write> metrics: array<Metric>;
var<workgroup> a: array<vec4f, 256>;
var<workgroup> b: array<vec4f, 256>;
var<workgroup> c: array<vec4f, 256>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let coord = vec2u(id.x % fixture.size.x, id.x / fixture.size.x);
  let interior = coord.x >= 2u && coord.x < fixture.size.x - 2u && coord.y >= 2u && coord.y < fixture.size.y - 2u;
  let p = vec2f(coord) + 0.5;
  let gold = scene(p, fixture.frame, true);
  let actual = textureLoad(output, vec2i(coord), 0).rgb / fixture.exposure;
  let delta = actual - gold;
  let old = textureLoad(previous_phase, vec2i(coord), 0).rgb;
  let phase_error = (actual - old) - (gold - scene(p, max(fixture.frame, 8u) - 8u, true));
  let display = actual / (vec3f(1.0) + max(actual, vec3f(0.0)));
  let display_gold = gold / (vec3f(1.0) + gold);
  for (var roi = 0u; roi < 8u; roi++) {
    var selected = interior;
    if (roi == 1u) { selected = selected && p.x >= 280.0 && p.x < 1670.0 && p.y >= 230.0 && p.y < 870.0; }
    if (roi == 2u) { selected = selected && p.x >= 20.0 && p.x < 250.0 && p.y >= 20.0 && p.y < 220.0; }
    if (roi == 3u) { selected = selected && p.x >= 1850.0 && p.y >= 1050.0; }
    // Family-specific tight regions supplement broad and unchanged ROIs.
    // Bounds are defined from analytic stimuli, independently of either result.
    if (roi >= 4u) {
      var tight = false;
      if (fixture.family == 0u) {
        if (roi == 4u) { tight = p.x >= 599.2 && p.x < 603.65; }
        if (roi == 5u) { tight = p.y >= 428.2 && p.y < 432.8; }
        if (roi == 6u) { tight = distance(p, vec2f(1200.0, 540.0)) < 51.0; }
        if (roi == 7u) {
          tight = coverage(p, vec2f(1448.3, 278.4), vec2f(1652.7, 702.6), false) > 0.0 &&
            coverage(p, vec2f(1452.3, 282.4), vec2f(1648.7, 698.6), false) == 0.0;
        }
      } else if (fixture.family == 1u) {
        let now = movement(fixture.frame); let before = movement(max(fixture.frame, 1u) - 1u);
        let fast_lo = vec2f(300.3 + min(now, before), 300.2); let fast_hi = vec2f(400.7 + max(now, before), 700.6);
        if (roi == 4u) { tight = coverage(p, fast_lo - 16.0, fast_hi + 16.0, false) > 0.0; }
        let slow_lo = vec2f(1100.2 - phase(fixture.frame) * 0.25, 350.3); let slow_hi = vec2f(1250.6 - phase(fixture.frame) * 0.25, 650.7);
        if (roi == 5u) { tight = coverage(p, slow_lo - 16.0, slow_hi + 16.0, false) > 0.0; }
        if (roi == 6u) {
          tight = coverage(p, fast_lo - 2.0, fast_hi + 2.0, false) > 0.0 &&
            coverage(p, vec2f(302.3 + now, 302.2), vec2f(398.7 + now, 698.6), false) == 0.0;
        }
        if (roi == 7u) { tight = coverage(p, slow_lo - 2.0, slow_hi + 2.0, false) > 0.0 && coverage(p, slow_lo + 2.0, slow_hi - 2.0, false) == 0.0; }
      } else if (fixture.family == 2u) {
        let changed = coverage(p, vec2f(498.2, 298.3), vec2f(1002.7, 802.6), false) > 0.0;
        if (roi == 4u) { tight = changed; }
        if (roi == 5u) { tight = !changed; }
        if (roi == 6u) { tight = changed && coverage(p, vec2f(502.2, 302.3), vec2f(998.7, 798.6), false) == 0.0; }
        if (roi == 7u) { tight = coverage(p, vec2f(502.2, 302.3), vec2f(998.7, 798.6), false) > 0.0; }
      } else if (fixture.family == 3u) {
        let lo = vec2f(500.2 + movement(fixture.frame) * 0.5, 250.3); let hi = vec2f(700.7 + movement(fixture.frame) * 0.5, 850.7);
        if (roi == 4u) { tight = coverage(p, lo - 4.0, hi + 4.0, false) > 0.0 && coverage(p, lo + 4.0, hi - 4.0, false) == 0.0; }
        if (roi == 5u) { tight = p.x < 480.0; }
        if (roi == 6u) { tight = coverage(p, lo + 4.0, hi - 4.0, false) > 0.0; }
        if (roi == 7u) { tight = p.x >= 970.0; }
      } else if (fixture.family == 4u) {
        if (roi == 4u) { tight = coverage(p, vec2f(392.2, 512.3), vec2f(908.8, 531.6), false) > 0.0; }
        if (roi == 5u) { tight = coverage(p, vec2f(1850.2, 1050.3), vec2f(1867.3, 1067.4), false) > 0.0; }
        if (roi == 6u) { tight = p.x < 630.0 && p.y < 500.0; }
        if (roi == 7u) { tight = p.x >= 1290.0 && p.y < 500.0; }
      } else {
        if (roi == 4u) { tight = p.x < 960.0; }
        if (roi == 5u) { tight = p.x >= 960.0; }
        if (roi == 6u) { tight = p.x < 10.0; }
        if (roi == 7u) { tight = p.x >= 1910.0; }
      }
      selected = interior && tight;
    }
    a[lane] = select(vec4f(0.0), vec4f(dot(delta, delta), dot(gold, gold), max(abs(delta.x), max(abs(delta.y), abs(delta.z))), select(0.0, dot(phase_error, phase_error), fixture.frame >= 8u)), selected);
    b[lane] = select(vec4f(0.0), vec4f(dot(gold, vec3f(1.0)), dot(actual, vec3f(1.0)), dot(max(delta, vec3f(0.0)), max(delta, vec3f(0.0))), dot(display - display_gold, display - display_gold)), selected);
    c[lane] = select(vec4f(0.0), vec4f(dot(display_gold, display_gold), 1.0, max(gold.x, max(gold.y, gold.z)), 0.0), selected);
    workgroupBarrier();
    for (var stride = 128u; stride > 0u; stride /= 2u) {
      if (lane < stride) {
        let peak = max(a[lane].z, a[lane + stride].z); let gold_peak = max(c[lane].z, c[lane + stride].z);
        a[lane] += a[lane + stride]; a[lane].z = peak;
        b[lane] += b[lane + stride]; c[lane] += c[lane + stride]; c[lane].z = gold_peak;
      }
      workgroupBarrier();
    }
    if (lane == 0u) { metrics[group.x * 8u + roi] = Metric(a[0], b[0], c[0]); }
    workgroupBarrier();
  }
}
`;
const CAPTURE =
  SCENE +
  `
@group(0) @binding(1) var output: texture_2d<f32>;
@group(0) @binding(2) var phase_output: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
 if (any(id.xy >= fixture.size)) { return; }
 textureStore(phase_output, vec2i(id.xy), vec4f(textureLoad(output, vec2i(id.xy), 0).rgb / fixture.exposure, 1.0));
}
`;

export async function runFinalPixelTemporalMatrixGpuOracle(device, diagnostic = false, NativeRuntime = Fsr3UpscalerRuntime) {
  const width = 1920,
    height = 1080,
    frames = diagnostic ? 80 : 256;
  const owned = [];
  const texture = (format, usage = 0) => {
    const resource = device.createTexture({
      size: [width, height],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | usage,
    });
    owned.push(resource);
    return resource;
  };
  const buffer = (size, usage) => {
    const resource = device.createBuffer({ size, usage });
    owned.push(resource);
    return resource;
  };
  const pipeline = async (code) =>
    device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code }), entryPoint: "main" },
    });
  const [writer, measure, capture] = await Promise.all([
    pipeline(WRITER),
    pipeline(METRICS),
    pipeline(CAPTURE),
  ]);
  const uniform = buffer(48, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const exposure = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const priorExposure = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const color = texture("rgba16float", GPUTextureUsage.STORAGE_BINDING);
  const seed = texture("rgba32float", GPUTextureUsage.STORAGE_BINDING);
  const response = texture("rgba8unorm", GPUTextureUsage.STORAGE_BINDING);
  const classified = texture("rgba8unorm", GPUTextureUsage.STORAGE_BINDING);
  const classifyLayout = device.createBindGroupLayout({
    entries: [
      ...[0, 1].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "unfilterable-float" },
      })),
      ...[2, 3].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "uint" },
      })),
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { format: "rgba8unorm", access: "write-only" },
      },
    ],
  });
  const classifier = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [classifyLayout] }),
    compute: {
      module: device.createShaderModule({ code: NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL }),
      entryPoint: "main",
    },
  });
  const identities = [
    texture("rgba32uint", GPUTextureUsage.STORAGE_BINDING),
    texture("rgba32uint", GPUTextureUsage.STORAGE_BINDING),
  ];
  const phaseHistories = [0, 1].map(() =>
    Array.from({ length: 8 }, () => texture("rgba16float", GPUTextureUsage.STORAGE_BINDING)),
  );
  const depth = texture("depth32float", GPUTextureUsage.RENDER_ATTACHMENT);
  const groups = Math.ceil((width * height) / 256),
    metricBytes = groups * 8 * 48;
  const values = buffer(metricBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const readback = buffer(metricBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const depthPipeline = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: {
      module: device.createShaderModule({
        code: `@vertex fn main(@builtin(vertex_index) i:u32)->@builtin(position) vec4f { let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1); }`,
      }),
      entryPoint: "main",
    },
    fragment: {
      module: device.createShaderModule({
        code: `@group(0) @binding(0) var seed:texture_2d<f32>; @fragment fn main(@builtin(position) p:vec4f)->@builtin(frag_depth) f32 { let z=textureLoad(seed,vec2i(p.xy),0).w; return ((1000.0/999.9)*0.1)/z - 0.1/999.9; }`,
      }),
      entryPoint: "main",
      targets: [],
    },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
  });
  const binding = (binding, resource) => ({
    binding,
    resource: resource.createView ? resource.createView() : { buffer: resource },
  });
  const depthGroup = device.createBindGroup({
    layout: depthPipeline.getBindGroupLayout(0),
    entries: [binding(0, seed)],
  });
  const families = [
    "static-thin-Siemens-MASK",
    "independent-fast-reverse-slow-stop",
    "owner-replacement-slot-reuse",
    "light-ramp-moving-shadow",
    "HDR-highlight-specular-radiance",
    "exposure-invalid-cut",
  ];
  const cases = [],
    failures = [],
    probes = [];
  const probeValues = buffer(8 * 8 * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const probeReadback = buffer(8 * 8 * 16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  let unormConversion = null;
  let filterFractions = null;
  if (diagnostic) {
    const encoded = device.createTexture({
      size: [256, 1],
      format: "r8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    owned.push(encoded);
    const encodePipeline = await pipeline(
      `@group(0) @binding(0) var image:texture_storage_2d<r8unorm,write>; @compute @workgroup_size(256) fn main(@builtin(local_invocation_index) i:u32) {textureStore(image,vec2i(i32(i),0),vec4f((f32(i%64u)+f32(i/64u)*0.25)/255.0,0,0,0));}`,
    );
    const decodePipeline = await pipeline(
      `@group(0) @binding(0) var image:texture_2d<f32>; @group(0) @binding(1) var<storage,read_write> result:array<f32>; @compute @workgroup_size(256) fn main(@builtin(local_invocation_index) i:u32){result[i]=textureLoad(image,vec2i(i32(i),0),0).x*255.0;}`,
    );
    const enc = device.createCommandEncoder();
    for (const [pipe, entries] of [
      [encodePipeline, [{ binding: 0, resource: encoded.createView() }]],
      [
        decodePipeline,
        [
          { binding: 0, resource: encoded.createView() },
          { binding: 1, resource: { buffer: probeValues } },
        ],
      ],
    ]) {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }));
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    enc.copyBufferToBuffer(probeValues, 0, probeReadback, 0, 1024);
    device.queue.submit([enc.finish()]);
    await probeReadback.mapAsync(GPUMapMode.READ);
    unormConversion = Array.from(new Float32Array(probeReadback.getMappedRange(0, 1024)));
    probeReadback.unmap();
  }
  if (diagnostic) {
    const encoded = device.createTexture({
      size: [2, 1],
      format: "r8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    owned.push(encoded);
    const writer = await pipeline(
      `@group(0) @binding(0) var image:texture_storage_2d<r8unorm,write>; @compute @workgroup_size(2) fn main(@builtin(local_invocation_index) i:u32){textureStore(image,vec2i(i32(i),0),vec4f(f32(i),0,0,0));}`,
    );
    const reader = await pipeline(
      `@group(0) @binding(0) var image:texture_2d<f32>; @group(0) @binding(1) var linear_clamp:sampler; @group(0) @binding(2) var<storage,read_write> result:array<f32>; @compute @workgroup_size(256) fn main(@builtin(local_invocation_index) i:u32){ result[i]=textureSampleLevel(image,linear_clamp,vec2f((0.5+f32(i)/255.0)/2.0,0.5),0.0).x;}`,
    );
    const enc = device.createCommandEncoder();
    for (const [pipe, entries] of [
      [writer, [{ binding: 0, resource: encoded.createView() }]],
      [
        reader,
        [
          { binding: 0, resource: encoded.createView() },
          { binding: 1, resource: device.createSampler({ minFilter: "linear", magFilter: "linear" }) },
          { binding: 2, resource: { buffer: probeValues } },
        ],
      ],
    ]) {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }));
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    enc.copyBufferToBuffer(probeValues, 0, probeReadback, 0, 1024);
    device.queue.submit([enc.finish()]);
    await probeReadback.mapAsync(GPUMapMode.READ);
    filterFractions = Array.from(new Float32Array(probeReadback.getMappedRange(0, 1024)));
    probeReadback.unmap();
  }
  const probe = await pipeline(`
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> samples: array<vec4f>;
@compute @workgroup_size(8) fn main(@builtin(local_invocation_index) i:u32) {
 let points = array<vec2i,8>(vec2i(600,540),vec2i(601,540),vec2i(602,540),vec2i(603,540),vec2i(800,429),vec2i(800,430),vec2i(800,431),vec2i(800,432));
 let p = min(points[i] * vec2i(textureDimensions(image)) / vec2i(1920,1080), vec2i(textureDimensions(image)) - 1);
 samples[i] = textureLoad(image,p,0);
}
`);
  let runtimes = [];
  try {
    for (let family = 0; family < (diagnostic ? 1 : families.length); family++) {
      runtimes = [new Reference(device), new NativeRuntime(device)];
      await runtimes[1].preparePipelines(width, height);
      const series = [[], []];
      let previousJitter = [0, 0],
        previousExposure = 1;
      for (let frame = 0; frame < frames; frame++) {
        const radical = (value, base) => {
          let result = 0,
            factor = 1 / base;
          while (value) {
            result += (value % base) * factor;
            value = Math.floor(value / base);
            factor /= base;
          }
          return result;
        };
        const jitter = [radical((frame % 8) + 1, 2) - 0.5, radical((frame % 8) + 1, 3) - 0.5];
        const p = family === 5 ? (frame >= 128 ? 0.25 : frame >= 96 ? 4 : 1) : 1;
        const bytes = new ArrayBuffer(48);
        new Uint32Array(bytes).set([width, height, family, frame]);
        new Float32Array(bytes).set([...jitter, ...previousJitter, p, previousExposure], 4);
        device.queue.writeBuffer(uniform, 0, bytes);
        device.queue.writeBuffer(exposure, 0, new Float32Array([p, 0, 0, 0]));
        device.queue.writeBuffer(priorExposure, 0, new Float32Array([previousExposure, 0, 0, 0]));
        const inputEncoder = device.createCommandEncoder();
        const input = inputEncoder.beginComputePass();
        input.setPipeline(writer);
        input.setBindGroup(
          0,
          device.createBindGroup({
            layout: writer.getBindGroupLayout(0),
            entries: [
              binding(0, uniform),
              binding(1, color),
              binding(2, seed),
              binding(3, response),
              binding(4, identities[frame % 2]),
            ],
          }),
        );
        input.dispatchWorkgroups(width / 8, height / 8);
        input.end();
        const depthPass = inputEncoder.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: depth.createView(),
            depthClearValue: 0,
            depthLoadOp: "clear",
            depthStoreOp: "store",
          },
        });
        depthPass.setPipeline(depthPipeline);
        depthPass.setBindGroup(0, depthGroup);
        depthPass.draw(3);
        depthPass.end();
        const classifyPass = inputEncoder.beginComputePass();
        classifyPass.setPipeline(classifier);
        classifyPass.setBindGroup(
          0,
          device.createBindGroup({
            layout: classifyLayout,
            entries: [
              binding(0, seed),
              binding(1, response),
              binding(2, identities[frame % 2]),
              binding(3, identities[1 - (frame % 2)]),
              binding(4, classified),
            ],
          }),
        );
        classifyPass.dispatchWorkgroups(width / 8, height / 8);
        classifyPass.end();
        device.queue.submit([inputEncoder.finish()]);
        for (let path = 0; path < 2; path++) {
          const runtime = runtimes[path];
          const reset = frame === 0 || (family === 5 && frame === 160);
          runtime.prepareFrame(
            { writeBuffer: (...args) => device.queue.writeBuffer(...args) },
            {
              width,
              height,
              renderWidth: width,
              renderHeight: height,
              outputWidth: width,
              outputHeight: height,
              jitter,
              cameraNear: 0.1,
              cameraFar: 1000,
              cameraFovY: Math.PI / 3,
              cameraInfiniteFar: false,
              frameTimeMs: 1000 / 60,
              reset,
            },
          );
          const graph = new FrameGraph(`matrix/${family}/${frame}/${path}`);
          const imported = (name, resource) => graph.import_resource(name, { kind: "imported" }, resource);
          const output = runtime.addToGraph(
            graph,
            {
              color: imported("color", color),
              seed: imported("seed", seed),
              response: imported("response", response),
              identity: imported("identity", identities[frame % 2]),
              previousIdentity: imported("previous identity", identities[1 - (frame % 2)]),
              depth: imported("depth", depth),
              motion: imported("motion", seed),
              reactiveMask: imported("reactive", classified),
              validityMask: imported("validity", classified),
              preExposure: imported("exposure", exposure),
              priorExposure: imported("prior exposure", priorExposure),
              width,
              height,
              outputWidth: width,
              outputHeight: height,
            },
            (_name, resolve) => resolve(runtime),
          );
          if (diagnostic) {
            const names = path
              ? [
                  "Native Temporal V2/analysis",
                  "Native Temporal V2/current frame info",
                  "Native Temporal V2/current color",
                  "Native Temporal V2/current luma",
                  "Native Temporal V2/current luma history",
                  "Native Temporal V2/shading mip 2",
                  "Native Temporal V2/shading mip 4",
                  "Native Temporal V2/shading mip 8",
                ]
              : [
                  "Native Temporal/classified masks",
                  "FSR3/current frame info",
                  "FSR3/current color",
                  "FSR3/current luma",
                  "Native Temporal/current luma history",
                  "FSR3/shading SPD mip0",
                  "FSR3/shading SPD mip1",
                  "FSR3/shading SPD mip2",
                ];
            const ids = names.map((name) => {
              for (let i = graph.resourceNodeCount - 1; i >= 0; i--)
                if (graph.getResourceNode(i).name === name) return i;
              throw new Error(`Probe lost ${name}`);
            });
            const probePass = graph.add("diagnostic/probe", {}, (_data, resources, context) => {
              for (let k = 0; k < ids.length; k++) {
                const pass = context.encoder.beginComputePass();
                pass.setPipeline(probe);
                pass.setBindGroup(
                  0,
                  device.createBindGroup({
                    layout: probe.getBindGroupLayout(0),
                    entries: [binding(0, resources.get(ids[k])), binding(1, probeValues)],
                  }),
                );
                pass.dispatchWorkgroups(1);
                pass.end();
                context.encoder.copyBufferToBuffer(probeValues, 0, probeReadback, k * 8 * 16, 8 * 16);
              }
            });
            ids.forEach((id) => probePass.read(id));
            probePass.make_side_effect();
          }
          const phaseImage = phaseHistories[path][frame % 8];
          const observe = graph.add("independent frame metrics", {}, (_data, resources, context) => {
            const encoder = context.encoder.gpu_encoder;
            const pass = encoder.beginComputePass();
            pass.setPipeline(measure);
            pass.setBindGroup(
              0,
              device.createBindGroup({
                layout: measure.getBindGroupLayout(0),
                entries: [
                  binding(0, uniform),
                  binding(1, resources.get(output)),
                  binding(2, phaseImage),
                  binding(3, values),
                ],
              }),
            );
            pass.dispatchWorkgroups(groups);
            pass.end();
            const copy = encoder.beginComputePass();
            copy.setPipeline(capture);
            copy.setBindGroup(
              0,
              device.createBindGroup({
                layout: capture.getBindGroupLayout(0),
                entries: [binding(0, uniform), binding(1, resources.get(output)), binding(2, phaseImage)],
              }),
            );
            copy.dispatchWorkgroups(width / 8, height / 8);
            copy.end();
            encoder.copyBufferToBuffer(values, 0, readback, 0, metricBytes);
          });
          observe.read(output);
          observe.make_side_effect();
          const compiled = graph.compile(),
            encoder = device.createCommandEncoder(),
            transient = [];
          let finish;
          const completion = new Promise((resolve) => {
            finish = resolve;
          });
          const command = {
            gpu_encoder: encoder,
            beginComputePass: (descriptor) => encoder.beginComputePass(descriptor),
            copyBufferToBuffer: (...args) => encoder.copyBufferToBuffer(...args),
            allocateTransientBufferAndLoad(data, usage) {
              const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
              new Uint8Array(b.getMappedRange()).set(new Uint8Array(data));
              b.unmap();
              transient.push(b);
              return b;
            },
          };
          compiled.execute(new FrameGraphContext({ device, encoder: command, completion }));
          device.queue.submit([encoder.finish()]);
          const done = device.queue.onSubmittedWorkDone();
          runtime.commit(done);
          await done;
          finish();
          if (diagnostic) {
            await probeReadback.mapAsync(GPUMapMode.READ);
            probes.push({
              frame,
              path,
              values: Array.from(new Float32Array(probeReadback.getMappedRange())),
            });
            probeReadback.unmap();
          }
          await readback.mapAsync(GPUMapMode.READ);
          const records = new Float32Array(readback.getMappedRange());
          const totals = Array.from({ length: 8 }, () => new Float64Array(12));
          for (let group = 0; group < groups; group++)
            for (let roi = 0; roi < 8; roi++)
              for (let k = 0; k < 12; k++) {
                const value = records[(group * 8 + roi) * 12 + k];
                const target = totals[roi];
                assert.ok(Number.isFinite(value), `${families[family]}/${frame}/${path}: non-finite metrics`);
                target[k] = k === 2 || k === 10 ? Math.max(target[k], value) : target[k] + value;
              }
          readback.unmap();
          compiled.destroy();
          transient.forEach((resource) => resource.destroy());
          series[path].push(
            totals.map((t) => ({
              hdr: Math.sqrt(t[0] / Math.max(t[1], 1e-20)),
              peak: t[2] / Math.max(t[10], 1e-20),
              phase: Math.sqrt(t[3] / Math.max(t[1], 1e-20)),
              energy: Math.abs(t[5] - t[4]) / Math.max(t[4], 1e-20),
              trail: Math.sqrt(t[6] / Math.max(t[1], 1e-20)),
              display: Math.sqrt(t[7] / Math.max(t[8], 1e-20)),
              mean: t[5] / (t[9] * 3),
              count: t[9],
            })),
          );
        }
        previousJitter = jitter;
        previousExposure = p;
      }
      if (diagnostic) {
        cases.push({ family: families[family], frames, series });
        break;
      }
      const floor = 2 ** -10;
      for (let roi = 0; roi < 8; roi++)
        for (const metric of ["hdr", "display", "peak", "phase", "energy", "trail"]) {
          const means = series.map((s) => s.slice(64).reduce((sum, f) => sum + f[roi][metric], 0) / 192);
          const margin = metric === "hdr" || metric === "display" ? 0.01 : 0;
          if (means[1] > means[0] + Math.max(floor, means[0] * margin))
            failures.push(`${families[family]}/ROI${roi}/${metric}: ${means[1]} > ${means[0]}`);
          if (metric === "hdr" || metric === "display")
            for (let frame = 64; frame < frames; frame++) {
              const a = series[1][frame][roi][metric],
                b = series[0][frame][roi][metric];
              if (a > b + Math.max(floor, b * 0.03))
                failures.push(`${families[family]}/frame${frame}/ROI${roi}/${metric}: ${a} > ${b}`);
            }
        }
      const settling = series.map((s) =>
        Array.from({ length: 8 }, (_, roi) => {
          const envelope = Math.max(...s.slice(48, 64).map((f) => f[roi].hdr)) + floor;
          for (let f = 192; f <= 248; f++)
            if (s.slice(f, f + 8).every((row) => row[roi].hdr <= envelope)) return f - 192;
          return null;
        }),
      );
      for (let roi = 0; roi < 8; roi++)
        if (
          settling[0][roi] !== null &&
          (settling[1][roi] === null || settling[1][roi] > settling[0][roi] + 8)
        )
          failures.push(`${families[family]}/ROI${roi}: settling ${settling[1][roi]} > ${settling[0][roi]}`);
      cases.push({ family: families[family], frames, series, settling });
      runtimes.forEach((runtime) => runtime.destroy());
      await device.queue.onSubmittedWorkDone();
      await Promise.resolve();
      runtimes = [];
    }
    assert.deepEqual(failures, [], JSON.stringify({ failures, cases }));
    return {
      status: "passed",
      diagnostic,
      probes,
      unormConversion,
      filterFractions,
      domain: [width, height],
      framesPerCase: frames,
      roisPerFamily: 8,
      roiPolicy:
        "interior/broad/unchanged/far-corner plus four analytic family-specific tight regions; frozen independently of outputs",
      successfulFrames: frames * families.length,
      cases,
      failures,
      reference: "frozen 015548 production T3",
      limitations:
        "Synthetic full-resolution color/Seed matrix; actual material/normal/MASK writer and Renderer lifecycle checked separately. Dungeon/manual display and final integration acceptance remain Phase5/6.",
    };
  } finally {
    runtimes.forEach((runtime) => runtime.destroy());
    await device.queue.onSubmittedWorkDone();
    owned.forEach((resource) => resource.destroy());
  }
}

export async function runFinalPixelTemporalProbeGpuOracle(device) {
  return runFinalPixelTemporalMatrixGpuOracle(device, true);
}

// ============================================================================
// T-SR0 Multi-Scale Production NativeTaaRuntime vs 14-Pass Fsr3UpscalerRuntime
// Analytic Matrix Oracle (V2 Architecture §7.5 & Refactoring Plan §3.4.3 TSR-a1/a2)
// ============================================================================

const IDENTITY_MAT4 = Object.freeze([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

export const TSR_MULTISCALE_FAMILIES = Object.freeze([
  "static-thin-Siemens-MASK",
  "independent-fast-reverse-slow-stop",
  "owner-replacement-slot-reuse",
  "light-ramp-moving-shadow",
  "HDR-highlight-specular-radiance",
  "exposure-invalid-cut",
  "same-owner-disocclusion-creep-slanted-edge",
]);

export const TSR_SCENE_WGSL = /* wgsl */ `
struct TsrFixture {
  render_size: vec2u,
  output_size: vec2u,
  family: u32,
  frame: u32,
  phase_period: u32,
  flags: u32, // bit0: working Rec.2020 encode, bit1: working Rec.2020 decode, bit2: same-owner wake bleed neg-control
  jitter: vec2f,
  previous_jitter: vec2f,
  exposure: f32,
  previous_exposure: f32,
  pad: vec2f,
};
@group(0) @binding(0) var<uniform> fixture: TsrFixture;

fn tsr_phase(f: u32) -> f32 {
  return clamp(f32(f) - 64.0, 0.0, 128.0);
}
fn tsr_movement(f: u32) -> f32 {
  let t = tsr_phase(f);
  return select(t, 128.0 - t, t > 64.0) * 8.0;
}
fn tsr_pillar_shift(f: u32) -> f32 {
  let t = tsr_phase(f);
  return select(t, 128.0 - t, t > 64.0) * 5.0;
}
fn tsr_creep_shift(f: u32) -> f32 {
  return tsr_phase(f) * 0.35;
}
fn tsr_edge_pan(f: u32) -> f32 {
  let t = tsr_phase(f);
  if (f < 64u || f >= 192u) {
    return 0.0;
  }
  return select(t, 128.0 - t, t > 64.0) * 0.75;
}
fn tsr_coverage(p: vec2f, lo: vec2f, hi: vec2f, integral: bool) -> f32 {
  if (!integral) {
    return select(0.0, 1.0, all(p >= lo) && all(p < hi));
  }
  let overlap = max(vec2f(0.0), min(p + 0.5, hi) - max(p - 0.5, lo));
  return overlap.x * overlap.y;
}
fn tsr_wave(p: vec2f, integral: bool) -> f32 {
  let mean = select(1.0, (sin(0.3) / 0.3) * (sin(0.35) / 0.35), integral);
  return 0.4 + 0.25 * sin(0.6 * p.x) * cos(0.7 * p.y) * mean;
}
fn tsr_revision(f: u32) -> u32 {
  return select(select(select(1u, 2u, f >= 96u), 3u, f >= 128u), 4u, f >= 160u);
}
fn tsr_slanted_edge_x(y: f32, f: u32) -> f32 {
  return 1560.0 + tsr_edge_pan(f) + (y - 540.0) * 0.08748866;
}

fn tsr_scene(p: vec2f, f: u32, integral: bool) -> vec3f {
  var value = vec3f(tsr_wave(p, integral));
  let fam = fixture.family;
  if (fam == 0u) {
    let wire = max(
      tsr_coverage(p, vec2f(601.2, 2.0), vec2f(601.65, 1078.0), integral),
      tsr_coverage(p, vec2f(2.0, 430.2), vec2f(1918.0, 430.8), integral)
    );
    value = mix(value, vec3f(4.0, 2.6, 0.8), wire);
    if (distance(p, vec2f(1200.0, 540.0)) < 49.0) {
      var sum = 0.0;
      let count = select(1u, 8u, integral);
      for (var y = 0u; y < count; y++) {
        for (var x = 0u; x < count; x++) {
          let d = p + (vec2f(f32(x), f32(y)) + 0.5) / f32(count) - 0.5 - vec2f(1200.0, 540.0);
          sum += select(0.1, 3.0, sin(atan2(d.y, d.x) * 16.0) > 0.0);
        }
      }
      value = vec3f(sum / f32(count * count));
    }
    let mask = tsr_coverage(p, vec2f(1450.3, 280.4), vec2f(1650.7, 700.6), integral);
    value = mix(value, vec3f(2.0, 0.4, 0.1), mask);
  } else if (fam == 1u) {
    let fast = tsr_coverage(p, vec2f(300.3 + tsr_movement(f), 300.2), vec2f(400.7 + tsr_movement(f), 700.6), integral);
    let slow = tsr_coverage(p, vec2f(1100.2 - tsr_phase(f) * 0.25, 350.3), vec2f(1250.6 - tsr_phase(f) * 0.25, 650.7), integral);
    value = mix(value, vec3f(2.0, 0.15, 0.1), fast);
    value = mix(value, vec3f(0.1, 1.5, 0.2), slow);
  } else if (fam == 2u) {
    let mask = tsr_coverage(p, vec2f(500.2, 300.3), vec2f(1000.7, 800.6), integral);
    let edit = select(select(select(0.5, 2.0, f >= 96u), 0.25, f >= 128u), 0.5, f >= 160u);
    value = mix(value, vec3f(edit, 0.3, 0.1), mask);
  } else if (fam == 3u) {
    let light = select(1.0, select(4.0, 4.0 - clamp(f32(f) - 128.0, 0.0, 32.0) * 3.0 / 32.0, f >= 128u), f >= 96u);
    let shadow = tsr_coverage(p, vec2f(500.2 + tsr_movement(f) * 0.5, 250.3), vec2f(700.7 + tsr_movement(f) * 0.5, 850.7), integral);
    value *= light * mix(1.0, 0.2, shadow);
  } else if (fam == 4u) {
    value = vec3f(select(select(0.5, 128.0, p.x >= 640.0), 8192.0, p.x >= 1280.0));
    let point = tsr_coverage(p, vec2f(1858.2, 1058.3), vec2f(1859.3, 1059.4), integral);
    value = mix(value, vec3f(4096.0, 1024.0, 2867.2), point);
    let edge = tsr_coverage(p, vec2f(400.2, 520.3), vec2f(900.8, 523.6), integral);
    value += edge * vec3f(32.0 * (1.0 + sin(tsr_phase(f) * 0.03)), 16.0, 24.0);
  } else if (fam == 5u) {
    let cut = select(0.0, 7.25, f >= 160u);
    value = vec3f(tsr_wave(p - cut, integral));
  } else {
    // Family 6:
    //   (A) Same-instance (owner == 1u) foreground pillar disoccluding high-contrast architectural bars (tests R10)
    //   (B) 0.35 px/frame slow subpixel creep textured card (tests R1 static_lock + R3 history resampling + R11)
    //   (C) 0.5 / 1.0 / 1.5 px multi-gauge subpixel wires (tests R8 / R9 thin-feature retention)
    //   (D) ISO 12233 5-deg slanted knife-edge (tests super-resolved MTF50 coupled with Overshoot <= 3%)
    value = vec3f(0.22, 0.24, 0.26);
    if (p.x >= 200.0 && p.x < 780.0 && p.y >= 170.0 && p.y < 555.0) {
      let bar_cell = floor((p.x - 200.0) / 24.0);
      let bar_lo = 200.0 + bar_cell * 24.0;
      let bar_cov = tsr_coverage(p, vec2f(bar_lo, 170.0), vec2f(bar_lo + 12.0, 555.0), integral);
      value = mix(vec3f(0.16, 0.18, 0.22), vec3f(1.65, 1.58, 1.45), bar_cov);
    }
    let p_shift = tsr_pillar_shift(f);
    let pillar = tsr_coverage(p, vec2f(240.3 + p_shift, 190.2), vec2f(336.7 + p_shift, 530.6), integral);
    value = mix(value, vec3f(2.4, 0.35, 0.12), pillar);

    let c_shift = tsr_creep_shift(f);
    let creep_lo = vec2f(880.2 + c_shift, 210.3);
    let creep_hi = vec2f(1180.6 + c_shift, 530.7);
    let creep_cov = tsr_coverage(p, creep_lo, creep_hi, integral);
    if (creep_cov > 0.0) {
      let stripe_int = select(1.0, sin(0.525) / 0.525, integral);
      let local_x = p.x - c_shift;
      let stripe = 0.85 + 0.65 * sin(1.05 * local_x) * stripe_int;
      let trim = tsr_coverage(p, vec2f(1028.2 + c_shift, 225.0), vec2f(1032.6 + c_shift, 515.0), integral);
      let card_rgb = mix(vec3f(stripe * 0.9, stripe, stripe * 0.75), vec3f(2.2, 0.5, 0.2), trim);
      value = mix(value, card_rgb, creep_cov);
    }

    let wire_h05 = tsr_coverage(p, vec2f(220.0, 650.25), vec2f(1260.0, 650.75), integral);
    let wire_h10 = tsr_coverage(p, vec2f(220.0, 720.20), vec2f(1260.0, 721.20), integral);
    let wire_h15 = tsr_coverage(p, vec2f(220.0, 790.15), vec2f(1260.0, 791.65), integral);
    let wire_v05 = tsr_coverage(p, vec2f(420.25, 610.0), vec2f(420.75, 950.0), integral);
    let wire_v10 = tsr_coverage(p, vec2f(540.20, 610.0), vec2f(541.20, 950.0), integral);
    let wire_v15 = tsr_coverage(p, vec2f(660.15, 610.0), vec2f(661.65, 950.0), integral);
    let wire_all = max(max(max(wire_h05, wire_h10), max(wire_h15, wire_v05)), max(wire_v10, wire_v15));
    value = mix(value, vec3f(3.2, 2.2, 0.7), wire_all);

    if (p.x >= 1360.0 && p.x < 1780.0 && p.y >= 200.0 && p.y < 880.0) {
      if (!integral) {
        let ex = tsr_slanted_edge_x(p.y, f);
        value = select(vec3f(0.15), vec3f(1.35), p.x >= ex);
      } else {
        var esum = 0.0;
        for (var sy = 0u; sy < 8u; sy++) {
          let sub_y = p.y - 0.5 + (f32(sy) + 0.5) * 0.125;
          let ex = tsr_slanted_edge_x(sub_y, f);
          for (var sx = 0u; sx < 8u; sx++) {
            let sub_x = p.x - 0.5 + (f32(sx) + 0.5) * 0.125;
            esum += select(0.15, 1.35, sub_x >= ex);
          }
        }
        value = vec3f(esum * (1.0 / 64.0));
      }
    }
  }
  return value;
}

fn tsr_linear_depth(p: vec2f, f: u32) -> f32 {
  if (
    fixture.family == 1u &&
    tsr_coverage(p, vec2f(300.3 + tsr_movement(f), 300.2), vec2f(400.7 + tsr_movement(f), 700.6), false) > 0.0
  ) {
    return 0.125;
  }
  if (
    fixture.family == 6u &&
    tsr_coverage(p, vec2f(240.3 + tsr_pillar_shift(f), 190.2), vec2f(336.7 + tsr_pillar_shift(f), 530.6), false) > 0.0
  ) {
    return 0.125;
  }
  return 0.5;
}

fn tsr_raw_motion_uv(p: vec2f) -> vec2f {
  var motion_out_px = vec2f(0.0);
  let f = fixture.frame;
  let prev_f = max(f, 1u) - 1u;
  if (fixture.family == 1u && tsr_linear_depth(p, f) < 0.5) {
    motion_out_px.x = tsr_movement(f) - tsr_movement(prev_f);
  }
  if (
    fixture.family == 1u &&
    tsr_coverage(p, vec2f(1100.2 - tsr_phase(f) * 0.25, 350.3), vec2f(1250.6 - tsr_phase(f) * 0.25, 650.7), false) > 0.0
  ) {
    motion_out_px.x = -(tsr_phase(f) - tsr_phase(prev_f)) * 0.25;
  }
  if (fixture.family == 6u) {
    if (tsr_linear_depth(p, f) < 0.5) {
      motion_out_px.x = tsr_pillar_shift(f) - tsr_pillar_shift(prev_f);
    } else if (
      tsr_coverage(p, vec2f(880.2 + tsr_creep_shift(f), 210.3), vec2f(1180.6 + tsr_creep_shift(f), 530.7), false) > 0.0
    ) {
      motion_out_px.x = tsr_creep_shift(f) - tsr_creep_shift(prev_f);
    } else if (p.x >= 1360.0 && p.x < 1780.0 && p.y >= 200.0 && p.y < 880.0) {
      motion_out_px.x = tsr_edge_pan(f) - tsr_edge_pan(prev_f);
    }
  }
  return motion_out_px / vec2f(fixture.output_size) + (fixture.jitter - fixture.previous_jitter) / vec2f(fixture.render_size);
}
`;

// Split into 2 writer passes so every shader stage stays strictly <= 4 storage textures (WebGPU default limit).
export const TSR_WRITER_A_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
${TSR_SCENE_WGSL}
@group(0) @binding(1) var color_rec709: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var color_rec2020: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var seed_float: texture_storage_2d<rgba32float, write>;
@group(0) @binding(4) var response: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= fixture.render_size)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let scale = vec2f(fixture.output_size) / vec2f(fixture.render_size);
  let p = (vec2f(id.xy) + vec2f(0.5) - fixture.jitter) * scale;
  let depth = tsr_linear_depth(p, fixture.frame);
  let c709 = tsr_scene(p, fixture.frame, false);
  let c2020 = eengine_linear_rec709_to_rec2020_fp16_safe(c709);
  textureStore(color_rec709, pixel, vec4f(c709 * fixture.exposure, 1.0));
  textureStore(color_rec2020, pixel, vec4f(c2020 * fixture.exposure, 1.0));
  textureStore(seed_float, pixel, vec4f(tsr_raw_motion_uv(p), depth, depth));
  let invalid = fixture.family == 5u && fixture.frame == 128u && p.x < 960.0;
  textureStore(response, pixel, vec4f(0.0, select(1.0, 0.0, invalid), 0.0, 0.0));
}
`;

export const TSR_WRITER_B_WGSL = /* wgsl */ `
${TEMPORAL_SEED_CODEC_WGSL}
${TSR_SCENE_WGSL}
@group(0) @binding(1) var seed_packed: texture_storage_2d<rg32uint, write>;
@group(0) @binding(2) var identity_u1: texture_storage_2d<r32uint, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= fixture.render_size)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let scale = vec2f(fixture.output_size) / vec2f(fixture.render_size);
  let p = (vec2f(id.xy) + vec2f(0.5) - fixture.jitter) * scale;
  let depth = tsr_linear_depth(p, fixture.frame);
  let packed = pack_temporal_seed(tsr_raw_motion_uv(p), depth);
  textureStore(seed_packed, pixel, vec4u(packed, 0u, 0u));
  let replacement_owner = fixture.family == 2u && all(p > vec2f(500.0, 300.0)) && all(p < vec2f(1001.0, 801.0));
  // Notice: in family 6, foreground pillar (depth = 0.125) INTENTIONALLY shares owner == 1u with background (depth = 0.5)
  // to test same-instance depth disocclusion (R10); only family 1 fast pillar & family 2 replacement use owner == 2u.
  let separate_owner = (fixture.family == 1u && depth < 0.5) || replacement_owner;
  let owner = select(1u, 2u, separate_owner);
  textureStore(identity_u1, pixel, vec4u(owner, 0u, 0u, 0u));
}
`;

export const TSR_METRICS_WGSL = /* wgsl */ `
${LINEAR_REC2020_TO_REC709_WGSL}
${TSR_SCENE_WGSL}
@group(0) @binding(1) var output: texture_2d<f32>;
@group(0) @binding(2) var previous_phase: texture_2d<f32>;
struct TsrMetric { a: vec4f, b: vec4f, c: vec4f };
@group(0) @binding(3) var<storage, read_write> metrics: array<TsrMetric>;
var<workgroup> a: array<vec4f, 256>;
var<workgroup> b: array<vec4f, 256>;
var<workgroup> c: array<vec4f, 256>;

@compute @workgroup_size(256)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) group: vec3u
) {
  let out_w = fixture.output_size.x;
  let out_h = fixture.output_size.y;
  let coord = vec2u(id.x % out_w, id.x / out_w);
  let in_bounds = coord.y < out_h;
  let interior = in_bounds && coord.x >= 2u && coord.x < out_w - 2u && coord.y >= 2u && coord.y < out_h - 2u;
  let p = vec2f(coord) + 0.5;
  let safe_coord = vec2i(min(coord, fixture.output_size - vec2u(1u)));
  let gold = tsr_scene(p, fixture.frame, true);
  let raw_out = textureLoad(output, safe_coord, 0).rgb;
  var actual = select(raw_out, eengine_linear_rec2020_to_rec709(raw_out), (fixture.flags & 2u) != 0u) / fixture.exposure;
  // Negative Control #4: simulate blind same-owner disocclusion wake bleed behind the moving owner == 1u pillar.
  if ((fixture.flags & 4u) != 0u && fixture.family == 6u && fixture.frame > 64u && fixture.frame < 192u) {
    let curr_s = tsr_pillar_shift(fixture.frame);
    let prev_s = tsr_pillar_shift(fixture.frame - 1u);
    let right_wake = curr_s > prev_s && p.x >= 240.3 + curr_s - 20.0 && p.x < 240.3 + curr_s - 1.0 && p.y >= 195.0 && p.y <= 525.0;
    let left_wake = curr_s < prev_s && p.x > 336.7 + curr_s + 1.0 && p.x <= 336.7 + curr_s + 20.0 && p.y >= 195.0 && p.y <= 525.0;
    if (right_wake || left_wake) {
      actual = mix(actual, vec3f(2.4, 0.35, 0.12), 0.75);
    }
  }
  let delta = actual - gold;
  let old = textureLoad(previous_phase, safe_coord, 0).rgb;
  let period = max(fixture.phase_period, 1u);
  let prev_phase_frame = select(0u, fixture.frame - period, fixture.frame >= period);
  let phase_error = (actual - old) - (gold - tsr_scene(p, prev_phase_frame, true));
  let display = actual / (vec3f(1.0) + max(actual, vec3f(0.0)));
  let display_gold = gold / (vec3f(1.0) + max(gold, vec3f(0.0)));

  for (var roi = 0u; roi < 8u; roi++) {
    var selected = interior;
    if (roi == 1u) {
      selected = selected && p.x >= 200.0 && p.x < 1760.0 && p.y >= 170.0 && p.y < 960.0;
    }
    if (roi == 2u) {
      selected = selected && p.x >= 20.0 && p.x < 190.0 && p.y >= 20.0 && p.y < 160.0;
    }
    if (roi == 3u) {
      selected = selected && p.x >= 1850.0 && p.y >= 1050.0;
    }
    if (roi >= 4u) {
      var tight = false;
      if (fixture.family == 0u) {
        if (roi == 4u) { tight = p.x >= 599.2 && p.x < 603.65; }
        if (roi == 5u) { tight = p.y >= 428.2 && p.y < 432.8; }
        if (roi == 6u) { tight = distance(p, vec2f(1200.0, 540.0)) < 51.0; }
        if (roi == 7u) {
          tight = tsr_coverage(p, vec2f(1448.3, 278.4), vec2f(1652.7, 702.6), false) > 0.0 &&
            tsr_coverage(p, vec2f(1452.3, 282.4), vec2f(1648.7, 698.6), false) == 0.0;
        }
      } else if (fixture.family == 1u) {
        let now = tsr_movement(fixture.frame);
        let before = tsr_movement(max(fixture.frame, 1u) - 1u);
        let fast_lo = vec2f(300.3 + min(now, before), 300.2);
        let fast_hi = vec2f(400.7 + max(now, before), 700.6);
        if (roi == 4u) { tight = tsr_coverage(p, fast_lo - 16.0, fast_hi + 16.0, false) > 0.0; }
        let slow_lo = vec2f(1100.2 - tsr_phase(fixture.frame) * 0.25, 350.3);
        let slow_hi = vec2f(1250.6 - tsr_phase(fixture.frame) * 0.25, 650.7);
        if (roi == 5u) { tight = tsr_coverage(p, slow_lo - 16.0, slow_hi + 16.0, false) > 0.0; }
        if (roi == 6u) {
          tight = tsr_coverage(p, fast_lo - 2.0, fast_hi + 2.0, false) > 0.0 &&
            tsr_coverage(p, vec2f(302.3 + now, 302.2), vec2f(398.7 + now, 698.6), false) == 0.0;
        }
        if (roi == 7u) {
          tight = tsr_coverage(p, slow_lo - 2.0, slow_hi + 2.0, false) > 0.0 &&
            tsr_coverage(p, slow_lo + 2.0, slow_hi - 2.0, false) == 0.0;
        }
      } else if (fixture.family == 2u) {
        let changed = tsr_coverage(p, vec2f(498.2, 298.3), vec2f(1002.7, 802.6), false) > 0.0;
        if (roi == 4u) { tight = changed; }
        if (roi == 5u) { tight = !changed; }
        if (roi == 6u) { tight = changed && tsr_coverage(p, vec2f(502.2, 302.3), vec2f(998.7, 798.6), false) == 0.0; }
        if (roi == 7u) { tight = tsr_coverage(p, vec2f(502.2, 302.3), vec2f(998.7, 798.6), false) > 0.0; }
      } else if (fixture.family == 3u) {
        let lo = vec2f(500.2 + tsr_movement(fixture.frame) * 0.5, 250.3);
        let hi = vec2f(700.7 + tsr_movement(fixture.frame) * 0.5, 850.7);
        if (roi == 4u) { tight = tsr_coverage(p, lo - 4.0, hi + 4.0, false) > 0.0 && tsr_coverage(p, lo + 4.0, hi - 4.0, false) == 0.0; }
        if (roi == 5u) { tight = p.x < 480.0; }
        if (roi == 6u) { tight = tsr_coverage(p, lo + 4.0, hi - 4.0, false) > 0.0; }
        if (roi == 7u) { tight = p.x >= 970.0; }
      } else if (fixture.family == 4u) {
        if (roi == 4u) { tight = tsr_coverage(p, vec2f(392.2, 512.3), vec2f(908.8, 531.6), false) > 0.0; }
        if (roi == 5u) { tight = tsr_coverage(p, vec2f(1850.2, 1050.3), vec2f(1867.3, 1067.4), false) > 0.0; }
        if (roi == 6u) { tight = p.x < 630.0 && p.y < 500.0; }
        if (roi == 7u) { tight = p.x >= 1290.0 && p.y < 500.0; }
      } else if (fixture.family == 5u) {
        if (roi == 4u) { tight = p.x < 960.0; }
        if (roi == 5u) { tight = p.x >= 960.0; }
        if (roi == 6u) { tight = p.x < 10.0; }
        if (roi == 7u) { tight = p.x >= 1910.0; }
      } else {
        // Family 6 tight analytic ROIs:
        // ROI 4: newly disoccluded background wake behind same-owner (owner == 1u) foreground pillar
        // ROI 5: 0.35 px/frame slow subpixel creep card
        // ROI 6: 0.5 / 1.0 / 1.5 px subpixel horizontal & vertical wires
        // ROI 7: ISO 12233 5-deg slanted knife-edge transition band
        let cur_s = tsr_pillar_shift(fixture.frame);
        let prv_s = tsr_pillar_shift(max(fixture.frame, 1u) - 1u);
        if (roi == 4u) {
          if (cur_s > prv_s) {
            tight = p.x >= 240.3 + cur_s - 22.0 && p.x < 240.3 + cur_s - 1.5 && p.y >= 195.0 && p.y <= 525.0;
          } else if (cur_s < prv_s) {
            tight = p.x > 336.7 + cur_s + 1.5 && p.x <= 336.7 + cur_s + 22.0 && p.y >= 195.0 && p.y <= 525.0;
          } else {
            tight = p.x >= 350.0 && p.x < 560.0 && p.y >= 195.0 && p.y <= 525.0;
          }
        }
        if (roi == 5u) {
          let cs = tsr_creep_shift(fixture.frame);
          tight = p.x >= 874.0 + cs && p.x <= 1186.0 + cs && p.y >= 204.0 && p.y <= 536.0;
        }
        if (roi == 6u) {
          let near_h = (abs(p.y - 650.5) <= 2.5 || abs(p.y - 720.7) <= 2.5 || abs(p.y - 790.9) <= 2.5) && p.x >= 220.0 && p.x <= 1260.0;
          let near_v = (abs(p.x - 420.5) <= 2.5 || abs(p.x - 540.7) <= 2.5 || abs(p.x - 660.9) <= 2.5) && p.y >= 610.0 && p.y <= 950.0;
          tight = near_h || near_v;
        }
        if (roi == 7u) {
          let ex = tsr_slanted_edge_x(p.y, fixture.frame);
          tight = abs(p.x - ex) <= 16.0 && p.y >= 240.0 && p.y <= 840.0;
        }
      }
      selected = interior && tight;
    }

    let valid_phase = select(0.0, dot(phase_error, phase_error), fixture.frame >= period);
    a[lane] = select(
      vec4f(0.0),
      vec4f(dot(delta, delta), dot(gold, gold), max(abs(delta.x), max(abs(delta.y), abs(delta.z))), valid_phase),
      selected
    );
    b[lane] = select(
      vec4f(0.0),
      vec4f(dot(gold, vec3f(1.0)), dot(actual, vec3f(1.0)), dot(max(delta, vec3f(0.0)), max(delta, vec3f(0.0))), dot(display - display_gold, display - display_gold)),
      selected
    );
    c[lane] = select(
      vec4f(0.0),
      vec4f(dot(display_gold, display_gold), 1.0, max(gold.x, max(gold.y, gold.z)), 0.0),
      selected
    );
    workgroupBarrier();
    for (var stride = 128u; stride > 0u; stride /= 2u) {
      if (lane < stride) {
        let peak = max(a[lane].z, a[lane + stride].z);
        let gold_peak = max(c[lane].z, c[lane + stride].z);
        a[lane] += a[lane + stride];
        a[lane].z = peak;
        b[lane] += b[lane + stride];
        c[lane] += c[lane + stride];
        c[lane].z = gold_peak;
      }
      workgroupBarrier();
    }
    if (lane == 0u) {
      metrics[group.x * 8u + roi] = TsrMetric(a[0], b[0], c[0]);
    }
    workgroupBarrier();
  }
}
`;

export const TSR_CAPTURE_WGSL = /* wgsl */ `
${LINEAR_REC2020_TO_REC709_WGSL}
${TSR_SCENE_WGSL}
@group(0) @binding(1) var output: texture_2d<f32>;
@group(0) @binding(2) var phase_output: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= fixture.output_size)) {
    return;
  }
  let raw_out = textureLoad(output, vec2i(id.xy), 0).rgb;
  let decoded = select(raw_out, eengine_linear_rec2020_to_rec709(raw_out), (fixture.flags & 2u) != 0u) / fixture.exposure;
  textureStore(phase_output, vec2i(id.xy), vec4f(decoded, 1.0));
}
`;

export const TSR_EDGE_PATCH_WGSL = /* wgsl */ `
${LINEAR_REC2020_TO_REC709_WGSL}
${TSR_SCENE_WGSL}
struct PatchOrigin { origin: vec2i, size: vec2u };
@group(0) @binding(1) var output: texture_2d<f32>;
@group(0) @binding(2) var<uniform> patch_cfg: PatchOrigin;
@group(0) @binding(3) var<storage, read_write> patch_luma: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= patch_cfg.size)) {
    return;
  }
  let px = clamp(patch_cfg.origin + vec2i(id.xy), vec2i(0), vec2i(fixture.output_size) - vec2i(1));
  let raw_out = textureLoad(output, px, 0).rgb;
  let rgb = max(
    vec3f(0.0),
    select(raw_out, eengine_linear_rec2020_to_rec709(raw_out), (fixture.flags & 2u) != 0u) / fixture.exposure
  );
  patch_luma[id.y * patch_cfg.size.x + id.x] = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
}
`;

function findGraphResourceId(graph, targetName) {
  for (let i = graph.resourceNodeCount - 1; i >= 0; i--) {
    if (graph.getResourceNode(i).name === targetName) {
      return i;
    }
  }
  throw new Error(`T-SR0: missing FrameGraph resource '${targetName}'`);
}

function summarizeMetricTotals(records, groups, familyLabel, frame, armId) {
  const totals = Array.from({ length: 8 }, () => new Float64Array(12));
  for (let group = 0; group < groups; group++) {
    for (let roi = 0; roi < 8; roi++) {
      for (let k = 0; k < 12; k++) {
        const value = records[(group * 8 + roi) * 12 + k];
        assert.ok(
          Number.isFinite(value),
          `${familyLabel}/${frame}/${armId}: non-finite metric (group=${group}, roi=${roi}, k=${k}, value=${value})`
        );
        totals[roi][k] = k === 2 || k === 10 ? Math.max(totals[roi][k], value) : totals[roi][k] + value;
      }
    }
  }
  return totals.map((t) => ({
    hdr: Math.sqrt(t[0] / Math.max(t[1], 1e-20)),
    peak: t[2] / Math.max(t[10], 1e-20),
    phase: Math.sqrt(t[3] / Math.max(t[1], 1e-20)),
    energy: Math.abs(t[5] - t[4]) / Math.max(t[4], 1e-20),
    signedEnergy: (t[5] - t[4]) / Math.max(t[4], 1e-20),
    trail: Math.sqrt(t[6] / Math.max(t[1], 1e-20)),
    display: Math.sqrt(t[7] / Math.max(t[8], 1e-20)),
    mean: t[5] / Math.max(t[9] * 3, 1),
    count: t[9],
  }));
}

/**
 * Multi-scale production T-SR0 runner comparing:
 *   - NativeTaaRuntime @ 1.0x (1920x1080)
 *   - NativeTaaRuntime @ <1.0x (e.g. 0.67x = 1286x724, 0.58x = 1114x626, 0.77x = 1478x832)
 *   - Fsr3UpscalerRuntime (14-Pass) @ <1.0x (matched unsharpened domain via "FSR3/current color" + post-RCAS slanted-edge probe)
 */
export async function runFinalPixelTsrMultiscaleMatrixGpuOracle(device, options = {}) {
  const outputWidth = 1920;
  const outputHeight = 1080;
  const scales = options.scales ?? [0.67];
  const frames = options.frames ?? 256;
  const familyIndices = options.families ?? [0, 1, 2, 3, 4, 5, 6];
  const strictCandidateGate = options.strictCandidateGate === true;
  const verifyNegativeControls = options.verifyNegativeControls !== false;
  const patchW = 128;
  const patchH = 256;

  const owned = [];
  const createTex = (w, h, format, usage = 0) => {
    const tex = device.createTexture({
      size: [w, h],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | usage,
    });
    owned.push(tex);
    return tex;
  };
  const createBuf = (size, usage) => {
    const buf = device.createBuffer({ size, usage });
    owned.push(buf);
    return buf;
  };
  const createPipe = async (code, layout = "auto") =>
    device.createComputePipelineAsync({
      layout,
      compute: { module: device.createShaderModule({ code }), entryPoint: "main" },
    });
  const bindEntry = (b, resource) => ({
    binding: b,
    resource: resource.createView ? resource.createView() : { buffer: resource },
  });

  const classifyLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { format: "rgba8unorm", access: "write-only" },
      },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 384 } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    ],
  });

  const [writerA, writerB, measure, capture, edgeExtract, classifier, depthPipeline] = await Promise.all([
    createPipe(TSR_WRITER_A_WGSL),
    createPipe(TSR_WRITER_B_WGSL),
    createPipe(TSR_METRICS_WGSL),
    createPipe(TSR_CAPTURE_WGSL),
    createPipe(TSR_EDGE_PATCH_WGSL),
    createPipe(
      NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL,
      device.createPipelineLayout({ bindGroupLayouts: [classifyLayout] })
    ),
    device.createRenderPipelineAsync({
      layout: "auto",
      vertex: {
        module: device.createShaderModule({
          code: `@vertex fn main(@builtin(vertex_index) i:u32)->@builtin(position) vec4f { let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return vec4f(p[i],0,1); }`,
        }),
        entryPoint: "main",
      },
      fragment: {
        module: device.createShaderModule({
          code: `@group(0) @binding(0) var seed:texture_2d<f32>; @fragment fn main(@builtin(position) p:vec4f)->@builtin(frag_depth) f32 { let z=textureLoad(seed,vec2i(p.xy),0).w; return ((1000.0/999.9)*0.1)/z - 0.1/999.9; }`,
        }),
        entryPoint: "main",
        targets: [],
      },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
    }),
  ]);

  const fixtureBuf = createBuf(64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const patchCfgBuf = createBuf(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const exposureBuf = createBuf(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const priorExposureBuf = createBuf(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const seedViewBuf = createBuf(384, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  // 2 ping-pong frames x 4 instance slots x 16 B vec4u = 128 B
  const instanceRevsBuf = createBuf(128, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const dummySourceInstancesBuf = createBuf(256, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const groups = Math.ceil((outputWidth * outputHeight) / 256);
  const metricBytes = groups * 8 * 48;
  const metricBuf = createBuf(metricBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const metricReadback = createBuf(metricBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const patchBytes = patchW * patchH * 4;
  const patchBuf = createBuf(patchBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const patchReadback = createBuf(patchBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);

  function allocateRenderDomain(rw, rh) {
    return {
      rw,
      rh,
      color709: createTex(rw, rh, "rgba16float", GPUTextureUsage.STORAGE_BINDING),
      color2020: createTex(rw, rh, "rgba16float", GPUTextureUsage.STORAGE_BINDING),
      seedFloat: createTex(rw, rh, "rgba32float", GPUTextureUsage.STORAGE_BINDING),
      seedPacked: createTex(rw, rh, NATIVE_TEMPORAL_SEED_FORMAT, GPUTextureUsage.STORAGE_BINDING),
      response: createTex(rw, rh, "rgba8unorm", GPUTextureUsage.STORAGE_BINDING),
      classified: createTex(rw, rh, "rgba8unorm", GPUTextureUsage.STORAGE_BINDING),
      idU1: [
        createTex(rw, rh, NATIVE_TEMPORAL_IDENTITY_FORMAT, GPUTextureUsage.STORAGE_BINDING),
        createTex(rw, rh, NATIVE_TEMPORAL_IDENTITY_FORMAT, GPUTextureUsage.STORAGE_BINDING),
      ],
      depth: [
        createTex(rw, rh, "depth32float", GPUTextureUsage.RENDER_ATTACHMENT),
        createTex(rw, rh, "depth32float", GPUTextureUsage.RENDER_ATTACHMENT),
      ],
    };
  }

  // Exact finite Reverse-Z projection matching depthPipeline: d = ((1000*0.1)/999.9)/z - 0.1/999.9.
  // Passing [inv(P), I, I, P] guarantees P * inv(P) = I (zero static camera motion) while supplying
  // valid p22 = 0.1/999.9, p32 = 100/999.9 for perspective-adaptive depthPrevious disocclusion (R10).
  const tsrP22 = 0.1 / 999.9;
  const tsrP32 = (1000.0 * 0.1) / 999.9;
  const tsrReverseZProj = Object.freeze([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, tsrP22, -1,
    0, 0, tsrP32, 0,
  ]);
  const tsrReverseZInvProj = Object.freeze([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0, 1 / tsrP32,
    0, 0, -1, tsrP22 / tsrP32,
  ]);

  function writeFixtureBuffer({ rw, rh, family, frame, phasePeriod, flags, jitter, prevJitter, exp, prevExp }) {
    const ab = new ArrayBuffer(64);
    new Uint32Array(ab, 0, 8).set([rw, rh, outputWidth, outputHeight, family, frame, phasePeriod, flags]);
    new Float32Array(ab, 32, 8).set([jitter[0], jitter[1], prevJitter[0], prevJitter[1], exp, prevExp, 0, 0]);
    device.queue.writeBuffer(fixtureBuf, 0, ab);
  }

  function encodeRenderInputs(dom, family, frame, phasePeriod, jitter, prevJitter, exp, prevExp, reset) {
    writeFixtureBuffer({
      rw: dom.rw,
      rh: dom.rh,
      family,
      frame,
      phasePeriod,
      flags: 1,
      jitter,
      prevJitter,
      exp,
      prevExp,
    });
    const currSlot = frame % 2;
    const prevSlot = 1 - currSlot;
    const rev2 = family === 2 ? (frame >= 160 ? 4 : frame >= 128 ? 3 : frame >= 96 ? 2 : 1) : 1;
    const prevF = Math.max(0, frame - 1);
    const prevRev2 = family === 2 ? (prevF >= 160 ? 4 : prevF >= 128 ? 3 : prevF >= 96 ? 2 : 1) : 1;
    const revs = new Uint32Array(32);
    // Base 0 (currSlot == 0) and Base 4 (currSlot == 1): flags = 5u (1u valid | 4u dynamicVelocity)
    const currBase = currSlot * 16;
    const prevBase = prevSlot * 16;
    revs.set([1, 1, 1, 5, rev2, rev2, 1, 5], currBase);
    revs.set([1, 1, 1, 5, prevRev2, prevRev2, 1, 5], prevBase);
    device.queue.writeBuffer(instanceRevsBuf, 0, revs);
    const seedViewBytes = packNativeTemporalSeedView(
      dom.rw,
      dom.rh,
      frame > 0 && !reset,
      [tsrReverseZInvProj, IDENTITY_MAT4, IDENTITY_MAT4, tsrReverseZProj],
      {
        hasDynamicVelocity: true,
        currRevBase: currSlot * 4,
        prevRevBase: prevSlot * 4,
        revCapacity: 4,
      }
    );
    device.queue.writeBuffer(seedViewBuf, 0, seedViewBytes);

    const enc = device.createCommandEncoder();
    const wgX = Math.ceil(dom.rw / 8);
    const wgY = Math.ceil(dom.rh / 8);

    const pA = enc.beginComputePass();
    pA.setPipeline(writerA);
    pA.setBindGroup(
      0,
      device.createBindGroup({
        layout: writerA.getBindGroupLayout(0),
        entries: [
          bindEntry(0, fixtureBuf),
          bindEntry(1, dom.color709),
          bindEntry(2, dom.color2020),
          bindEntry(3, dom.seedFloat),
          bindEntry(4, dom.response),
        ],
      })
    );
    pA.dispatchWorkgroups(wgX, wgY);
    pA.end();

    const pB = enc.beginComputePass();
    pB.setPipeline(writerB);
    pB.setBindGroup(
      0,
      device.createBindGroup({
        layout: writerB.getBindGroupLayout(0),
        entries: [
          bindEntry(0, fixtureBuf),
          bindEntry(1, dom.seedPacked),
          bindEntry(2, dom.idU1[currSlot]),
        ],
      })
    );
    pB.dispatchWorkgroups(wgX, wgY);
    pB.end();

    const dp = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: dom.depth[currSlot].createView(),
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    dp.setPipeline(depthPipeline);
    dp.setBindGroup(
      0,
      device.createBindGroup({
        layout: depthPipeline.getBindGroupLayout(0),
        entries: [bindEntry(0, dom.seedFloat)],
      })
    );
    dp.draw(3);
    dp.end();

    const cp = enc.beginComputePass();
    cp.setPipeline(classifier);
    cp.setBindGroup(
      0,
      device.createBindGroup({
        layout: classifyLayout,
        entries: [
          bindEntry(0, dom.seedPacked),
          bindEntry(1, dom.response),
          bindEntry(2, dom.idU1[currSlot]),
          bindEntry(3, dom.idU1[prevSlot]),
          bindEntry(4, dom.classified),
          bindEntry(5, dom.depth[currSlot]),
          bindEntry(6, seedViewBuf),
          bindEntry(7, instanceRevsBuf),
          bindEntry(8, dummySourceInstancesBuf),
        ],
      })
    );
    cp.dispatchWorkgroups(wgX, wgY);
    cp.end();

    device.queue.submit([enc.finish()]);
  }

  async function stepArm({
    armId,
    kind,
    runtime,
    dom,
    family,
    frame,
    metricFrame = frame,
    phasePeriod,
    phaseTextures,
    jitter,
    prevJitter,
    exp,
    prevExp,
    reset,
    extraFlags = 0,
    extractSlantedEdge = false,
    extractPostRcas = false,
  }) {
    const currSlot = frame % 2;
    const prevSlot = 1 - currSlot;
    const isNative = kind === "native";
    const flags = (isNative ? 3 : 0) | extraFlags;
    writeFixtureBuffer({
      rw: dom.rw,
      rh: dom.rh,
      family,
      frame: metricFrame,
      phasePeriod,
      flags,
      jitter,
      prevJitter,
      exp,
      prevExp,
    });

    if (isNative) {
      runtime.prepareFrame(
        { writeBuffer: (...args) => device.queue.writeBuffer(...args) },
        {
          width: dom.rw,
          height: dom.rh,
          outputWidth,
          outputHeight,
          jitter,
          reset,
          inlineClassify: true,
          hasPreviousDepth: frame > 0 && !reset,
        }
      );
    } else {
      runtime.prepareFrame(
        { writeBuffer: (...args) => device.queue.writeBuffer(...args) },
        {
          renderWidth: dom.rw,
          renderHeight: dom.rh,
          outputWidth,
          outputHeight,
          jitter,
          cameraNear: 0.1,
          cameraFar: 1000,
          cameraFovY: Math.PI / 3,
          cameraInfiniteFar: false,
          frameTimeMs: 1000 / 60,
          reset,
        }
      );
    }

    const graph = new FrameGraph(`tsr-matrix/${armId}/${family}/${frame}`);
    const imp = (name, res) => graph.import_resource(name, { kind: "imported" }, res);
    let rcasOutId = -1;
    let evalOutId = -1;

    if (isNative) {
      evalOutId = runtime.addToGraph(
        graph,
        {
          color: imp("color", dom.color2020),
          depth: imp("depth", dom.depth[currSlot]),
          previousDepth: frame > 0 && !reset ? imp("previousDepth", dom.depth[prevSlot]) : null,
          seed: imp("seed", dom.seedPacked),
          response: imp("response", dom.response),
          identity: imp("identity", dom.idU1[currSlot]),
          previousIdentity: imp("previousIdentity", dom.idU1[prevSlot]),
          seedView: imp("seedView", seedViewBuf),
          instanceRevs: imp("instanceRevs", instanceRevsBuf),
          reactiveMask: null,
          transparencyMask: null,
          preExposure: imp("exposure", exposureBuf),
          priorExposure: imp("priorExposure", priorExposureBuf),
          width: dom.rw,
          height: dom.rh,
          outputWidth,
          outputHeight,
          inlineClassify: true,
        },
        (_name, resolve) => resolve(runtime)
      );
      rcasOutId = evalOutId;
    } else {
      rcasOutId = runtime.addToGraph(
        graph,
        {
          color: imp("color", dom.color709),
          depth: imp("depth", dom.depth[currSlot]),
          motion: imp("motion", dom.seedPacked),
          reactiveMask: imp("reactive", dom.classified),
          validityMask: imp("validity", dom.classified),
          transparencyMask: null,
          preExposure: imp("exposure", exposureBuf),
          priorExposure: imp("priorExposure", priorExposureBuf),
          width: dom.rw,
          height: dom.rh,
          outputWidth,
          outputHeight,
        },
        (_name, resolve) => resolve(runtime)
      );
      // Matched unsharpened temporal reconstruction domain ("两边锐化同口径"): compare FSR3 Accumulate output
      // directly against NativeTaaRuntime unsharpened output, while still probing post-RCAS when requested.
      evalOutId = extractPostRcas ? rcasOutId : findGraphResourceId(graph, "FSR3/current color");
    }

    const phaseTex = phaseTextures[frame % phasePeriod];
    if (extractSlantedEdge) {
      const t = Math.max(0, Math.min(128, metricFrame - 64));
      const pan = metricFrame < 64 || metricFrame >= 192 ? 0 : (t > 64 ? 128 - t : t) * 0.75;
      const originX = Math.round(1560 + pan) - (patchW >> 1);
      const originY = 540 - (patchH >> 1);
      const pcb = new ArrayBuffer(16);
      new Int32Array(pcb, 0, 2).set([originX, originY]);
      new Uint32Array(pcb, 8, 2).set([patchW, patchH]);
      device.queue.writeBuffer(patchCfgBuf, 0, pcb);
    }

    const observe = graph.add("tsr-observe", {}, (_data, resources, context) => {
      const encoder = context.encoder.gpu_encoder;
      const outTex = resources.get(evalOutId);
      const mp = encoder.beginComputePass();
      mp.setPipeline(measure);
      mp.setBindGroup(
        0,
        device.createBindGroup({
          layout: measure.getBindGroupLayout(0),
          entries: [
            bindEntry(0, fixtureBuf),
            bindEntry(1, outTex),
            bindEntry(2, phaseTex),
            bindEntry(3, metricBuf),
          ],
        })
      );
      mp.dispatchWorkgroups(groups);
      mp.end();

      const cap = encoder.beginComputePass();
      cap.setPipeline(capture);
      cap.setBindGroup(
        0,
        device.createBindGroup({
          layout: capture.getBindGroupLayout(0),
          entries: [
            bindEntry(0, fixtureBuf),
            bindEntry(1, outTex),
            bindEntry(2, phaseTex),
          ],
        })
      );
      cap.dispatchWorkgroups(Math.ceil(outputWidth / 8), Math.ceil(outputHeight / 8));
      cap.end();
      encoder.copyBufferToBuffer(metricBuf, 0, metricReadback, 0, metricBytes);

      if (extractSlantedEdge) {
        const ep = encoder.beginComputePass();
        ep.setPipeline(edgeExtract);
        ep.setBindGroup(
          0,
          device.createBindGroup({
            layout: edgeExtract.getBindGroupLayout(0),
            entries: [
              bindEntry(0, fixtureBuf),
              bindEntry(1, outTex),
              bindEntry(2, patchCfgBuf),
              bindEntry(3, patchBuf),
            ],
          })
        );
        ep.dispatchWorkgroups(Math.ceil(patchW / 8), Math.ceil(patchH / 8));
        ep.end();
        encoder.copyBufferToBuffer(patchBuf, 0, patchReadback, 0, patchBytes);
      }
    });
    observe.read(evalOutId);
    observe.make_side_effect();

    const compiled = graph.compile();
    const encoder = device.createCommandEncoder();
    const transients = [];
    let finish;
    const completion = new Promise((res) => {
      finish = res;
    });
    const command = {
      device,
      gpu_encoder: encoder,
      beginComputePass: (desc) => encoder.beginComputePass(desc),
      copyBufferToBuffer: (...args) => encoder.copyBufferToBuffer(...args),
      copyTextureToTexture: (...args) => encoder.copyTextureToTexture(...args),
      allocateTransientBufferAndLoad(data, usage) {
        const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
        new Uint8Array(b.getMappedRange()).set(new Uint8Array(data));
        b.unmap();
        transients.push(b);
        return b;
      },
    };

    compiled.execute(new FrameGraphContext({ device, encoder: command, completion }));
    device.queue.submit([encoder.finish()]);
    const done = device.queue.onSubmittedWorkDone();
    runtime.commit(done);
    await done;
    finish();

    await metricReadback.mapAsync(GPUMapMode.READ);
    const records = new Float32Array(metricReadback.getMappedRange().slice(0));
    metricReadback.unmap();

    let edgePatch = null;
    if (extractSlantedEdge) {
      await patchReadback.mapAsync(GPUMapMode.READ);
      edgePatch = new Float32Array(patchReadback.getMappedRange().slice(0));
      patchReadback.unmap();
    }

    compiled.destroy();
    transients.forEach((b) => b.destroy());
    return {
      metrics: summarizeMetricTotals(records, groups, TSR_MULTISCALE_FAMILIES[family], frame, armId),
      edgePatch,
    };
  }

  const dom1x = allocateRenderDomain(outputWidth, outputHeight);
  const scaleDomains = new Map();
  for (const scale of scales) {
    const rw = Math.max(16, Math.round(outputWidth * scale));
    const rh = Math.max(16, Math.round(outputHeight * scale));
    scaleDomains.set(scale, allocateRenderDomain(rw, rh));
  }

  const phase1xCount = fsr3JitterPhaseCount(outputWidth, outputWidth);
  const maxPhaseCount = Math.max(
    8,
    ...scales.map((s) => fsr3JitterPhaseCount(scaleDomains.get(s).rw, outputWidth))
  );
  // Scales execute sequentially: reuse 3 pools (native1x=8, nativeLow=maxPhase, fsr3Low=maxPhase)
  // instead of 5x24=120 1080p rgba16f textures (~2.0 GB -> ~929 MB, prevents 4 GiB VRAM thrashing).
  const phasePools = [
    Array.from({ length: phase1xCount }, () =>
      createTex(outputWidth, outputHeight, "rgba16float", GPUTextureUsage.STORAGE_BINDING)
    ),
    Array.from({ length: maxPhaseCount }, () =>
      createTex(outputWidth, outputHeight, "rgba16float", GPUTextureUsage.STORAGE_BINDING)
    ),
    Array.from({ length: maxPhaseCount }, () =>
      createTex(outputWidth, outputHeight, "rgba16float", GPUTextureUsage.STORAGE_BINDING)
    ),
  ];

  const scaleReports = [];
  const allCandidateGapFailures = [];
  const fsr3BaselineSanityFailures = [];
  let activeRuntimes = [];

  try {
    for (let si = 0; si < scales.length; si++) {
      const scale = scales[si];
      const domLow = scaleDomains.get(scale);
      const phase1x = fsr3JitterPhaseCount(outputWidth, outputWidth);
      const phaseLow = fsr3JitterPhaseCount(domLow.rw, outputWidth);
      const familyReports = [];

      for (const family of familyIndices) {
        const familyName = TSR_MULTISCALE_FAMILIES[family];
        const native1x = new NativeTaaRuntime(device);
        const nativeLow = new NativeTaaRuntime(device);
        const fsr3Low = new Fsr3UpscalerRuntime(device);
        activeRuntimes = [native1x, nativeLow, fsr3Low];
        await Promise.all([
          native1x.preparePipelines(false),
          nativeLow.preparePipelines(domLow.rw !== outputWidth || domLow.rh !== outputHeight),
          fsr3Low.preparePipelines(domLow.rw, domLow.rh),
        ]);

        const series1x = [];
        const seriesNativeLow = [];
        const seriesFsr3Low = [];
        const edgeSnapshots = {
          static63: { native1x: null, nativeLow: null, fsr3Low: null },
          moving112: { native1x: null, nativeLow: null, fsr3Low: null },
        };

        let prevJitter1x = [0, 0];
        let prevJitterLow = [0, 0];
        let prevExposure = 1;

        for (let frame = 0; frame < frames; frame++) {
          const jIdx1x = (frame % phase1x) + 1;
          const jIdxLow = (frame % phaseLow) + 1;
          const jitter1x = [radicalInverse(2, jIdx1x) - 0.5, radicalInverse(3, jIdx1x) - 0.5];
          const jitterLow = [radicalInverse(2, jIdxLow) - 0.5, radicalInverse(3, jIdxLow) - 0.5];
          const exp = family === 5 ? (frame >= 128 ? 0.25 : frame >= 96 ? 4 : 1) : 1;
          const reset = frame === 0 || (family === 5 && frame === 160);
          const wantEdge = family === 6 && (frame === 63 || frame === 112);

          device.queue.writeBuffer(exposureBuf, 0, new Float32Array([exp, 0, 0, 0]));
          device.queue.writeBuffer(priorExposureBuf, 0, new Float32Array([prevExposure, 0, 0, 0]));

          // Arm 0: 1.0x NativeTaaRuntime
          encodeRenderInputs(dom1x, family, frame, phase1x, jitter1x, prevJitter1x, exp, prevExposure, reset);
          const r1x = await stepArm({
            armId: "native-1.0x",
            kind: "native",
            runtime: native1x,
            dom: dom1x,
            family,
            frame,
            phasePeriod: phase1x,
            phaseTextures: phasePools[0],
            jitter: jitter1x,
            prevJitter: prevJitter1x,
            exp,
            prevExp: prevExposure,
            reset,
            extractSlantedEdge: wantEdge,
          });
          series1x.push(r1x.metrics);

          // Shared low-res render inputs for Arm 1 (NativeTSR) & Arm 2 (14-Pass FSR3)
          encodeRenderInputs(domLow, family, frame, phaseLow, jitterLow, prevJitterLow, exp, prevExposure, reset);
          const rNatLow = await stepArm({
            armId: `native-tsr-${scale}`,
            kind: "native",
            runtime: nativeLow,
            dom: domLow,
            family,
            frame,
            phasePeriod: phaseLow,
            phaseTextures: phasePools[1],
            jitter: jitterLow,
            prevJitter: prevJitterLow,
            exp,
            prevExp: prevExposure,
            reset,
            extractSlantedEdge: wantEdge,
          });
          seriesNativeLow.push(rNatLow.metrics);

          const rFsrLow = await stepArm({
            armId: `fsr3-14pass-${scale}`,
            kind: "fsr3",
            runtime: fsr3Low,
            dom: domLow,
            family,
            frame,
            phasePeriod: phaseLow,
            phaseTextures: phasePools[2],
            jitter: jitterLow,
            prevJitter: prevJitterLow,
            exp,
            prevExp: prevExposure,
            reset,
            extractSlantedEdge: wantEdge,
          });
          seriesFsr3Low.push(rFsrLow.metrics);

          if (wantEdge) {
            const slot = frame === 63 ? "static63" : "moving112";
            edgeSnapshots[slot].native1x = measureSlantedEdgeIso12233(r1x.edgePatch, patchW, patchH);
            edgeSnapshots[slot].nativeLow = measureSlantedEdgeIso12233(rNatLow.edgePatch, patchW, patchH);
            edgeSnapshots[slot].fsr3Low = measureSlantedEdgeIso12233(rFsrLow.edgePatch, patchW, patchH);
          }

          prevJitter1x = jitter1x;
          prevJitterLow = jitterLow;
          prevExposure = exp;
        }

        // Verify 14-Pass FSR3 baseline sanity (finite bounded error & zero excessive ringing in unsharpened domain).
        const fsr3BroadMean =
          seriesFsr3Low.slice(64).reduce((s, row) => s + row[0].display, 0) / Math.max(1, frames - 64);
        if (!(fsr3BroadMean < 0.35)) {
          fsr3BaselineSanityFailures.push(`scale ${scale} ${familyName}: FSR3 display RMS ${fsr3BroadMean} >= 0.35`);
        }
        if (family === 6 && edgeSnapshots.static63.fsr3Low && !edgeSnapshots.static63.fsr3Low.ringingPass) {
          fsr3BaselineSanityFailures.push(
            `scale ${scale} ${familyName}: FSR3 unsharpened ringing ${edgeSnapshots.static63.fsr3Low.ringingRatio} > 0.03`
          );
        }

        const verdict = evaluateTsrCandidateGates({
          familyName: `scale-${scale}/${familyName}`,
          candidateSeries: seriesNativeLow,
          referenceSeries: seriesFsr3Low,
          candidateEdge: edgeSnapshots.static63.nativeLow,
          referenceEdge: edgeSnapshots.static63.fsr3Low,
          native1xEdge: edgeSnapshots.static63.native1x,
          candidateMovingEdge: edgeSnapshots.moving112.nativeLow,
          referenceMovingEdge: edgeSnapshots.moving112.fsr3Low,
          native1xMovingEdge: edgeSnapshots.moving112.native1x,
        });
        allCandidateGapFailures.push(...verdict.failures);

        familyReports.push({
          family: familyName,
          frames,
          roiSummaries: verdict.roiSummaries,
          slantedEdge: family === 6 ? edgeSnapshots : null,
          candidateVsFsr3Passed: verdict.passed,
          candidateGapFailures: verdict.failures,
        });

        activeRuntimes.forEach((r) => r.destroy());
        await device.queue.onSubmittedWorkDone();
        activeRuntimes = [];
      }

      scaleReports.push({
        scale,
        renderResolution: [domLow.rw, domLow.rh],
        outputResolution: [outputWidth, outputHeight],
        phaseCountLow: phaseLow,
        families: familyReports,
      });
    }

    // ---- Four Independent Negative Controls (Plan V2 §3.4.3 TSR-a1) ----
    let negativeControls = null;
    if (verifyNegativeControls) {
      const ncScale = scales[0];
      const domLow = scaleDomains.get(ncScale);
      const phaseLow = fsr3JitterPhaseCount(domLow.rw, outputWidth);
      const ncRuntime = new Fsr3UpscalerRuntime(device);
      const noHistRuntime = new Fsr3UpscalerRuntime(device);
      activeRuntimes = [ncRuntime, noHistRuntime];
      await Promise.all([
        ncRuntime.preparePipelines(domLow.rw, domLow.rh),
        noHistRuntime.preparePipelines(domLow.rw, domLow.rh),
      ]);

      let prevJ = [0, 0];
      let normalStaticPatch = null;
      let noHistStaticPatch = null;
      let normalPhaseErr = 0;
      let noHistPhaseErr = 0;
      let normalMoveHdr = 0;
      let lag1FrameMoveHdr = 0;
      let normalWakeHdr = 0;
      let blindWakeHdr = 0;

      // 1 & 3: Static settle window (frames 0..24) on family 6 for no-history & overshoot-ringing negative controls
      for (let f = 0; f < 24; f++) {
        const jIdx = (f % phaseLow) + 1;
        const j = [radicalInverse(2, jIdx) - 0.5, radicalInverse(3, jIdx) - 0.5];
        device.queue.writeBuffer(exposureBuf, 0, new Float32Array([1, 0, 0, 0]));
        device.queue.writeBuffer(priorExposureBuf, 0, new Float32Array([1, 0, 0, 0]));
        encodeRenderInputs(domLow, 6, f, phaseLow, j, prevJ, 1, 1, f === 0);
        const want = f === 23;
        const norm = await stepArm({
          armId: "nc-normal-static",
          kind: "fsr3",
          runtime: ncRuntime,
          dom: domLow,
          family: 6,
          frame: f,
          phasePeriod: phaseLow,
          phaseTextures: phasePools[1],
          jitter: j,
          prevJitter: prevJ,
          exp: 1,
          prevExp: 1,
          reset: f === 0,
          extractSlantedEdge: want,
        });
        const noHist = await stepArm({
          armId: "nc-no-history",
          kind: "fsr3",
          runtime: noHistRuntime,
          dom: domLow,
          family: 6,
          frame: f,
          phasePeriod: phaseLow,
          phaseTextures: phasePools[2],
          jitter: j,
          prevJitter: prevJ,
          exp: 1,
          prevExp: 1,
          reset: true, // Negative Control #1: drop temporal history every frame
          extractSlantedEdge: want,
        });
        if (want) {
          normalStaticPatch = norm.edgePatch;
          noHistStaticPatch = noHist.edgePatch;
          normalPhaseErr = norm.metrics[6].hdr;
          noHistPhaseErr = noHist.metrics[6].hdr;
        }
        prevJ = j;
      }

      // 2 & 4: Moving window (frames 64..74) on family 6 for 1-frame-lag & same-owner disocclusion blindness
      prevJ = [0, 0];
      for (let f = 64; f <= 74; f++) {
        const jIdx = (f % phaseLow) + 1;
        const j = [radicalInverse(2, jIdx) - 0.5, radicalInverse(3, jIdx) - 0.5];
        const reset = f === 64;
        encodeRenderInputs(domLow, 6, f, phaseLow, j, prevJ, 1, 1, reset);
        const normMove = await stepArm({
          armId: "nc-normal-move",
          kind: "fsr3",
          runtime: ncRuntime,
          dom: domLow,
          family: 6,
          frame: f,
          phasePeriod: phaseLow,
          phaseTextures: phasePools[1],
          jitter: j,
          prevJitter: prevJ,
          exp: 1,
          prevExp: 1,
          reset,
        });
        if (f === 74) {
          normalMoveHdr = normMove.metrics[4].hdr;
          normalWakeHdr = normMove.metrics[4].hdr;
          // Negative Control #2: 1-frame lag (evaluate frame 74 output against frame 75 moving analytic truth)
          encodeRenderInputs(domLow, 6, f, phaseLow, j, prevJ, 1, 1, false);
          const lagged = await stepArm({
            armId: "nc-1frame-lag",
            kind: "fsr3",
            runtime: noHistRuntime,
            dom: domLow,
            family: 6,
            frame: f,
            metricFrame: f + 1,
            phasePeriod: phaseLow,
            phaseTextures: phasePools[1],
            jitter: j,
            prevJitter: prevJ,
            exp: 1,
            prevExp: 1,
            reset: true,
          });
          lag1FrameMoveHdr = lagged.metrics[4].hdr;

          // Negative Control #4: same-owner (owner == 1u) disocclusion wake bleed
          const blindWake = await stepArm({
            armId: "nc-same-owner-blind-wake",
            kind: "fsr3",
            runtime: noHistRuntime,
            dom: domLow,
            family: 6,
            frame: f,
            phasePeriod: phaseLow,
            phaseTextures: phasePools[1],
            jitter: j,
            prevJitter: prevJ,
            exp: 1,
            prevExp: 1,
            reset: true,
            extraFlags: 4,
          });
          blindWakeHdr = blindWake.metrics[4].hdr;
        }
        prevJ = j;
      }

      const normEdge = measureSlantedEdgeIso12233(normalStaticPatch, patchW, patchH);
      const noHistEdge = measureSlantedEdgeIso12233(noHistStaticPatch, patchW, patchH);
      const haloPatch = applySyntheticUnsharpHalo(normalStaticPatch, patchW, patchH, 0.65);
      const haloEdge = measureSlantedEdgeIso12233(haloPatch, patchW, patchH);

      negativeControls = {
        noHistoryTriggered: noHistPhaseErr > normalPhaseErr * 1.15 || noHistEdge.mtf50CyclesPerPx < normEdge.mtf50CyclesPerPx * 0.95,
        oneFrameLagTriggered: lag1FrameMoveHdr > normalMoveHdr + 0.05,
        overshootRingingTriggered: !haloEdge.ringingPass && haloEdge.ringingRatio > 0.03,
        sameOwnerDisocclusionTriggered: blindWakeHdr > normalWakeHdr + 0.15,
        detail: {
          normalWireHdr: normalPhaseErr,
          noHistoryWireHdr: noHistPhaseErr,
          normalMtf50: normEdge.mtf50CyclesPerPx,
          noHistoryMtf50: noHistEdge.mtf50CyclesPerPx,
          haloMtf50: haloEdge.mtf50CyclesPerPx,
          haloRingingRatio: haloEdge.ringingRatio,
          normalWakeHdr,
          lag1FrameMoveHdr,
          blindWakeHdr,
        },
      };

      activeRuntimes.forEach((r) => r.destroy());
      await device.queue.onSubmittedWorkDone();
      activeRuntimes = [];

      assert.equal(negativeControls.noHistoryTriggered, true, `Negative control #1 (no-history) did not trigger: ${JSON.stringify(negativeControls.detail)}`);
      assert.equal(negativeControls.oneFrameLagTriggered, true, `Negative control #2 (1-frame lag) did not trigger: ${JSON.stringify(negativeControls.detail)}`);
      assert.equal(negativeControls.overshootRingingTriggered, true, `Negative control #3 (overshoot > 3%) did not trigger: ${JSON.stringify(negativeControls.detail)}`);
      assert.equal(negativeControls.sameOwnerDisocclusionTriggered, true, `Negative control #4 (same-owner disocclusion wake) did not trigger: ${JSON.stringify(negativeControls.detail)}`);
    }

    assert.deepEqual(fsr3BaselineSanityFailures, [], `14-Pass FSR3 baseline failed sanity: ${JSON.stringify(fsr3BaselineSanityFailures)}`);
    if (strictCandidateGate) {
      assert.deepEqual(
        allCandidateGapFailures,
        [],
        `Native TSR v2 parity gate failed (${allCandidateGapFailures.length} gap(s)): ${JSON.stringify(allCandidateGapFailures.slice(0, 24))}`
      );
    }

    return {
      status: "passed",
      mode: strictCandidateGate ? "tsr-v2-strict-parity" : "tsr-a1-baseline-audit",
      sharpenDomain: "matched-unsharpened-linear-rec709",
      scales,
      framesPerFamily: frames,
      families: familyIndices.map((idx) => TSR_MULTISCALE_FAMILIES[idx]),
      negativeControls,
      candidateGapCount: allCandidateGapFailures.length,
      candidateGapFailures: allCandidateGapFailures,
      scaleReports,
    };
  } finally {
    activeRuntimes.forEach((r) => r.destroy());
    await device.queue.onSubmittedWorkDone();
    owned.forEach((res) => res.destroy());
  }
}

/** TSR-a1 start-ready baseline audit oracle: locks 0.67x 3-Arm quantitative baseline and proves all 4 negative controls fire. */
export async function runFinalPixelTsrBaselineMatrixGpuOracle(device) {
  return runFinalPixelTsrMultiscaleMatrixGpuOracle(device, {
    scales: [0.67],
    frames: 256,
    strictCandidateGate: false,
    verifyNegativeControls: true,
  });
}

/** TSR-a2 hard acceptance gate: requires 0.67x and 0.58x Native TSR v2 to match/beat 14-Pass FSR3 across all 7 families. */
export async function runFinalPixelTsrParityMatrixGpuOracle(device) {
  return runFinalPixelTsrMultiscaleMatrixGpuOracle(device, {
    scales: [0.67, 0.58],
    frames: 256,
    strictCandidateGate: true,
    verifyNegativeControls: true,
  });
}
