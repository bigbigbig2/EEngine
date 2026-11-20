import assert from "node:assert/strict";
import { GI_VOXEL_SCAN_WGSL, GI_VOXEL_TRIANGLE_SCAN_WGSL } from "../../../.test-dist/shaders/gi_voxel_build.js";

// Independent double precision separating-axis theorem. This does not use the
// donor projection, row clipping, plane spread or production polygon clipper.
export function triangleBox(triangle, low) {
  const sub = (a, b) => a.map((v, i) => v - b[i]);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
  const vertices = triangle.map((p) => p.map((v, i) => v - low[i] - 0.5));
  const edges = [sub(vertices[1], vertices[0]), sub(vertices[2], vertices[1]), sub(vertices[0], vertices[2])];
  const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1], cross(edges[0], edges[1])];
  for (const edge of edges) for (const basis of axes.slice(0, 3)) axes.push(cross(edge, basis));
  for (const axis of axes) {
    const radius = axis.reduce((s, v) => s + Math.abs(v) * 0.5, 0),
      projection = vertices.map((p) => dot(p, axis));
    if (Math.min(...projection) > radius + 1e-10 || Math.max(...projection) < -radius - 1e-10) return false;
  }
  return true;
}

export async function verifyGiV3Coverage(device) {
  const triangles = [
    [
      [-1000, 2.2, 3.1],
      [1000, 2.201, 3.2],
      [0.1, 2.202, 3.21]
    ],
    [
      [0, 0, 4],
      [8, 0, 4],
      [0, 8, 4]
    ],
    [
      [3, 0, 0],
      [3, 8, 0],
      [3, 0, 8]
    ],
    [
      [0, 3, 0],
      [8, 3, 0],
      [0, 3, 8]
    ],
    [
      [1, 1, 1],
      [7, 1.00001, 1],
      [4, 1.00002, 1]
    ],
    [
      [-1, -1, -1],
      [9, 9, 9],
      [8, 8.001, 8]
    ],
    [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0]
    ],
    [
      [-2, -2, 8],
      [10, -2, 8],
      [-2, 10, 8]
    ]
  ];
  let state = 0x7732;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state / 2 ** 32) * 12 - 2;
  };
  for (let i = 0; i < 64; i++)
    triangles.push(Array.from({ length: 3 }, () => [random(), random(), random()]));
  const input = new Float32Array(triangles.length * 12);
  triangles.forEach((triangle, i) => triangle.forEach((p, j) => input.set(p, i * 12 + j * 4)));
  // Freeze reference coordinates at exactly the f32 values received by GPU.
  const frozen = triangles.map((_, i) =>
    [0, 1, 2].map((j) => Array.from(input.subarray(i * 12 + j * 4, i * 12 + j * 4 + 3)))
  );
  // The production scan text with an independent cover hook. The hook records the
  // production polygon-clip representative so it can be checked against the cell.
  const module = device.createShaderModule({
    code: `${GI_VOXEL_SCAN_WGSL}
@group(0) @binding(0) var<storage,read> triangles:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> output:array<vec4u>;
var<private> current: array<vec3f, 3>;
fn gi_cover_cell(cell: u32, candidate: u32, flags: u32) {
  let coord = vec3f(f32(cell & 7u), f32((cell >> 3u) & 7u), f32(cell >> 6u));
  let fragment = voxel_fragment(current[0], current[1], current[2], coord);
  output[candidate * 512u + cell] = vec4u(1u, bitcast<vec2u>(fragment.bary), bitcast<u32>(fragment.area));
}
${GI_VOXEL_TRIANGLE_SCAN_WGSL}
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=arrayLength(&triangles)/3u) {return;}
  current[0] = triangles[id.x*3u].xyz;
  current[1] = triangles[id.x*3u+1u].xyz;
  current[2] = triangles[id.x*3u+2u].xyz;
  scan_triangle(current[0], current[1], current[2], id.x, 0u);
}`
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" }
  });
  const buffers = [];
  const allocate = (size, usage) => {
    const b = device.createBuffer({ size, usage });
    buffers.push(b);
    return b;
  };
  try {
    const src = allocate(input.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const dst = allocate(triangles.length * 512 * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const fault = allocate(16, GPUBufferUsage.STORAGE);
    const read = allocate(dst.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(src, 0, input);
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: src } },
        { binding: 1, resource: { buffer: dst } }
      ]
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(triangles.length);
    pass.end();
    encoder.copyBufferToBuffer(dst, 0, read, 0, dst.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(read.getMappedRange()),
      numbers = new Float32Array(result.buffer);
    let checked = 0,
      covered = 0;
    frozen.forEach((triangle, ti) => {
      if (ti === 6) return; // exactly zero surface measure
      for (let cell = 0; cell < 512; cell++) {
        const low = [cell % 8, Math.floor(cell / 8) % 8, Math.floor(cell / 64)],
          at = (ti * 512 + cell) * 4;
        const expected = triangleBox(triangle, low);
        if (expected) {
          checked++;
          assert.equal(result[at], 1, `SAT coverage triangle=${ti} cell=${cell}`);
        }
        if (result[at]) {
          covered++;
          const u = numbers[at + 1],
            v = numbers[at + 2];
          assert.ok(u >= -1e-6 && v >= -1e-6 && u + v <= 1.000001);
          const p = triangle[0].map(
            (a, axis) => a * (1 - u - v) + triangle[1][axis] * u + triangle[2][axis] * v
          );
          assert.ok(
            p.every((value, axis) => value >= low[axis] - 2e-4 && value <= low[axis] + 1.0002),
            `representative inside cell ${ti}/${cell}`
          );
        }
      }
    });
    read.unmap();
    return { triangles: triangles.length, satIntersections: checked, covered };
  } finally {
    for (const buffer of buffers) buffer.destroy();
  }
}
