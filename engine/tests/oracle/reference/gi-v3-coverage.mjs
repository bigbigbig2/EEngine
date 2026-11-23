import assert from "node:assert/strict";
import { GI_VOXEL_SCAN_WGSL, GI_VOXEL_TRIANGLE_SCAN_WGSL } from "../../../.test-dist/shaders/gi_voxel_build.js";

// Independent double precision separating-axis theorem (closed boxes). This does not
// use the donor projection, row clipping, plane spread or production polygon clipper.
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

/** Area of triangle ∩ closed box [low, low + 1]^3 by double precision polygon clipping. */
export function overlapArea(triangle, low) {
  let polygon = triangle.map((p) => [...p]);
  for (let axis = 0; axis < 3; axis++) {
    for (const [bound, keep] of [[low[axis], (v) => v >= low[axis]], [low[axis] + 1, (v) => v <= low[axis] + 1]]) {
      const next = [];
      for (let i = 0; i < polygon.length; i++) {
        const p = polygon[i], q = polygon[(i + 1) % polygon.length];
        const pin = keep(p[axis]), qin = keep(q[axis]);
        if (pin) next.push(p);
        if (pin !== qin) {
          const t = (bound - p[axis]) / (q[axis] - p[axis]);
          next.push(p.map((v, k) => v + (q[k] - v) * t));
        }
      }
      polygon = next;
      if (polygon.length < 3) return 0;
    }
  }
  let area = 0;
  for (let i = 1; i + 1 < polygon.length; i++) {
    const u = polygon[i].map((v, k) => v - polygon[0][k]), w = polygon[i + 1].map((v, k) => v - polygon[0][k]);
    area += Math.hypot(u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]) / 2;
  }
  return area;
}

/**
 * Coverage contract of the scan (W6 S5): required where the overlap area is clearly
 * positive; a plane lying on a cell boundary along its normal axis belongs only to the
 * cell behind it (opposite the winding normal) and must not cover the cell in front;
 * a triangle of at least one voxel of area must not cover cells it only touches along
 * an edge or vertex. Returns "required", "forbidden" or "free" (tiny contacts of small
 * triangles, which the scan may or may not cover).
 */
export function coverageClass(triangle, low) {
  const [a, b, c] = triangle;
  const e1 = b.map((v, k) => v - a[k]), e2 = c.map((v, k) => v - a[k]);
  const face = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const triangleArea = Math.hypot(...face) / 2;
  const area = overlapArea(triangle, low);
  const contactOnly = triangleArea >= 1 && area < 1e-12 && triangleBox(triangle, low);
  for (let axis = 0; axis < 3; axis++) {
    if (a[axis] === b[axis] && b[axis] === c[axis] && Number.isInteger(a[axis])) {
      const onLow = a[axis] === low[axis], onHigh = a[axis] === low[axis] + 1;
      if (onLow || onHigh) {
        const behind = face[axis] > 0 ? onHigh : onLow;
        if (!behind) return area > 0 || contactOnly ? "forbidden" : "free";
        return area > 1e-3 * Math.min(triangleArea, 1) ? "required" : contactOnly ? "forbidden" : "free";
      }
    }
  }
  return area > 1e-3 * Math.min(triangleArea, 1) ? "required" : contactOnly ? "forbidden" : "free";
}

/**
 * Geometric coverage contract of the resolve (GI world V4 stage 2), independent of the
 * production clipper: the cell's triangle area (closed-box overlap of every triangle
 * that may cover it) and its facing bits (dominant axis and sign of each). A cell with
 * one facing bit is planar when the area is at most 1.5 x the winner plane's section
 * of the cell; coverage = area / section, else (box) 2 x area. The winner is the
 * smallest candidate of the scan, so one result per possible winner is returned;
 * both facing sets (required triangles only, or every non-forbidden one) are tried
 * because tiny "free" contacts may or may not be covered.
 */
export function geometricCoverage(triangles, low) {
  const sub = (a, b) => a.map((v, i) => v - b[i]);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
  const normalize = (a) => a.map((v) => v / Math.hypot(...a));
  const covering = [];
  let area = 0;
  let requiredFacing = 0;
  let anyFacing = 0;
  for (const triangle of triangles) {
    const kind = coverageClass(triangle, low);
    if (kind === "forbidden") continue;
    const overlap = overlapArea(triangle, low);
    if (kind === "free" && !(overlap > 0)) continue;
    area += overlap;
    const face = cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]));
    const magnitude = face.map(Math.abs);
    const w = magnitude[0] >= magnitude[1] && magnitude[0] >= magnitude[2] ? 0 : magnitude[1] >= magnitude[2] ? 1 : 2;
    const bit = 1 << (w * 2 + (face[w] > 0 ? 0 : 1));
    anyFacing |= bit;
    if (kind === "required") requiredFacing |= bit;
    covering.push({ triangle, face });
  }
  const popcount = (v) => v.toString(2).split("").filter((c) => c === "1").length;
  const centre = low.map((v) => v + 0.5);
  const results = [];
  for (const facing of new Set([requiredFacing, anyFacing])) {
    for (const { triangle, face } of covering) {
      const n = normalize(face);
      const offset = dot(n, sub(triangle[0], centre));
      let result = { planar: false, coverage: Math.min(1, 2 * area), area };
      if (popcount(facing) === 1 && Math.abs(offset) < 0.999) {
        const tangent = normalize(cross(n, Math.abs(n[0]) > 0.7 ? [0, 1, 0] : [1, 0, 0]));
        const bitangent = cross(n, tangent);
        const anchor = centre.map((v, i) => v + n[i] * offset);
        const big = [
          anchor.map((v, i) => v + 4 * tangent[i]),
          anchor.map((v, i) => v + 4 * (0.8660254 * bitangent[i] - 0.5 * tangent[i])),
          anchor.map((v, i) => v - 4 * (0.8660254 * bitangent[i] + 0.5 * tangent[i]))
        ];
        const section = overlapArea(big, low);
        if (section > 1e-4 && area <= 1.5 * section) {
          result = { planar: true, offset, coverage: Math.min(1, area / section), area, section };
        }
      }
      results.push(result);
    }
  }
  return results;
}

/**
 * Sub-cell contract of a box voxel (GI world V4 unit B): the 2x2x2 sub-cells (bit
 * x + 2y + 4z) that some required triangle clearly overlaps (closed half-box polygon
 * clip). The production mask comes from the clipped fragment's bounds, so it must
 * contain every one of them (a sub-cell a triangle crosses is never marked empty).
 */
export function requiredSubcells(triangles, low) {
  let mask = 0;
  for (const triangle of triangles) {
    if (coverageClass(triangle, low) !== "required") continue;
    const scaled = triangle.map((p) => p.map((v) => v * 2));
    for (let octant = 0; octant < 8; octant++) {
      const box = low.map((v, a) => v * 2 + ((octant >> a) & 1));
      if (overlapArea(scaled, box) > 1e-3) mask |= 1 << octant;
    }
  }
  return mask;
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
fn gi_cover_cell(cell: u32, candidate: u32, flags: u32, area: f32) {
  let coord = vec3f(f32(cell & 7u), f32((cell >> 3u) & 7u), f32(cell >> 6u));
  let fragment = voxel_fragment(current[0], current[1], current[2], coord);
  // Word 0: covered bit, plus the scan's sub-cell bits (8-15, GI world V4 unit B).
  output[candidate * 512u + cell] = vec4u(1u | (flags & 0xff00u), bitcast<vec2u>(fragment.bary), bitcast<u32>(fragment.area));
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
      covered = 0,
      forbidden = 0,
      partialSubcells = 0;
    frozen.forEach((triangle, ti) => {
      if (ti === 6) return; // exactly zero surface measure
      for (let cell = 0; cell < 512; cell++) {
        const low = [cell % 8, Math.floor(cell / 8) % 8, Math.floor(cell / 64)],
          at = (ti * 512 + cell) * 4;
        const expected = coverageClass(triangle, low);
        if (expected === "required") {
          checked++;
          assert.equal(result[at] & 1, 1, `coverage triangle=${ti} cell=${cell}`);
        } else if (expected === "forbidden") {
          forbidden++;
          assert.equal(result[at], 0, `boundary plane covers the cell in front triangle=${ti} cell=${cell}`);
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
          // Unit B: the marked sub-cells contain every sub-cell the triangle clearly crosses.
          const subcells = (result[at] >>> 8) & 255, required = requiredSubcells([triangle], low);
          assert.equal(subcells & required, required,
            `sub-cells ${subcells.toString(2)} miss required ${required.toString(2)} triangle=${ti} cell=${cell}`);
          if (subcells !== 255) partialSubcells++;
        }
      }
    });
    read.unmap();
    assert.ok(forbidden > 0, "the fixture has boundary planes with cells in front of them");
    assert.ok(partialSubcells > covered / 4, `fragments leave sub-cells empty (${partialSubcells} of ${covered})`);
    return { triangles: triangles.length, required: checked, forbiddenFront: forbidden, covered, partialSubcells };
  } finally {
    for (const buffer of buffers) buffer.destroy();
  }
}
