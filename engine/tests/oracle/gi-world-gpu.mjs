// GI P2-3 real-GPU oracle: the GI world end to end on a real Web-cooked mesh SDF.
// GiWorld plans from a scene/Product stand-in (GpuScene CPU instance records), frames
// upload the atlas and compose the clipmap (coarsest level first, bounded per frame)
// until the world is ready. Checks:
//   - every row holds its brick; every composed voxel is a lower bound of the
//     analytic distance to the cube surfaces (the safety property of sphere tracing),
//     and near the surfaces within brixel accuracy of it;
//   - sphere traces through the composed world hit the cubes where they are;
//   - a window move recomposes exactly the rows that changed; an instance move
//     recomposes the rows it affects; readiness, retirement and accounting.
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_OPAQUE,
  WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
  WEB_GEOMETRY_ATTRIBUTE_POSITION
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { meshSdfSourceFromPagesV1 } from "../../.test-dist/assets/geometry-product/GeometryMeshSdfSourceV1.js";
import { GiWorld } from "../../.test-dist/render/gi/GiWorld.js";
import { giRingCoord } from "../../.test-dist/render/gi/GiClipmapWindowPlan.js";
import { GI_WORLD_STORE_ABI as STORE } from "../../.test-dist/render/gi/GiWorldAbi.js";
import { giWorldTraceBatchWgsl } from "../../.test-dist/shaders/gi/gi_trace.js";
import { writeGpuInstanceRecord, GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { fieldIndex, readWords } from "./reference/gi-world-synthetic.mjs";

const F = WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
function check(condition, message) {
  if (!condition) throw new Error(`gi-world: ${message}`);
}
function cube(half) {
  const positions = [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]];
  const vertices = new Float32Array(positions.length * F);
  positions.forEach((p, i) => {
    vertices.set(p.map((v) => v * half), i * F);
    vertices[i * F + 6] = 1;
    vertices[i * F + 9] = 1;
    vertices.set([1, 1, 1, 1], i * F + 14);
  });
  return {
    materialId: 0,
    meshletFlags: WEB_GEOMETRY_MESHLET_OPAQUE | WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
    attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION,
    generateNormals: true,
    vertices,
    indices: new Uint32Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7])
  };
}
const translate = (x, y, z, s = 1) => new Float32Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1]);

/** Unsigned distance to the surface of an axis-aligned cube (centre c, half extent a). */
function cubeSurfaceDistance(p, c, a) {
  const q = p.map((v, i) => Math.abs(v - c[i]) - a);
  const outside = Math.hypot(...q.map((v) => Math.max(v, 0)));
  const inside = Math.min(Math.max(q[0], q[1], q[2]), 0);
  return Math.abs(outside + inside);
}

export async function runGiWorldGpu(device) {
  const graphics = new GraphicsContext(device);
  const accounting = new ResourceAccounting();
  const module = await createDefaultWebGeometryCookerModule();
  // Asset 0: a 2 m cube placed at scale 1; asset 1: a 1 m cube placed at scale 1.5.
  const revision = await cookWasmGeometryProductRevisionV1(module, encodeWebCanonicalGeometryV1([cube(1), cube(0.5)]), encodeWebGeometryCookRecipeV1(), {
    producerId: "gi-world-oracle",
    producerVersion: "1",
    revision: 0,
    sourceIdentityKind: "content-sha256",
    sourceIdentityHash: new Uint8Array(32),
    maxDecodedProductBytes: 16 * 262144
  });
  const sdf = await revision.buildMeshSdf({ maxInstanceScales: [1, 1.5] });
  const productId = revision.product.productId.slice();
  revision.release();
  const source = meshSdfSourceFromPagesV1(sdf.sectionBytes, 2, sdf.pages.map((page) => page.slice(0)));

  // Scene stand-in: CPU instance records as GpuScene publishes them.
  const placements = [
    { asset: 0, transform: translate(0.3, 0.1, -0.2) },
    { asset: 1, transform: translate(3.1, 0.4, 1.7, 1.5) }
  ];
  let records = new Uint8Array(placements.length * GPU_INSTANCE_RECORD_STRIDE);
  let revisionCounter = 1;
  const writeRecords = () => {
    records = new Uint8Array(placements.length * GPU_INSTANCE_RECORD_STRIDE);
    placements.forEach((placement, slot) =>
      writeGpuInstanceRecord(records, slot * GPU_INSTANCE_RECORD_STRIDE, {
        geometryRecordIndex: 20 + placement.asset,
        geometryGeneration: 1,
        productTableSlot: 5,
        materialHandle: 1,
        flags: GPU_INSTANCE_FLAGS.Active,
        debugId: slot,
        boundsSphere: [0, 0, 0, 2],
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        currentObjectToWorld: placement.transform,
        previousObjectToWorld: placement.transform
      })
    );
    revisionCounter++;
  };
  writeRecords();
  const handle = {};
  const scene = {
    hasDomain: (value) => value === handle,
    queryBindingsReadable: () => true,
    bindings: () => ({ contentRevision: revisionCounter }),
    geometryTraversalRecords: () => new DataView(records.buffer)
  };
  const product = {
    descriptor: { productId, revision: 0, assetRecords: new Uint8Array(2 * 128) },
    productTableSlot: 5,
    productGeneration: 1,
    assetReferenceBegin: 20,
    openMeshSdf: async () => source
  };
  const input = { scene, world: handle, products: [product] };
  const settings = { levels: 3, logicalBricksPerAxis: 6, baseVoxelSize: 0.2, composeRowsPerFrame: 64 };
  const world = new GiWorld(device, 1, accounting, settings, { atlas: { bricks: [32, 16, 8] } });
  const camera = [0.5, 0.5, 0.5];
  world.setCamera(camera);
  world.observe(input);
  check(world.needsSource, "a new world needs a plan");
  check(await world.prepare(input), "first plan");
  const frame = async (serial) => {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    world.encodeFrame(command, { serial });
    command.finish();
    await command.gpuDone;
  };
  let serial = 1;
  const rows = settings.levels * settings.logicalBricksPerAxis ** 3;
  let readyFrame = -1;
  while (serial < 200) {
    await frame(serial);
    if (world.ready && readyFrame < 0) readyFrame = serial;
    if (world.prepareEvidence.dirtyRows === 0) break;
    serial++;
  }
  check(readyFrame > 0, "the world becomes ready");
  check(world.prepareEvidence.dirtyRows === 0, "every row composes");
  const levelRows = settings.logicalBricksPerAxis ** 3;
  check(readyFrame <= Math.ceil(levelRows / settings.composeRowsPerFrame) + 2, `the coarsest level composes first (ready at frame ${readyFrame})`);
  check(world.prepareEvidence.composedRows >= rows, "composition count covers every row");

  // Field readback against the analytic distance and an independent CPU composition.
  const clipmap = world.world;
  const origins = world.origins;
  const field = new Float32Array((await readWords(device, clipmap.field, 0, clipmap.field.size)).buffer);
  const rowWords = new Int32Array((await readWords(device, clipmap.rows, 0, clipmap.rows.size)).buffer);
  const cubes = [
    { c: [0.3, 0.1, -0.2], a: 1 },
    { c: [3.1, 0.4, 1.7], a: 0.75 }
  ];
  const truth = (p) => Math.min(...cubes.map((box) => cubeSurfaceDistance(p, box.c, box.a)));
  let checked = 0,
    unsafe = 0,
    maxUnsafe = 0,
    nearChecked = 0,
    maxNearError = 0,
    worstNear = null;
  const falseLow = [];
  for (let row = 0; row < rows; row++) {
    const { level, coord } = giRingCoord(row, origins, settings.logicalBricksPerAxis);
    const key = rowWords.subarray(row * 4, row * 4 + 4);
    check(key[0] === coord[0] && key[1] === coord[1] && key[2] === coord[2] && key[3] === STORE.rowState.composed, `row ${row} holds its brick`);
    const v = settings.baseVoxelSize * 2 ** level;
    for (let cell = 0; cell < 512; cell += 7) {
      const voxel = [coord[0] * 8 + (cell % 8), coord[1] * 8 + ((cell >> 3) % 8), coord[2] * 8 + (cell >> 6)];
      const p = voxel.map((c) => (c + 0.5) * v);
      const value = field[fieldIndex(settings, level, voxel)];
      const exact = truth(p);
      checked++;
      if (exact > 1 && value < 0.2 && falseLow.length < 6)
        falseLow.push({ row, level, voxel, p: p.map((c) => +c.toFixed(2)), exact: +exact.toFixed(3), value });
      if (value > exact + 2e-3) {
        unsafe++;
        maxUnsafe = Math.max(maxUnsafe, value - exact);
      }
      const h = 0.1 * 2 ** Math.min(level, 2);
      if (exact < 2 * h) {
        nearChecked++;
        if (exact - value > maxNearError) {
          maxNearError = exact - value;
          worstNear = { level, p: p.map((c) => +c.toFixed(3)), exact: +exact.toFixed(4), value: +value.toFixed(4) };
        }
      }
    }
  }
  check(unsafe === 0, `composed distances never exceed the true distance (${unsafe}/${checked}, max ${maxUnsafe.toFixed(4)} m)`);
  check(falseLow.length === 0, `no voxel far from every surface reads as one: ${JSON.stringify(falseLow)} ${JSON.stringify(
    falseLow.slice(0, 1).map((entry) => {
      const pub = world.sdfWorld.publication;
      const list = [...pub.grid.instances.subarray(pub.grid.offsets[entry.row], pub.grid.offsets[entry.row + 1])];
      return {
        list,
        instances: list.map((index) => {
          const instance = pub.instances[index];
          const asset = pub.assets[instance.asset];
          const record = asset.section.assets[asset.asset];
          const m = instance.transform;
          const local = [0, 1, 2].map((r) => (entry.p[r] - m[12 + r]) / Math.hypot(m[r * 4], m[r * 4 + 1], m[r * 4 + 2]));
          return { asset: instance.asset, sceneSlot: instance.sceneSlot, t: [m[12], m[13], m[14], m[0]], local, origin: record.origin, brixel: record.brixelSize, grid: record.gridBricks, mask: pub.assetMipMasks[instance.asset], flags: record.flags };
        })
      };
    })
  )}`);
  check(
    // Half a brixel is subtracted for the trilinear overshoot; interpolating a concave
    // ridge (inside a box corner) underestimates by up to about half a brixel more.
    nearChecked > 100 && maxNearError <= 1.0 * 0.4,
    `near-surface voxels are within one brixel of the truth (max ${maxNearError.toFixed(4)} m over ${nearChecked}: ${JSON.stringify(worstNear)})`
  );

  // Traces through the composed world: rays from outside toward each cube centre hit it.
  const traceModule = device.createShaderModule({ code: giWorldTraceBatchWgsl() });
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: traceModule, entryPoint: "gi_trace_batch" } });
  const rays = [];
  for (let i = 0; rays.length < 256; i++) {
    const box = cubes[i % 2];
    const angle = (i / 256) * Math.PI * 2;
    const origin = [box.c[0] + 3.5 * Math.cos(angle), box.c[1] + 0.7 * Math.sin(3 * angle), box.c[2] + 3.5 * Math.sin(angle)];
    // Origins next to (or inside) the other cube would hit it at once: start outside both
    // with half a metre of clearance.
    const insideCube = cubes.some((cube) => origin.every((value, axis) => Math.abs(value - cube.c[axis]) < cube.a));
    if (truth(origin) < 0.5 || insideCube) continue;
    const towards = box.c.map((c, k) => c - origin[k]);
    const length = Math.hypot(...towards);
    rays.push({ origin, direction: towards.map((value) => value / length), box });
  }
  const rayWords = new Float32Array(rays.length * 8);
  rays.forEach((ray, i) => rayWords.set([...ray.origin, 20, ...ray.direction, 0], i * 8));
  const rayBuffer = device.createBuffer({ size: rayWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(rayBuffer, 0, rayWords);
  const results = device.createBuffer({ size: rays.length * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: clipmap.params } },
    { binding: 1, resource: { buffer: clipmap.field } },
    { binding: 2, resource: { buffer: clipmap.rows } }
  ] }));
  pass.setBindGroup(1, device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [
    { binding: 0, resource: { buffer: rayBuffer } },
    { binding: 1, resource: { buffer: results } }
  ] }));
  pass.dispatchWorkgroups(Math.ceil(rays.length / 64));
  pass.end();
  device.queue.submit([encoder.finish()]);
  const out = await readWords(device, results);
  const outF = new Float32Array(out.buffer);
  let traceHits = 0,
    maxTraceError = 0,
    worstTrace = null;
  rays.forEach((ray, i) => {
    const status = out[i * 4] & 255;
    const level = (out[i * 4] >> 8) & 255;
    const t = outF[i * 4 + 2];
    // First cube surface along the ray (slab test; the other cube may be in the way).
    let near = Infinity;
    for (const box of cubes) {
      let enter = -Infinity,
        leave = Infinity;
      for (let axis = 0; axis < 3; axis++) {
        const d = ray.direction[axis];
        const a = (box.c[axis] - box.a - ray.origin[axis]) / d;
        const b = (box.c[axis] + box.a - ray.origin[axis]) / d;
        enter = Math.max(enter, Math.min(a, b));
        leave = Math.min(leave, Math.max(a, b));
      }
      if (leave >= enter && enter > 0) near = Math.min(near, enter);
    }
    if (status === STORE.traceStatus.hit) {
      traceHits++;
      const error = Math.abs(t - near) / (settings.baseVoxelSize * 2 ** level);
      if (error > maxTraceError) {
        maxTraceError = error;
        worstTrace = { i, level, t, near, steps: out[i * 4 + 1], origin: ray.origin.map((v) => +v.toFixed(3)), direction: ray.direction.map((v) => +v.toFixed(3)) };
      }
    }
  });
  check(traceHits === rays.length, `every ray toward a cube hits it (${traceHits}/${rays.length})`);
  check(maxTraceError <= 2.5, `hits within 2.5 voxels of the cube face (max ${maxTraceError.toFixed(3)}: ${JSON.stringify(worstTrace)})`);

  // Instance move: rows near the old and new placement recompose, the others keep.
  const composedBefore = world.prepareEvidence.composedRows;
  placements[1] = { asset: 1, transform: translate(2.6, 0.4, 1.2, 1.5) };
  writeRecords();
  world.observe(input);
  check(world.needsSource, "an instance change needs a plan");
  check(await world.prepare(input), "instance plan");
  for (let i = 0; i < 40 && (world.prepareEvidence.dirtyRows !== 0 || i === 0); i++) await frame(++serial);
  const moved = world.prepareEvidence.composedRows - composedBefore;
  check(moved > 0 && moved < rows / 2, `an instance move recomposes the rows it touches only (${moved}/${rows})`);
  check(world.ready, "still ready after the move");

  // Window move: the camera walks one level-0 window; only scrolled rows recompose.
  const beforeScroll = world.prepareEvidence.composedRows;
  world.setCamera([camera[0] + 4.0, camera[1], camera[2]]);
  world.observe(input);
  check(world.needsSource, "a window move needs a plan");
  check(await world.prepare(input), "window plan");
  for (let i = 0; i < 40 && (world.prepareEvidence.dirtyRows !== 0 || i === 0); i++) await frame(++serial);
  const scrolled = world.prepareEvidence.composedRows - beforeScroll;
  check(scrolled > 0 && scrolled < rows, `a window move recomposes the scrolled rows (${scrolled}/${rows})`);
  check(world.prepareEvidence.dirtyRows === 0, "the moved windows compose completely");

  const evidence = { readyFrame, frames: serial, checked, nearChecked, maxNearError, traceHits, maxTraceError, moved, scrolled, sdf: world.sdfWorld.evidence() };
  rayBuffer.destroy();
  results.destroy();
  await world.retire();
  await device.queue.onSubmittedWorkDone();
  evidence.anisotropic = await anisotropicPlacements(device, graphics, accounting, module);
  evidence.sheared = await shearedPlacement(device, graphics, accounting, module);
  for (const owner of ["GI/sdf", "GI/clipmap"]) {
    const remaining = Object.values(accounting.snapshot().owners[owner] ?? {}).reduce((sum, bytes) => sum + bytes, 0);
    check(remaining === 0, `${owner} releases every byte (${remaining} B left)`);
  }
  return evidence;
}

/**
 * One unit cube asset placed with strongly non-uniform scales, as procedural scenes build
 * floors and walls (a 40 x 0.2 x 40 m floor, a 0.3 x 3 x 6 m wall). The composed field must
 * stay a lower bound and must not read as near a surface far from both boxes.
 */
async function anisotropicPlacements(device, graphics, accounting, module) {
  const revision = await cookWasmGeometryProductRevisionV1(module, encodeWebCanonicalGeometryV1([cube(0.5)]), encodeWebGeometryCookRecipeV1(), {
    producerId: "gi-world-oracle-anisotropic",
    producerVersion: "1",
    revision: 0,
    sourceIdentityKind: "content-sha256",
    sourceIdentityHash: new Uint8Array(32),
    maxDecodedProductBytes: 16 * 262144
  });
  const sdf = await revision.buildMeshSdf({ maxInstanceScales: [1] });
  const productId = revision.product.productId.slice();
  revision.release();
  const source = meshSdfSourceFromPagesV1(sdf.sectionBytes, 1, sdf.pages.map((page) => page.slice(0)));
  const boxes = [
    { c: [0, -0.1, 0], s: [40, 0.2, 40] },
    { c: [-0.15, 1.5, 0], s: [0.3, 3, 6] }
  ];
  const scaled = ({ c, s }) => new Float32Array([s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, c[0], c[1], c[2], 1]);
  const records = new Uint8Array(boxes.length * GPU_INSTANCE_RECORD_STRIDE);
  boxes.forEach((box, slot) =>
    writeGpuInstanceRecord(records, slot * GPU_INSTANCE_RECORD_STRIDE, {
      geometryRecordIndex: 20,
      geometryGeneration: 1,
      productTableSlot: 5,
      materialHandle: 1,
      flags: GPU_INSTANCE_FLAGS.Active,
      debugId: slot,
      boundsSphere: [0, 0, 0, 1],
      boundsMin: [-0.5, -0.5, -0.5],
      boundsMax: [0.5, 0.5, 0.5],
      currentObjectToWorld: scaled(box),
      previousObjectToWorld: scaled(box)
    })
  );
  const handle = {};
  const scene = {
    hasDomain: (value) => value === handle,
    queryBindingsReadable: () => true,
    bindings: () => ({ contentRevision: 1 }),
    geometryTraversalRecords: () => new DataView(records.buffer)
  };
  const product = {
    descriptor: { productId, revision: 0, assetRecords: new Uint8Array(128) },
    productTableSlot: 5,
    productGeneration: 1,
    assetReferenceBegin: 20,
    openMeshSdf: async () => source
  };
  const input = { scene, world: handle, products: [product] };
  const settings = { levels: 3, logicalBricksPerAxis: 8, baseVoxelSize: 0.2, composeRowsPerFrame: 256 };
  const world = new GiWorld(device, 1, accounting, settings, { atlas: { bricks: [32, 16, 8] } });
  world.setCamera([3.2, 1.6, 0.6]);
  world.observe(input);
  check(await world.prepare(input), "anisotropic: first plan");
  for (let serial = 1; serial < 200; serial++) {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    world.encodeFrame(command, { serial });
    command.finish();
    await command.gpuDone;
    if (world.prepareEvidence.dirtyRows === 0 && world.ready) break;
  }
  check(world.prepareEvidence.dirtyRows === 0, "anisotropic: every row composes");
  const field = new Float32Array((await readWords(device, world.world.field, 0, world.world.field.size)).buffer);
  const truth = (p) =>
    Math.min(...boxes.map((box) => {
      const q = p.map((v, i) => Math.abs(v - box.c[i]) - box.s[i] / 2);
      return Math.abs(Math.hypot(...q.map((v) => Math.max(v, 0))) + Math.min(Math.max(...q), 0));
    }));
  const rows = settings.levels * settings.logicalBricksPerAxis ** 3;
  let checked = 0, unsafe = 0, maxUnsafe = 0, open = 0, tight = 0;
  const worst = [], over = [];
  for (let row = 0; row < rows; row++) {
    const { level, coord } = giRingCoord(row, world.origins, settings.logicalBricksPerAxis);
    const v = settings.baseVoxelSize * 2 ** level;
    for (let cell = 0; cell < 512; cell += 3) {
      const voxel = [coord[0] * 8 + (cell % 8), coord[1] * 8 + ((cell >> 3) % 8), coord[2] * 8 + (cell >> 6)];
      const p = voxel.map((c) => (c + 0.5) * v);
      const value = field[fieldIndex(settings, level, voxel)];
      const exact = truth(p);
      checked++;
      if (value > exact + 2e-3) {
        unsafe++;
        maxUnsafe = Math.max(maxUnsafe, value - exact);
        if (over.length < 6) over.push({ row, level, coord, p: p.map((c) => +c.toFixed(2)), exact: +exact.toFixed(3), value: +value.toFixed(3) });
      }
      // Open space: at least two voxels from both boxes (a trace hits below one voxel) must read
      // at least half its distance, capped at the brick bound.
      if (exact >= 2 * v) {
        open++;
        // Far from every listed instance a brick reads one brick edge + its face distance.
        if (value >= 0.5 * Math.min(exact, 8 * v)) tight++;
        else if (worst.length < 6) worst.push({ level, p: p.map((c) => +c.toFixed(2)), exact: +exact.toFixed(3), value: +value.toFixed(3) });
      }
    }
  }
  const pub = world.sdfWorld.publication;
  const listed = (row) => [...pub.grid.instances.subarray(pub.grid.offsets[row], pub.grid.offsets[row + 1])];
  const result = { checked, unsafe, maxUnsafe, open, tightFraction: tight / Math.max(1, open), worst, over: over.map((o) => ({ ...o, listed: listed(o.row) })) };
  await world.retire();
  await device.queue.onSubmittedWorkDone();
  check(unsafe === 0, `anisotropic: composed distances never exceed the truth (${unsafe}/${checked}, max ${maxUnsafe.toFixed(4)} m): ${JSON.stringify(result.over)}`);
  check(result.tightFraction >= 0.99, `anisotropic: open space reads at least half its distance (${JSON.stringify(result)})`);
  return result;
}

/**
 * W3: one unit cube placed with shear + non-uniform scale (3, 1, 0.5) + rotation. The
 * composed distance is a lower bound only if the shear-aware sigma_min bound holds; truth
 * is the exact distance to the six world-space parallelogram faces.
 */
async function shearedPlacement(device, graphics, accounting, module) {
  const revision = await cookWasmGeometryProductRevisionV1(module, encodeWebCanonicalGeometryV1([cube(0.5)]), encodeWebGeometryCookRecipeV1(), {
    producerId: "gi-world-oracle-sheared",
    producerVersion: "1",
    revision: 0,
    sourceIdentityKind: "content-sha256",
    sourceIdentityHash: new Uint8Array(32),
    maxDecodedProductBytes: 16 * 262144
  });
  const sdf = await revision.buildMeshSdf({ maxInstanceScales: [3] });
  const productId = revision.product.productId.slice();
  revision.release();
  const source = meshSdfSourceFromPagesV1(sdf.sectionBytes, 1, sdf.pages.map((page) => page.slice(0)));
  // L = Rz(30deg) Rx(20deg) H S, H: x += 0.6 y, S = diag(3, 1, 0.5).
  const mul = (a, b) => a.map((row) => [0, 1, 2].map((j) => row.reduce((sum, value, k) => sum + value * b[k][j], 0)));
  const cz = Math.cos(Math.PI / 6), sz = Math.sin(Math.PI / 6), cx = Math.cos(Math.PI / 9), sx = Math.sin(Math.PI / 9);
  const L = mul(mul(mul([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]], [[1, 0, 0], [0, cx, -sx], [0, sx, cx]]), [[1, 0.6, 0], [0, 1, 0], [0, 0, 1]]), [[3, 0, 0], [0, 1, 0], [0, 0, 0.5]]);
  const centre = [0.4, 0.3, -0.2];
  const transform = new Float32Array([L[0][0], L[1][0], L[2][0], 0, L[0][1], L[1][1], L[2][1], 0, L[0][2], L[1][2], L[2][2], 0, ...centre, 1]);
  const records = new Uint8Array(GPU_INSTANCE_RECORD_STRIDE);
  writeGpuInstanceRecord(records, 0, {
    geometryRecordIndex: 20,
    geometryGeneration: 1,
    productTableSlot: 5,
    materialHandle: 1,
    flags: GPU_INSTANCE_FLAGS.Active,
    debugId: 0,
    boundsSphere: [0, 0, 0, 1],
    boundsMin: [-0.5, -0.5, -0.5],
    boundsMax: [0.5, 0.5, 0.5],
    currentObjectToWorld: transform,
    previousObjectToWorld: transform
  });
  const handle = {};
  const scene = {
    hasDomain: (value) => value === handle,
    queryBindingsReadable: () => true,
    bindings: () => ({ contentRevision: 1 }),
    geometryTraversalRecords: () => new DataView(records.buffer)
  };
  const product = {
    descriptor: { productId, revision: 0, assetRecords: new Uint8Array(128) },
    productTableSlot: 5,
    productGeneration: 1,
    assetReferenceBegin: 20,
    openMeshSdf: async () => source
  };
  const input = { scene, world: handle, products: [product] };
  const settings = { levels: 3, logicalBricksPerAxis: 6, baseVoxelSize: 0.2, composeRowsPerFrame: 256 };
  const world = new GiWorld(device, 1, accounting, settings, { atlas: { bricks: [32, 16, 8] } });
  world.setCamera([0.5, 0.5, 0.5]);
  world.observe(input);
  check(await world.prepare(input), "sheared: first plan");
  for (let serial = 1; serial < 200; serial++) {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    world.encodeFrame(command, { serial });
    command.finish();
    await command.gpuDone;
    if (world.prepareEvidence.dirtyRows === 0 && world.ready) break;
  }
  check(world.prepareEvidence.dirtyRows === 0, "sheared: every row composes");
  const field = new Float32Array((await readWords(device, world.world.field, 0, world.world.field.size)).buffer);
  // World-space faces: corner + two edge vectors (columns of L).
  const col = (j) => [L[0][j], L[1][j], L[2][j]];
  const add = (a, b, s = 1) => a.map((v, i) => v + s * b[i]);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const faces = [];
  for (let axis = 0; axis < 3; axis++)
    for (const sign of [-0.5, 0.5]) {
      const u = col((axis + 1) % 3), w = col((axis + 2) % 3);
      faces.push({ o: add(add(add(centre, col(axis), sign), u, -0.5), w, -0.5), u, w });
    }
  const segment = (p, a, d) => {
    const s = Math.min(1, Math.max(0, dot(add(p, a, -1), d) / dot(d, d)));
    return Math.hypot(...add(p, add(a, d, s), -1));
  };
  const faceDistance = (p, { o, u, w }) => {
    // Solve p - o = a u + b w + c n in the face's (non-orthogonal) basis.
    const q = add(p, o, -1);
    const uu = dot(u, u), uw = dot(u, w), ww = dot(w, w), qu = dot(q, u), qw = dot(q, w);
    const det = uu * ww - uw * uw;
    const a = (qu * ww - qw * uw) / det, b = (qw * uu - qu * uw) / det;
    if (a >= 0 && a <= 1 && b >= 0 && b <= 1) return Math.hypot(...add(q, add(u.map((v) => v * a), w, b), -1));
    const ou = add(o, u), ow = add(o, w);
    return Math.min(segment(p, o, u), segment(p, o, w), segment(p, ou, w), segment(p, ow, u));
  };
  const truth = (p) => Math.min(...faces.map((face) => faceDistance(p, face)));
  const rows = settings.levels * settings.logicalBricksPerAxis ** 3;
  let checked = 0, unsafe = 0, maxUnsafe = 0, maxUnder = 0, nearChecked = 0, maxNearUnder = 0;
  const over = [];
  for (let row = 0; row < rows; row++) {
    const { level, coord } = giRingCoord(row, world.origins, settings.logicalBricksPerAxis);
    const v = settings.baseVoxelSize * 2 ** level;
    for (let cell = 0; cell < 512; cell += 3) {
      const voxel = [coord[0] * 8 + (cell % 8), coord[1] * 8 + ((cell >> 3) % 8), coord[2] * 8 + (cell >> 6)];
      const p = voxel.map((c) => (c + 0.5) * v);
      const value = field[fieldIndex(settings, level, voxel)];
      const exact = truth(p);
      checked++;
      if (value > exact + 2e-3) {
        unsafe++;
        maxUnsafe = Math.max(maxUnsafe, value - exact);
        if (over.length < 6) over.push({ level, p: p.map((c) => +c.toFixed(2)), exact: +exact.toFixed(3), value: +value.toFixed(3) });
      }
      maxUnder = Math.max(maxUnder, exact - value);
      if (exact < 2 * v) {
        nearChecked++;
        maxNearUnder = Math.max(maxNearUnder, exact - value);
      }
    }
  }
  await world.retire();
  await device.queue.onSubmittedWorkDone();
  check(unsafe === 0, `sheared: composed distances never exceed the truth (${unsafe}/${checked}, max ${maxUnsafe.toFixed(4)} m): ${JSON.stringify(over)}`);
  check(nearChecked > 50, `sheared: fixture covers the surface (${nearChecked})`);
  return { checked, unsafe, nearChecked, maxUnder, maxNearUnder };
}
