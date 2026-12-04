import assert from "node:assert/strict";
import {
  NATIVE_SURFACE_SETUP_WGSL,
  nativeSurfaceAttributeWgsl
} from "../../.test-dist/shaders/native/native_surface_frontend.js";
import { NATIVE_GEOMETRY_INPUTS_WGSL } from "../../.test-dist/shaders/native/native_geometry_inputs.js";
import { surfaceGeometryCompletionWgsl } from "../../.test-dist/shaders/surface_geometry_completion.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "../../.test-dist/shaders/native/native_resolved_position.js";
import { GPU_FRAME_INSTANCE_STRIDE } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { RESIDENT_CLUSTER_OFFSETS, RESIDENT_CLUSTER_WORDS } from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { mat4 } from "/__gpu-oracle/vendor/gl-matrix/esm/index.js";

export async function runNativeSurfaceFrontendGpu(device) {
  const kinds = new Set(Array.from({ length: 14 }, (_, index) => index + 1));
  const attributes = nativeSurfaceAttributeWgsl(kinds, kinds);
  const structs = attributes.slice(0, attributes.indexOf("fn native_surface_attributes"));
  const settings = `
struct Settings { camera_position_exposure: vec4f, view_matrix: mat4x4f, }
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(3) var<storage, read> product_bank_0: array<u32>;
@group(0) @binding(4) var<storage, read> product_bank_1: array<u32>;
@group(0) @binding(5) var<storage, read> product_bank_2: array<u32>;
@group(0) @binding(6) var<storage, read> product_bank_3: array<u32>;
@group(0) @binding(7) var<storage, read> inputs: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> output: array<vec4f>;
`;
  const stores = [];
  let word = 0;
  for (const point of ["center", "x", "y"])
    for (const kind of kinds) {
      stores.push(`  output[id.x * 45u + ${word++}u] = result.${point}.input_${kind};`);
    }
  const entry = (reference) => `
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u) {
  if (id.x >= arrayLength(&inputs)) { return; }
  let input = inputs[id.x];
  let instance = frame_instances[input.x];
  let decoded = eengine_visibility_key_decode(vec2u(input.x, 1u | (input.y << 24u)));
  let work = geometry_resolve_work(decoded, instance);
  let setup = ${reference ? "geometry_complete_resolved(decoded, work, instance)" : "native_geometry_setup_slot(decoded, work)"};
  let interpolation = winner_interpolate(setup.coefficients, vec2f(input.zw) + vec2f(0.5), vec2f(127.0, 65.0));
  ${
    reference
      ? `var result: NativeSurfaceAttributes;
${["center", "x", "y"]
  .flatMap((point) =>
    [...kinds].map(
      (kind) => `  result.${point}.input_${kind} = native_geometry_input(setup,
    interpolation.weights${point === "center" ? "" : point === "x" ? " + interpolation.dx" : " + interpolation.dy"}, ${kind}u);`
    )
  )
  .join("\n")}`
      : "let result = native_surface_attributes(setup, input.x, interpolation);"
  }
${stores.join("\n")}
  output[id.x * 45u + 42u] = vec4f(interpolation.weights, f32(interpolation.flags));
  output[id.x * 45u + 43u] = setup.world_plane;
  output[id.x * 45u + 44u] = vec4f(primary_surface_position(setup.world_plane, mat4x4f(
    vec4f(1,0,0,0),vec4f(0,1,0,0),vec4f(0,0,1,0),vec4f(0,0,0,1)),
    input.zw, vec2u(127,65), setup.position.p0,setup.position.p1,setup.position.p2,setup.coefficients),0.0);
}`;
  const actualCode = `${NATIVE_SURFACE_SETUP_WGSL}\n${settings}\n${PRIMARY_SURFACE_POSITION_WGSL}\n${attributes}\n${entry(false)}`;
  const expectedCode = `${surfaceGeometryCompletionWgsl()}\nconst geometry_needs:u32 = 32766u;\n${settings}\n${PRIMARY_SURFACE_POSITION_WGSL}\n${NATIVE_GEOMETRY_INPUTS_WGSL}\n${structs}\n${entry(true)}`;
  const program = async (code) =>
    device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code }), entryPoint: "main" }
    });
  const actualProgram = await program(actualCode),
    expectedProgram = await program(expectedCode);
  const resources = [];
  const buffer = (size, usage, data) => {
    const value = device.createBuffer({ size, usage });
    resources.push(value);
    if (data) device.queue.writeBuffer(value, 0, data);
    return value;
  };
  const storage = (size, data) =>
    buffer(size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, data);
  const vertexWords = new Uint32Array(256);
  const vertexU16 = new Uint16Array(vertexWords.buffer);
  const positions = [
    [-0.7, -0.5, 0.2],
    [0.8, -0.4, 0.4],
    [-0.1, 0.9, -0.2]
  ];
  // Geometry ABI V5 SoA vertex layout (n=3, mask=63, tangentSignEncoding=1, stride=26):
  // xy[0..11], normal[12..23], tangent[24..35], uv0[36..47], uv1[48..59], color[60..71], z[72..77], sign[78].
  const positionStepLog2 = -12;
  const positionScale = 2 ** -positionStepLog2;
  const positionOrigin = -4096;
  for (let corner = 0; corner < 3; corner++) {
    vertexU16[corner * 2] = Math.round(positions[corner][0] * positionScale) - positionOrigin;
    vertexU16[corner * 2 + 1] = Math.round(positions[corner][1] * positionScale) - positionOrigin;
    vertexU16[36 + corner] = Math.round(positions[corner][2] * positionScale) - positionOrigin;
  }
  vertexWords.set([0, 0x20001000, 0xefff1000], 3);
  vertexWords.set([0x10001000, 0xefff2000, 0x1000efff], 6);
  vertexWords.set([0x38003400, 0x3c003800, 0x34003c00], 9);
  vertexWords.set([0x38003c00, 0x34003800, 0x3c003400], 12);
  vertexWords.set([0xff203040, 0x8000ff60, 0x20ff8030], 15);
  new Uint8Array(vertexWords.buffer).set([2], 78);
  new Uint8Array(vertexWords.buffer).set([0, 1, 2, 0, 2, 1], 104);
  const heap = new Uint32Array(RESIDENT_CLUSTER_WORDS * 2);
  heap[0] = 2;
  heap.set([0, 0, 104, 3 | (2 << 8), 63 | (1 << 6)], RESIDENT_CLUSTER_WORDS);
  heap[RESIDENT_CLUSTER_WORDS + RESIDENT_CLUSTER_OFFSETS.positionOrigin] = positionOrigin >>> 0;
  heap[RESIDENT_CLUSTER_WORDS + RESIDENT_CLUSTER_OFFSETS.positionOrigin + 1] = positionOrigin >>> 0;
  heap[RESIDENT_CLUSTER_WORDS + RESIDENT_CLUSTER_OFFSETS.positionOrigin + 2] = positionOrigin >>> 0;
  heap[RESIDENT_CLUSTER_WORDS + RESIDENT_CLUSTER_OFFSETS.positionStep] = positionStepLog2 >>> 0;
  const cross = (left, right) => [left[1]*right[2]-left[2]*right[1], left[2]*right[0]-left[0]*right[2], left[0]*right[1]-left[1]*right[0]];
  const dot = (left, right) => left.reduce((sum, value, axis) => sum+value*right[axis],0);
  const instances = new ArrayBuffer(GPU_FRAME_INSTANCE_STRIDE * 4),
    floats = new Float32Array(instances),
    words = new Uint32Array(instances);
  for (let index = 0; index < 4; index++) {
    const at = index * GPU_FRAME_INSTANCE_STRIDE / 4,
      mirror = index === 1 ? -1 : 1;
    words[at + 2] = 16;
    floats.set([mirror, 0.1, 0, 0.2, 0, 1.3, 0.2, -0.1, 0.1, 0, 0.8, 0.3], at + 16);
    floats.set(
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, index === 2 ? 0.5 : 0, index === 3 ? -0.3 : 0, 0, 1],
      at + 44
    );
    if (index === 2) {
      floats[at + 47] = 1;
      floats[at + 59] = 0.7;
    }
    if (index === 3) {
      floats[at + 47] = -1;
      floats[at + 59] = -0.1;
    }
    const model = mat4.fromValues(mirror,0.1,0,0, 0,1.3,0.2,0, 0.1,0,0.8,0, 0.2,-0.1,0.3,1);
    const cofactor0 = cross(Array.from(model.subarray(4,7)),Array.from(model.subarray(8,11)));
    const cofactor1 = cross(Array.from(model.subarray(8,11)),Array.from(model.subarray(0,3)));
    const cofactor2 = cross(Array.from(model.subarray(0,3)),Array.from(model.subarray(4,7)));
    floats.set([...cofactor0,dot(Array.from(model.subarray(0,3)),cofactor0),...cofactor1], at + 60);
    words[at + 67] = 7;
    floats.set([...cofactor2, 0], at + 68);
  }
  const cases = [];
  for (let instance = 0; instance < 4; instance++)
    for (let primitive = 0; primitive < 2; primitive++)
      for (const pixel of [
        [0, 0],
        [63, 32],
        [126, 64]
      ])
        cases.push(instance, primitive, ...pixel);
  const input = new Uint32Array(cases),
    count = input.length / 4;
  const uniform = new Float32Array([2, -1, 4, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.1, 0.2, 0.3, 1]);
  const common = [
    buffer(uniform.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, uniform),
    storage(instances.byteLength, instances),
    storage(heap.byteLength, heap),
    storage(vertexWords.byteLength, vertexWords),
    storage(16),
    storage(16),
    storage(16),
    storage(input.byteLength, input)
  ];
  try {
    const encoder = device.createCommandEncoder(),
      reads = [];
    for (const pipeline of [actualProgram, expectedProgram]) {
      const output = storage(count * 45 * 16),
        read = buffer(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [...common, output].map((value, binding) => ({ binding, resource: { buffer: value } }))
        })
      );
      pass.dispatchWorkgroups(Math.ceil(count / 64));
      pass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
      reads.push(read);
    }
    device.queue.submit([encoder.finish()]);
    for (const read of reads) await read.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(reads[0].getMappedRange()),
      expected = new Float32Array(reads[1].getMappedRange());
    let maximumError = 0;
    for (let index = 0; index < actual.length; index++) {
      assert.ok(Number.isFinite(actual[index]) && Number.isFinite(expected[index]), `finite ${index}`);
      const error = Math.abs(actual[index] - expected[index]);
      maximumError = Math.max(maximumError, error);
      assert.ok(
        error <= Math.max(2e-6, Math.abs(expected[index]) * 2e-6),
        `attribute ${index}: ${actual[index]} expected ${expected[index]}`
      );
    }
    const scalarChecks = actual.length;
    reads.forEach((read) => read.unmap());
    return {
      passed: true,
      cases: count,
      scalarChecks,
      maximumError,
      reference: "unchanged complete geometry/CXY shader"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    resources.forEach((value) => value.destroy());
  }
}
