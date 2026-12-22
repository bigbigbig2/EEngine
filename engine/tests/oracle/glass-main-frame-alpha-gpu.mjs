/**
 * R0.18 Glass Main Frame & Same-Generation Native Coverage GPU Oracle (`glass-main-frame-alpha`).
 *
 * Verifies production Glass alpha continuation end-to-end on real WebGPU hardware:
 *   Part 1 — SolidGlassAlphaContinuation.encodeFrame & SolidGlassRefractionPass controls:
 *     - Coverage-only GiSceneMaterials (`routeCounts[0] === 0 && routeCounts[1] === 1`).
 *     - `capacity + 1` (65 pixels in 64-slot pool across 2 tiles) with `maxDeferredSlices = 0`:
 *       exact 64 settled, 1 `GLASS_DEFERRED` (`0xfffffffb`), `overflowLaneCount === 1`, never solid/transparent.
 *     - `capacity + 1` and full 2-tile (128 px) with `maxDeferredSlices = 1`:
 *       deferred slice drains overflow without overwriting settled pixels; all 65 / 128 resolve identically.
 *     - No-candidates control: 0 paused, 0 overflow, bit-exact match with `solidGlassTraceWgsl(false)`.
 *     - Budget exhaustion control: 4 waves on 5-layer hole stack retains `remaining > 0` and `GLASS_UNRESOLVED`.
 *     - Closed state: `SolidGlassRefractionPass` with `!hasMaskedMaterials` allocates 0 B continuation scratch,
 *       enabling allocates scratch and renders real Stage 2B HDR, disabling retires back to 0 B.
 *     - ABBA multi-slice + empty-wave GPU timestamp & CPU encode timing + cold-start compile ms + scratch peak.
 *   Part 2 — Real Production `Renderer` + `FrameProgramLowering` Glass Main Frame:
 *     - Refracting solid glass wedge prism bending rays off-screen into 3D Core8 K06 alpha panels
 *       (standard UV + coincident double layer, mirrored scale -1, rotated 90 deg, missing OMM -> Unknown,
 *       backed by emissive green wall, plus `mask=4` unaffected control).
 *     - GI OFF (`ShadowAccelerationOwner` coverage-only materials) -> opaque halves RED, hole halves GREEN.
 *     - Material publication switch (flipping alpha texture) -> stale revision never returned before rebuild,
 *       post-rebuild RED/GREEN regions swap cleanly.
 *     - GI ON (`GiRenderer` same-generation coverage materials) -> opaque halves RED, hole halves GREEN.
 *     - Captures PNG frames for visual self-audit and verifies clean 0-error retirement.
 */
import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { TextureResidency } from "../../.test-dist/gpu/TextureResidency.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_MASK,
  WEB_GEOMETRY_MESHLET_OPAQUE,
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GI_CWBVH8_SHADOW_OPTICS_BYTES } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import { giResolveHitMaterialBindings } from "../../.test-dist/render/gi/GiHitMaterial.js";
import { SolidGlassAlphaContinuation } from "../../.test-dist/render/lighting/SolidGlassAlphaContinuation.js";
import { SolidGlassRefractionPass } from "../../.test-dist/render/lighting/SolidGlassRefractionPass.js";
import {
  SOLID_GLASS_ENV_CUBE_BYTES,
  SOLID_GLASS_PARAMS_BYTES,
  solidGlassTraceWgsl,
} from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import { GLASS_ALPHA_ARGS_BYTES } from "../../.test-dist/shaders/lighting/glass_alpha_resume.js";
import { GLASS_TRACE_RECORD_BYTES, GLASS_TRACE_TILE_BYTES } from "../../.test-dist/shaders/lighting/glass_trace_record.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { nativeMaterialParameters } from "../../.test-dist/shaders/native/native_material.js";
import { standardAppearanceParameters } from "../../.test-dist/material/AppearanceRuntimeInputs.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { Color } from "../../.test-dist/core/Color.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { authoredTexture, evaluationImageKernels, fixtureImageBatch, fixtureImageSource, releaseFixtureTexture } from "./texture-fixture.mjs";

const GLASS_DEFERRED = 0xfffffffb;
const GLASS_UNRESOLVED = 0xfffffffc;
const GLASS_BLOCKED = 0xfffffffd;

async function readBufferU32(device, buffer, offset = 0, byteLength = buffer.size - offset) {
  const staging = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(buffer, offset, staging, 0, byteLength);
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = new Uint32Array(staging.getMappedRange()).slice();
  staging.unmap();
  staging.destroy();
  return copy;
}

function cookPanel(masked = false, revision = 0) {
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const vertices = new Float32Array(corners.length * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (const [index, corner] of corners.entries()) {
    const begin = index * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices.set([0, ...corner], begin);
    vertices.set(corner, begin + 10);
  }
  const canonical = encodeWebCanonicalGeometryV1([{
    materialId: 0,
    vertices,
    indices: new Uint32Array([0, 2, 1, 0, 3, 2]),
    generateNormals: true,
    meshletFlags: masked ? WEB_GEOMETRY_MESHLET_MASK : WEB_GEOMETRY_MESHLET_OPAQUE,
    attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0,
  }]);
  return Promise.resolve(createDefaultWebGeometryCookerModule()).then((cooker) =>
    cookWasmGeometryProductRevisionV1(cooker, canonical, encodeWebGeometryCookRecipeV1(), {
      producerId: masked ? "glass-main-mask-panel" : "glass-main-opaque-panel",
      producerVersion: "1",
      revision,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 4 * 262144,
    })
  );
}

/**
 * Builds a closed solid glass wedge prism centered at origin:
 * - Front face at z = +halfZ (normal +Z)
 * - Back face tilted around Y by `tiltRad` so normal-incidence `-Z` rays refract sideways by ~24 deg
 *   completely off-screen, forcing 100% 3D Core8 CWBVH-8 tracing (bypassing screen-space fallback).
 */
function buildWedgePrismGeometry(halfW = 0.65, halfH = 0.50, zFront = 0.35, zBackCenter = -0.25, tiltRad = (28 * Math.PI) / 180) {
  // Back face slopes so left (-X) is deeper and right (+X) is shallower, staying strictly behind zFront:
  // outward back normal = (+sin(tilt), 0, -cos(tilt)), bending normal-incidence -Z rays toward -X.
  const zBackLeft = zBackCenter - halfW * Math.tan(tiltRad);
  const zBackRight = zBackCenter + halfW * Math.tan(tiltRad);
  if (!(zBackLeft < zFront - 0.05 && zBackRight < zFront - 0.05)) {
    throw new Error(`Invalid prism wedge: zBackLeft=${zBackLeft}, zBackRight=${zBackRight}, zFront=${zFront}`);
  }
  const flb = [-halfW, -halfH, zFront];
  const frb = [halfW, -halfH, zFront];
  const frt = [halfW, halfH, zFront];
  const flt = [-halfW, halfH, zFront];
  const blb = [-halfW, -halfH, zBackLeft];
  const brb = [halfW, -halfH, zBackRight];
  const brt = [halfW, halfH, zBackRight];
  const blt = [-halfW, halfH, zBackLeft];

  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  const pushQuad = (a, b, c, d) => {
    const base = positions.length / 3;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    const pts = [a, b, c, d];
    const qUvs = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for (let i = 0; i < 4; i++) {
      positions.push(pts[i][0], pts[i][1], pts[i][2]);
      normals.push(nx, ny, nz);
      uvs.push(qUvs[i][0], qUvs[i][1]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  // Front (+Z), Back (tilted -Z/+X), Left (-X), Right (+X), Top (+Y), Bottom (-Y)
  pushQuad(flb, frb, frt, flt);
  pushQuad(brb, blb, blt, brt);
  pushQuad(blb, flb, flt, blt);
  pushQuad(frb, brb, brt, frt);
  pushQuad(flt, frt, brt, blt);
  pushQuad(blb, brb, frb, flb);

  const builder = new GeometryBuilder();
  builder.name = "GlassWedgePrism";
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "r018-glass-wedge-prism" }));
}

function buildTexturedQuadGeometry(width = 1.6, height = 1.6, sourceId = "r018-alpha-quad") {
  const hw = width * 0.5;
  const hh = height * 0.5;
  const positions = new Float32Array([
    -hw, -hh, 0,
     hw, -hh, 0,
     hw,  hh, 0,
    -hw,  hh, 0,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  const builder = new GeometryBuilder();
  builder.name = sourceId;
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId }));
}

async function runPart1ControlsAndTiming(device) {
  const graphics = new GraphicsContext(device, undefined, {}, undefined, undefined, await evaluationImageKernels());
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 1024 * 1024,
    residency: { configuredCapacityBytes: 8 * 1024 * 1024 },
  });
  const residency = new TextureResidency(graphics, { promoteSmallVirtualTextures: false });
  const accounting = new ResourceAccounting();
  const owned = [];
  const leases = [];
  let query = null;
  let materials = null;
  let maskImage = null;
  let continuation = null;
  let glassPass = null;
  const buf = (label, size, usage, data) => {
    const b = device.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST });
    owned.push(b);
    if (data !== undefined) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const tex = (format, width, height, usage) => {
    const t = device.createTexture({ format, size: [width, height], usage });
    owned.push(t);
    return t;
  };
  try {
    const [cookedOpaque, cookedMask] = await Promise.all([cookPanel(false, 0), cookPanel(true, 1)]);
    const [shardOpaque, shardMask] = await Promise.all([
      products.load({ descriptor: cookedOpaque.product, readPage: cookedOpaque.readPage.bind(cookedOpaque), release: cookedOpaque.release.bind(cookedOpaque) }),
      products.load({ descriptor: cookedMask.product, readPage: cookedMask.readPage.bind(cookedMask), release: cookedMask.release.bind(cookedMask) }),
    ]);
    const leaseOpaque = shardOpaque.residency.retainQueryGeometry(undefined, 4096);
    const leaseMask = shardMask.residency.retainQueryGeometry(undefined, 4096);
    leases.push(leaseOpaque, leaseMask);

    await residency.prepare();
    const maskMips = [0, 1, 2].map((lvl) => {
      const ext = 4 >> lvl;
      const rgba = new Uint8Array(ext * ext * 4);
      for (let y = 0; y < ext; y++) {
        for (let x = 0; x < ext; x++) {
          const opaque = x >= Math.ceil(ext / 2);
          rgba.set([235, 30, 30, opaque ? 255 : 0], (y * ext + x) * 4);
        }
      }
      return { width: ext, height: ext, rgba };
    });
    maskImage = await fixtureImageSource("color-rgba", maskMips, { exactAlpha: true, virtual: false });
    const matOpaque = new StandardMaterial();
    matOpaque.diffuse_color = new Color(0.1, 0.9, 0.2, 1);
    const matMask = new StandardMaterial();
    matMask.texture_albedo = Texture.fromImageSource(maskImage.source);
    matMask.transparency_mode = TransparencyMode.AlphaTested;
    matMask.alpha_cutoff = 0.5;

    const pub = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
    const stage = residency.stage([matOpaque, matMask], pub);
    try {
      await residency.uploadImages(stage.materials, pub, (rec) => fixtureImageBatch(graphics, rec));
      pub.finish();
      await pub.gpuDone;
    } catch (e) {
      if (!pub.closed) pub.abort(e);
      throw e;
    }

    const maskGraph = compileCanonicalMaterial(matMask).appearance;
    const maskSet = stage.bindings.bindingSets.find((e) => e.id === stage.materialBindingSetIds.get(matMask));
    const resolvedMask = giResolveHitMaterialBindings({
      graph: maskGraph,
      bindingSet: maskSet,
      textureRoutingRefs: stage.materialTextureRoutingRefs.get(matMask),
      textureMipRanges: stage.textureMipRanges,
      texturePublications: stage.surfacePublications,
      obtainSampler: (d) => device.createSampler(d),
      group: 1,
    }, true);
    assert.equal(resolvedMask.ok, true);
    const maskParams = standardAppearanceParameters(matMask);
    const covProg = resolvedMask.coverage.program;
    const covConsts = Float32Array.from([
      ...nativeMaterialParameters(covProg, Object.fromEntries(
        Object.keys(covProg.parameterSlots).filter((n) => maskParams.has(n)).map((n) => [n, [maskParams.get(n)]])
      )),
      0.5, 0,
    ]);
    // Verify coverage-only GiSceneMaterials (exact ShadowAccelerationOwner mode when GI is off!)
    materials = await GiSceneMaterials.create(
      device,
      { publication: { materialSlotCount: 2 }, valid: true, isCurrent: () => true, release() {}, releaseAfter: () => Promise.resolve() },
      [
        { slot: 0, bindingSet: 0, material: null, materialConstants: null, coverage: null, coverageConstants: null, emissionBound: 0 },
        { slot: 1, bindingSet: maskSet.id, material: null, materialConstants: null, coverage: resolvedMask.coverage, coverageConstants: covConsts, emissionBound: 0 },
      ],
      16384,
      8 * 1024 * 1024,
      accounting,
      true
    );
    assert.deepEqual(materials.routeCounts, [0, 1], "coverage-only GiSceneMaterials must compile 0 shading and 1 coverage route");
    assert.equal(materials.hasCoverage, true);

    // 5 MASK layers at x = 1.0..3.0 (y in [0,1]) + opaque backing at x = 3.5 (ordinal 5)
    // + pure opaque no-alpha panel at x = 2.0 (y in [4,5], ordinal 6) for no-candidates control.
    const layers = [
      ...[1.0, 1.5, 2.0, 2.5, 3.0].map((x) => ({ x, y: 0, masked: true })),
      { x: 3.5, y: 0, masked: false },
      { x: 2.0, y: 4, masked: false },
    ];
    const instBytes = new Uint8Array(layers.length * GPU_INSTANCE_RECORD_STRIDE);
    const idWords = new Uint32Array(layers.length * 4);
    for (const [idx, layer] of layers.entries()) {
      const lease = layer.masked ? leaseMask : leaseOpaque;
      const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, layer.x, layer.y, 0, 1]);
      instBytes.set(packGpuInstanceRecord({
        geometryRecordIndex: lease.assetReferenceBegin,
        geometryGeneration: lease.productGeneration,
        productTableSlot: lease.productTableSlot,
        instanceLifetimeGeneration: 1,
        materialHandle: layer.masked ? 1 : 0,
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | (layer.masked ? GPU_INSTANCE_FLAGS.AlphaTested : 0),
        debugId: idx + 1,
        boundsSphere: [0, 0.5, 0.5, 1],
        boundsMin: [0, 0, 0],
        boundsMax: [0, 1, 1],
        currentObjectToWorld: m,
        previousObjectToWorld: m,
      }), idx * GPU_INSTANCE_RECORD_STRIDE);
      idWords.set([idx + 1, 1, 0, 1], idx * 4);
    }
    const source = {
      sourceSnapshot: buf("inst-snap", instBytes.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, instBytes),
      count: layers.length,
      records: buf("inst-rec", layers.length * 128, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
      bounds: buf("inst-bnds", layers.length * 32, GPUBufferUsage.STORAGE),
    };
    const idBuf = buf("inst-id", idWords.byteLength, GPUBufferUsage.STORAGE, idWords);
    const transformPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main" },
    });
    query = await GiSceneQuery.create(device, source, [leaseOpaque, leaseMask], 4 * 1024 * 1024);
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const p = cmd.gpu_encoder.beginComputePass();
      p.setPipeline(transformPipe);
      p.setBindGroup(0, device.createBindGroup({
        layout: transformPipe.getBindGroupLayout(0),
        entries: [source.sourceSnapshot, idBuf, source.records, source.bounds].map((b, binding) => ({ binding, resource: { buffer: b } })),
      }));
      p.dispatchWorkgroups(1);
      p.end();
      query.ensureTopLevelBuilt(cmd);
      cmd.finish();
      await cmd.gpuDone;
    }

    // 16x8 synthetic screen = 2 tiles (tile 0 = x in [0..7], tile 1 = x in [8..15]).
    // Set up 65 active pixels (all 64 in tile 0 + pixel (8,0) in tile 1) for `capacity + 1`!
    const W = 16, H = 8;
    const depth = tex("depth32float", W, H, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
    const opaqueDepth = tex("depth32float", W, H, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
    const gbuf = tex("rgba32uint", W, H, GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
    const tiles = tex("r32uint", 256, 1, GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
    // Clear gbuf with valid thin 1 cm entrance pane for all pixels
    const gbufData = new Uint32Array(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      gbufData.set([0x00007fff, 0x00007fff, 0x00ffffff, 0xffff0000], i * 4);
    }
    device.queue.writeTexture({ texture: gbuf }, gbufData, { bytesPerRow: W * 16 }, [W, H]);
    device.queue.writeTexture({ texture: tiles }, Uint32Array.of(0, 1), {}, [2, 1]);

    // Helper to build params aiming rays along +X at y = targetY, z = 0.5
    const makeParamsBuf = (targetY, w = W, h = H) => {
      const data = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);
      const f = new Float32Array(data);
      const u = new Uint32Array(data);
      // inv_view_proj maps any ndc (x, y, 0.5, 1) -> (0.5, targetY, 0.5, 1) (plus tiny 1e-4 pixel slope)
      f.set([0, 0.0005, 0, 0, 0, 0, 0.0005, 0, 1, 0, 0, 0, 0, targetY, 0.5, 1], 0);
      f.set([0, 0, 1, 0, 1000, 0, 0, 0, 0, 1000, 0, 0, -targetY * 1000, -500, 0, 1], 16);
      f.set([-1, targetY, 0.5, 1], 32);
      u.set([w, h, 1, 2 << 16], 44);
      return buf(`params-${targetY}`, SOLID_GLASS_PARAMS_BYTES, GPUBufferUsage.UNIFORM, u);
    };
    const paramsHole = makeParamsBuf(0.25);
    const paramsNoAlpha = makeParamsBuf(4.5);
    const envBuf = buf("env", SOLID_GLASS_ENV_CUBE_BYTES, GPUBufferUsage.UNIFORM);
    // Optics slot 0: opaque green backing (albedo=(0.1, 0.9, 0.2), emissive=(0.1, 2.0, 0.1));
    // Also thin 1 cm slab properties on slot 0 for trace entry (ior=1.5, slab=0.01, tr=1.0).
    const opticsWords = new Uint32Array((2 * GI_CWBVH8_SHADOW_OPTICS_BYTES) / 4);
    const opticsF = new Float32Array(opticsWords.buffer);
    const slab = 0.01;
    // Slot 0: glass slab + green backing surface
    opticsF[3] = 1.5;
    opticsF[4] = slab;
    opticsF[7] = 1.0;
    opticsWords[8] = 0xff33e61a; // albedo RGBA8 (green)
    // Slot 1: red masked leaf
    opticsF[12 + 3] = 1.5;
    opticsF[12 + 4] = 0.0;
    opticsF[12 + 7] = 0.0;
    opticsWords[12 + 8] = 0xff1e1eeb; // albedo RGBA8 (red)
    const optics = buf("optics", opticsWords.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, opticsWords);
    const records = buf("records", 4 * GLASS_TRACE_TILE_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const recordsRef = buf("records-ref", 4 * GLASS_TRACE_TILE_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const argsTwoTiles = buf("args-2tiles", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT, Uint32Array.of(2, 1, 1, 0));

    // Render depth texture with EXACTLY 65 valid glass pixels (tile 0: 64 px, tile 1: 1 px at (8,0))
    const depthFillPipe = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: {
        module: device.createShaderModule({
          code: `
            @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
              let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
              return vec4f(p[i], 0.5, 1.0);
            }
          `,
        }),
        entryPoint: "vs",
      },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
    });
    const clearDepth65 = (encoder, active65Only) => {
      const rp = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0.0 },
      });
      rp.setPipeline(depthFillPipe);
      if (active65Only) {
        rp.setScissorRect(0, 0, 8, 8);
        rp.draw(3);
        rp.setScissorRect(8, 0, 1, 1);
        rp.draw(3);
      } else {
        rp.setScissorRect(0, 0, W, H);
        rp.draw(3);
      }
      rp.end();
      encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: opaqueDepth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0.8 },
      }).end();
    };

    const bankCount = query.geometryAttributeResources.bankCount;
    const coldStart = performance.now();
    const estBytes = SolidGlassAlphaContinuation.estimateBytes(device, 1, 19, 16);
    continuation = await SolidGlassAlphaContinuation.create(device, 1, 19, estBytes + 4096, bankCount, accounting, 16);
    const coldStartCompileMs = performance.now() - coldStart;
    const expectedDist = 3.5 - (0.5 + slab + 0.0004);
    const shadowOpts = { smoothNormals: false, optics };
    const globalsHole = [
      { buffer: paramsHole }, gbuf.createView(), depth.createView(), opaqueDepth.createView(),
      tiles.createView(), { buffer: records }, { buffer: envBuf },
    ].map((resource, binding) => ({ binding, resource }));

    // 1A. capacity + 1 (65 active pixels in 64-slot pool) with maxDeferredSlices = 0 -> 64 done, 1 GLASS_DEFERRED!
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      clearDepth65(cmd.gpu_encoder, true);
      const res0 = continuation.encodeFrame(cmd, query, materials, globalsHole, argsTwoTiles, 2, 6, shadowOpts, undefined, 0);
      assert.ok(res0 && res0.deferredStatus);
      const outSnap = buf("cap65-d0", 2 * GLASS_TRACE_TILE_BYTES, GPUBufferUsage.COPY_SRC);
      const defSnap = buf("cap65-d0-def", 16, GPUBufferUsage.COPY_SRC);
      cmd.copyBufferToBuffer(records, 0, outSnap, 0, 2 * GLASS_TRACE_TILE_BYTES);
      cmd.copyBufferToBuffer(res0.deferredStatus.buffer, res0.deferredStatus.offset, defSnap, 0, 16);
      cmd.finish();
      await cmd.gpuDone;
      const recU32 = await readBufferU32(device, outSnap);
      const recF32 = new Float32Array(recU32.buffer);
      const defU32 = await readBufferU32(device, defSnap);
      let settled = 0, deferred = 0, blocked = 0;
      const stride = GLASS_TRACE_RECORD_BYTES / 4;
      for (let lane = 0; lane < 128; lane++) {
        const code = recU32[lane * stride + 1];
        if (code === 0) {
          assert.equal(recU32[lane * stride + 13], 5, "settled pixel must hit backing ordinal 5");
          assert.ok(Math.abs(recF32[lane * stride + 12] - expectedDist) < 1e-4);
          settled++;
        } else if (code === GLASS_DEFERRED) {
          deferred++;
        } else if (code === GLASS_BLOCKED) {
          blocked++;
        } else {
          assert.fail(`unexpected record code 0x${code.toString(16)} at lane ${lane}`);
        }
      }
      assert.equal(settled, 64, "Pass 0 must settle exactly capacity=64 pixels");
      assert.equal(deferred, 1, "capacity+1 (65th pixel) must remain GLASS_DEFERRED when deferredSlices=0");
      assert.equal(blocked, 63, "remaining 63 non-glass lanes in tile 1 must stay GLASS_BLOCKED");
      assert.ok(defU32[0] >= 1, `deferredTileCount must be >= 1 (got ${defU32[0]})`);
      assert.equal(defU32[1], 1, `overflowLaneCount must equal 1 (got ${defU32[1]})`);
    }

    // 1B. capacity + 1 (65 pixels) AND full 2 tiles (128 pixels) with maxDeferredSlices = 1 -> ALL settle cleanly!
    let cap65DeferredTiles = 0;
    let full128Overflow = 0;
    for (const [label, active65Only, expectedActive] of [["cap65-spill", true, 65], ["full128-spill", false, 128]]) {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      clearDepth65(cmd.gpu_encoder, active65Only);
      const res = continuation.encodeFrame(cmd, query, materials, globalsHole, argsTwoTiles, 2, 6, shadowOpts, undefined, 1);
      assert.ok(res && res.deferredStatus);
      const outSnap = buf(`${label}-rec`, 2 * GLASS_TRACE_TILE_BYTES, GPUBufferUsage.COPY_SRC);
      const remSnap = buf(`${label}-rem`, GLASS_ALPHA_ARGS_BYTES, GPUBufferUsage.COPY_SRC);
      const defSnap = buf(`${label}-def`, 16, GPUBufferUsage.COPY_SRC);
      cmd.copyBufferToBuffer(records, 0, outSnap, 0, 2 * GLASS_TRACE_TILE_BYTES);
      cmd.copyBufferToBuffer(res.finalArgs.buffer, res.finalArgs.offset, remSnap, 0, GLASS_ALPHA_ARGS_BYTES);
      cmd.copyBufferToBuffer(res.deferredStatus.buffer, res.deferredStatus.offset, defSnap, 0, 16);
      cmd.finish();
      await cmd.gpuDone;
      const recU32 = await readBufferU32(device, outSnap);
      const recF32 = new Float32Array(recU32.buffer);
      const remU32 = await readBufferU32(device, remSnap);
      const defU32 = await readBufferU32(device, defSnap);
      assert.equal(remU32[3], 0, `${label}: zero remaining pending jobs after spill`);
      let settled = 0, blocked = 0;
      const stride = GLASS_TRACE_RECORD_BYTES / 4;
      for (let lane = 0; lane < 128; lane++) {
        const code = recU32[lane * stride + 1];
        if (code === 0) {
          assert.equal(recU32[lane * stride + 13], 5);
          assert.ok(Math.abs(recF32[lane * stride + 12] - expectedDist) < 1e-4);
          settled++;
        } else if (code === GLASS_BLOCKED) {
          blocked++;
        } else {
          assert.fail(`${label}: unexpected code 0x${code.toString(16)} at lane ${lane}`);
        }
      }
      assert.equal(settled, expectedActive, `${label}: every logical pixel must complete exactly once`);
      assert.equal(blocked, 128 - expectedActive);
      if (active65Only) cap65DeferredTiles = defU32[0];
      else full128Overflow = defU32[1];
    }

    // 1C. Budget exhaustion (waves = 4 on 5-layer hole stack) -> stays GLASS_UNRESOLVED, remaining > 0
    let exhaustedPending = 0;
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      clearDepth65(cmd.gpu_encoder, true);
      const res = continuation.encodeFrame(cmd, query, materials, globalsHole, argsTwoTiles, 1, 4, shadowOpts, undefined, 0);
      assert.ok(res);
      const outSnap = buf("budget4-rec", GLASS_TRACE_TILE_BYTES, GPUBufferUsage.COPY_SRC);
      const remSnap = buf("budget4-rem", GLASS_ALPHA_ARGS_BYTES, GPUBufferUsage.COPY_SRC);
      cmd.copyBufferToBuffer(records, 0, outSnap, 0, GLASS_TRACE_TILE_BYTES);
      cmd.copyBufferToBuffer(res.finalArgs.buffer, res.finalArgs.offset, remSnap, 0, GLASS_ALPHA_ARGS_BYTES);
      cmd.finish();
      await cmd.gpuDone;
      const recU32 = await readBufferU32(device, outSnap);
      const remU32 = await readBufferU32(device, remSnap);
      exhaustedPending = remU32[3];
      assert.equal(exhaustedPending, 64, "4 waves on 5-layer stack must retain all 64 unresolved pixels");
      const stride = GLASS_TRACE_RECORD_BYTES / 4;
      for (let lane = 0; lane < 64; lane++) {
        assert.equal(recU32[lane * stride + 1], GLASS_UNRESOLVED, "budget exhaustion must stay GLASS_UNRESOLVED");
      }
    }

    // 1D. No-candidates control: ray hits non-alpha opaque panel at y = 4.5 (ordinal 6)
    // Verify 0 paused, 0 overflow, bit-exact match with solidGlassTraceWgsl(false)!
    {
      const refPipe = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: solidGlassTraceWgsl(false) }), entryPoint: "main" },
      });
      const globalsNoAlpha = [
        { buffer: paramsNoAlpha }, gbuf.createView(), depth.createView(), opaqueDepth.createView(),
        tiles.createView(), { buffer: records }, { buffer: envBuf },
      ].map((resource, binding) => ({ binding, resource }));
      const globalsNoAlphaRef = [
        { buffer: paramsNoAlpha }, gbuf.createView(), depth.createView(), opaqueDepth.createView(),
        tiles.createView(), { buffer: recordsRef }, { buffer: envBuf },
      ].map((resource, binding) => ({ binding, resource }));
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      clearDepth65(cmd.gpu_encoder, false);
      const coreRef = query.encodeInlineCore8ShadowGroup(cmd, refPipe.getBindGroupLayout(1), shadowOpts);
      assert.ok(coreRef);
      const refPass = cmd.gpu_encoder.beginComputePass();
      refPass.setPipeline(refPipe);
      refPass.setBindGroup(0, device.createBindGroup({ layout: refPipe.getBindGroupLayout(0), entries: globalsNoAlphaRef }));
      refPass.setBindGroup(1, coreRef);
      refPass.dispatchWorkgroupsIndirect(argsTwoTiles, 0);
      refPass.end();
      const res = continuation.encodeFrame(cmd, query, materials, globalsNoAlpha, argsTwoTiles, 2, 6, shadowOpts, undefined, 1);
      assert.ok(res && res.deferredStatus);
      const remSnap = buf("noalpha-rem", GLASS_ALPHA_ARGS_BYTES, GPUBufferUsage.COPY_SRC);
      const defSnap = buf("noalpha-def", 16, GPUBufferUsage.COPY_SRC);
      cmd.copyBufferToBuffer(res.finalArgs.buffer, res.finalArgs.offset, remSnap, 0, GLASS_ALPHA_ARGS_BYTES);
      cmd.copyBufferToBuffer(res.deferredStatus.buffer, res.deferredStatus.offset, defSnap, 0, 16);
      cmd.finish();
      await cmd.gpuDone;
      const got = await readBufferU32(device, records, 0, 2 * GLASS_TRACE_TILE_BYTES);
      const exp = await readBufferU32(device, recordsRef, 0, 2 * GLASS_TRACE_TILE_BYTES);
      const rem = await readBufferU32(device, remSnap);
      const def = await readBufferU32(device, defSnap);
      assert.equal(rem[3], 0, "no-candidates: 0 pending");
      assert.equal(def[0], 0, "no-candidates: 0 deferred tiles");
      assert.equal(def[1], 0, "no-candidates: 0 overflow lanes");
      assert.deepEqual(got, exp, "no-candidates continuation output must match solidGlassTraceWgsl(false) bit-for-bit");
    }

    // 1E. Closed state on SolidGlassRefractionPass (0 B continuation scratch when !hasMaskedMaterials)
    glassPass = new SolidGlassRefractionPass(device, accounting);
    await glassPass.prepare({ withCwbvh: true, withFog: false, lightingTerms: false, withSharc: false });
    const hdrIn = tex("rgba16float", W, H, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC);
    const hdrOut = tex("rgba16float", W, H, GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC);
    const eyeVP = new Float32Array([0, 0, 1, 0, 1000, 0, 0, 0, 0, 1000, 0, 0, -250, -500, 0, 1]);
    const eyeInvVP = new Float32Array([0, 0.0005, 0, 0, 0, 0, 0.0005, 0, 1, 0, 0, 0, 0, 0.25, 0.5, 1]);
    const baseEncode = (cmd, extra = {}) => glassPass.encode({
      command: cmd,
      width: W,
      height: H,
      inverseViewProjection: eyeInvVP,
      viewProjection: eyeVP,
      cameraPosition: [-1, 0.25, 0.5],
      preExposure: 1.0,
      sunDirection: [0, 1, 0],
      sunActive: false,
      sunIrradiance: [0, 0, 0],
      skyScale: 0,
      glassGbuf: gbuf,
      glassDepth: depth,
      opaqueHdr: hdrIn,
      opaqueDepth,
      outputHdr: hdrOut,
      shadowQuery: query,
      shadowOpticsBuffer: optics,
      maxActiveTilesHint: 2,
      ...extra,
    });
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      clearDepth65(cmd.gpu_encoder, false);
      assert.equal(baseEncode(cmd, { hasMaskedMaterials: false, coverageMaterials: null }), true);
      cmd.finish();
      await cmd.gpuDone;
      assert.equal(glassPass.lastAlphaContinuationTelemetry.active, false);
      assert.equal(glassPass.lastAlphaContinuationTelemetry.scratchBytes, 0, "closed state must allocate 0 B continuation scratch");
    }
    const bytesClosed = glassPass.allocatedBytes;
    await glassPass.prepare({
      withCwbvh: true, withFog: false, lightingTerms: false, withSharc: false,
      alphaContinuation: { tileCapacity: 1, bankCount, waveCapacity: 6, maxDeferredTiles: 64 },
    });
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      clearDepth65(cmd.gpu_encoder, false);
      const ok = baseEncode(cmd, {
        hasMaskedMaterials: true,
        coverageMaterials: { materials, revision: 1, identity: 1, acquireVtQueryFeedback: () => undefined },
        alphaContinuationTileCapacity: 1,
        alphaContinuationWaves: 6,
        alphaContinuationMaxDeferredSlices: 1,
      });
      assert.equal(ok, true);
      cmd.finish();
      await cmd.gpuDone;
      assert.equal(glassPass.lastAlphaContinuationTelemetry.active, true);
      assert.ok(glassPass.lastAlphaContinuationTelemetry.scratchBytes > 0);
      assert.equal(glassPass.lastAlphaContinuationTelemetry.encodedSlices, 2);
    }
    const bytesActive = glassPass.allocatedBytes;
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      clearDepth65(cmd.gpu_encoder, false);
      assert.equal(baseEncode(cmd, { hasMaskedMaterials: false, coverageMaterials: null }), true);
      cmd.finish();
      await cmd.gpuDone;
      await device.queue.onSubmittedWorkDone();
      assert.equal(glassPass.lastAlphaContinuationTelemetry.active, false);
      assert.equal(glassPass.lastAlphaContinuationTelemetry.scratchBytes, 0, "disabling masked materials must retire continuation to 0 B");
      assert.equal(glassPass.allocatedBytes, bytesClosed);
    }

    // 1F. ABBA multi-slice timing + empty-slice component attribution (pass split/copies vs empty waves vs 2-route materials)
    let abba = null;
    if (device.features.has("timestamp-query")) {
      const measurePairAbba = async (globals, totalTiles, label, matOwner, legA, legB) => {
        const legs = Array.from({ length: 3 }, () => [legA, legB, legB, legA]).flat();
        const qset = device.createQuerySet({ type: "timestamp", count: legs.length * 2 });
        const resolved = buf(`ts-${label}`, legs.length * 16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
        const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        const encodeMs = [];
        try {
          clearDepth65(cmd.gpu_encoder, false);
          continuation.encodeFrame(cmd, query, matOwner, globals, argsTwoTiles, totalTiles, legA.waves, shadowOpts, undefined, legA.defSlices);
          continuation.encodeFrame(cmd, query, matOwner, globals, argsTwoTiles, totalTiles, legB.waves, shadowOpts, undefined, legB.defSlices);
          for (const [i, cfg] of legs.entries()) {
            cmd.gpu_encoder.beginComputePass({ timestampWrites: { querySet: qset, beginningOfPassWriteIndex: i * 2 } }).end();
            const t0 = performance.now();
            continuation.encodeFrame(cmd, query, matOwner, globals, argsTwoTiles, totalTiles, cfg.waves, shadowOpts, undefined, cfg.defSlices);
            encodeMs.push(performance.now() - t0);
            cmd.gpu_encoder.beginComputePass({ timestampWrites: { querySet: qset, endOfPassWriteIndex: i * 2 + 1 } }).end();
          }
          cmd.gpu_encoder.resolveQuerySet(qset, 0, legs.length * 2, resolved, 0);
          cmd.finish();
          await cmd.gpuDone;
          const ticks = new BigUint64Array((await readBufferU32(device, resolved)).buffer);
          const gpuMs = legs.map((_, i) => Number(ticks[i * 2 + 1] - ticks[i * 2]) / 1e6);
          const diff = (vals) => Array.from({ length: legs.length / 4 }, (_, g) =>
            Number(((vals[g * 4 + 1] + vals[g * 4 + 2] - vals[g * 4] - vals[g * 4 + 3]) * 0.5).toFixed(4))
          );
          const isB = (i) => i % 4 === 1 || i % 4 === 2;
          const legAMean = gpuMs.filter((_, i) => !isB(i)).reduce((a, b) => a + b, 0) / 6;
          const legBMean = gpuMs.filter((_, i) => isB(i)).reduce((a, b) => a + b, 0) / 6;
          const encAMean = encodeMs.filter((_, i) => !isB(i)).reduce((a, b) => a + b, 0) / 6;
          const encBMean = encodeMs.filter((_, i) => isB(i)).reduce((a, b) => a + b, 0) / 6;
          return {
            legAMeanGpuMs: Number(legAMean.toFixed(4)),
            legBMeanGpuMs: Number(legBMean.toFixed(4)),
            legAMeanEncodeMs: Number(encAMean.toFixed(4)),
            legBMeanEncodeMs: Number(encBMean.toFixed(4)),
            abbaDeltaGpuMs: diff(gpuMs),
            abbaDeltaEncodeMs: diff(encodeMs),
          };
        } finally {
          if (!cmd.closed) cmd.abort();
          qset.destroy();
        }
      };
      const globalsNoAlpha = [
        { buffer: paramsNoAlpha }, gbuf.createView(), depth.createView(), opaqueDepth.createView(),
        tiles.createView(), { buffer: records }, { buffer: envBuf },
      ].map((resource, binding) => ({ binding, resource }));

      // Build a 2-route coverage-only GiSceneMaterials (2 distinct bindingSet IDs) to measure multi-route dispatch cost.
      const matMask2 = new StandardMaterial();
      matMask2.texture_albedo = Texture.fromImageSource(maskImage.source);
      matMask2.transparency_mode = TransparencyMode.AlphaTested;
      matMask2.alpha_cutoff = 0.25;
      const materials2Route = await GiSceneMaterials.create(
        device,
        { publication: { materialSlotCount: 3 }, valid: true, isCurrent: () => true, release() {}, releaseAfter: () => Promise.resolve() },
        [
          { slot: 0, bindingSet: 0, material: null, materialConstants: null, coverage: null, coverageConstants: null, emissionBound: 0 },
          { slot: 1, bindingSet: maskSet.id, material: null, materialConstants: null, coverage: resolvedMask.coverage, coverageConstants: covConsts, emissionBound: 0 },
          { slot: 2, bindingSet: maskSet.id + 1, material: null, materialConstants: null, coverage: resolvedMask.coverage, coverageConstants: covConsts, emissionBound: 0 },
        ],
        16384,
        8 * 1024 * 1024,
        accounting,
        true
      );
      try {
        assert.deepEqual(materials2Route.routeCounts, [0, 2], "2-route coverage materials must compile 2 coverage routes");
        const noCandTotal = await measurePairAbba(globalsNoAlpha, 4, "noalpha-total", materials, { defSlices: 0, waves: 6 }, { defSlices: 3, waves: 6 });
        const noCandSliceShellOnly = await measurePairAbba(globalsNoAlpha, 4, "noalpha-shell", materials, { defSlices: 0, waves: 0 }, { defSlices: 3, waves: 0 });
        const noCandPass0WavesOnly = await measurePairAbba(globalsNoAlpha, 4, "noalpha-p0w6", materials, { defSlices: 0, waves: 0 }, { defSlices: 0, waves: 6 });
        const noCand3SliceWavesOnly = await measurePairAbba(globalsNoAlpha, 4, "noalpha-s3w6", materials, { defSlices: 3, waves: 0 }, { defSlices: 3, waves: 6 });
        const noCand2RouteTotal = await measurePairAbba(globalsNoAlpha, 4, "noalpha-2r-total", materials2Route, { defSlices: 0, waves: 6 }, { defSlices: 3, waves: 6 });
        const active5Layer = await measurePairAbba(globalsHole, 4, "active", materials, { defSlices: 0, waves: 6 }, { defSlices: 3, waves: 6 });
        abba = {
          noCandidates: {
            wavesPerSlice: 6,
            leg0SliceMeanGpuMs: noCandTotal.legAMeanGpuMs,
            leg4SliceMeanGpuMs: noCandTotal.legBMeanGpuMs,
            extra3SlicesAbbaGpuMs: noCandTotal.abbaDeltaGpuMs,
            extra3SlicesAbbaEncodeMs: noCandTotal.abbaDeltaEncodeMs,
          },
          emptySliceAttribution: {
            shell3SlicesZeroWaves: noCandSliceShellOnly,
            pass0SixEmptyWaves: noCandPass0WavesOnly,
            fourSlices24EmptyWavesVs0Waves: noCand3SliceWavesOnly,
            twoRouteExtra3Slices: noCand2RouteTotal,
          },
          active5Layer: {
            wavesPerSlice: 6,
            leg0SliceMeanGpuMs: active5Layer.legAMeanGpuMs,
            leg4SliceMeanGpuMs: active5Layer.legBMeanGpuMs,
            extra3SlicesAbbaGpuMs: active5Layer.abbaDeltaGpuMs,
            extra3SlicesAbbaEncodeMs: active5Layer.abbaDeltaEncodeMs,
          },
        };
      } finally {
        await device.queue.onSubmittedWorkDone();
        await materials2Route.retire();
      }
    }

      // 1G. High-coverage > 1,024 tiles (1,280 tiles = 81,920 px > old 3.2% 1080p cap!) non-truncation proof:
      //     Using tileCapacity = 256 without explicit maxDeferredSlices forces dynamic scaling to >= 4 deferred slices
      //     (exceeding old DEFAULT_MAX_DEFERRED_SLICES=3) and MUST leave 0 pixels stuck in GLASS_DEFERRED!
      let highCoverageResult = null;
      {
        const hcW = 320, hcH = 256; // 40 x 32 = 1,280 8x8 tiles (81,920 glass pixels)
        const hcTiles = (hcW / 8) * (hcH / 8);
        const hcPass = new SolidGlassRefractionPass(device, accounting);
        const hcGbuf = tex("rgba32uint", hcW, hcH, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
        const hcDepth = tex("depth32float", hcW, hcH, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT);
        const hcOpaqueDepth = tex("depth32float", hcW, hcH, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT);
        const hcHdrIn = tex("rgba16float", hcW, hcH, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC);
        const hcHdrOut = tex("rgba16float", hcW, hcH, GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC);
        const hcRowBytes = Math.ceil((hcW * 16) / 256) * 256;
        const hcGbufInit = new Uint32Array((hcRowBytes / 4) * hcH);
        for (let y = 0; y < hcH; y++) {
          for (let x = 0; x < hcW; x++) {
            const o = y * (hcRowBytes / 4) + x * 4;
            hcGbufInit[o] = 0x00007fff;
            hcGbufInit[o + 1] = 0x00007fff;
            hcGbufInit[o + 2] = 0x00ffffff;
            hcGbufInit[o + 3] = 0xffff0000;
          }
        }
        device.queue.writeTexture({ texture: hcGbuf }, hcGbufInit, { bytesPerRow: hcRowBytes }, [hcW, hcH]);
        const hcOpticsWords = new Uint32Array(opticsWords);
        new Float32Array(hcOpticsWords.buffer)[4] = 0.15; // > 0.05 m solid glass bypasses thin-slab sky shortcut -> forces 100% 3D Core8 trace on all 1,280 tiles!
        const hcOptics = buf("hc-optics", hcOpticsWords.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, hcOpticsWords);
        // Camera rays point +X through the 5-layer hole stack (y = 0.25, z = 0.5) for ALL 1,280 tiles!
        const hcInvVP = new Float32Array([0, 0.0005, 0, 0, 0, 0, 0.0005, 0, 1, 0, 0, 0, 0, 0.25, 0.5, 1]);
        const hcVP = new Float32Array([0, 0, 1, 0, 1000, 0, 0, 0, 0, 1000, 0, 0, -250, -500, 0, 1]);
        try {
          await hcPass.prepare({
            withCwbvh: true, withFog: false, lightingTerms: false, withSharc: false,
            alphaContinuation: { tileCapacity: 256, bankCount, waveCapacity: 6, maxDeferredTiles: hcTiles },
          });
          let capturedRecords = null;
          for (let frame = 0; frame < 6; frame++) {
            const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
            const rpass = cmd.gpu_encoder.beginRenderPass({
              colorAttachments: [],
              depthStencilAttachment: { view: hcDepth.createView(), depthClearValue: 0.5, depthLoadOp: "clear", depthStoreOp: "store" },
            });
            rpass.end();
            const rpassOp = cmd.gpu_encoder.beginRenderPass({
              colorAttachments: [],
              depthStencilAttachment: { view: hcOpaqueDepth.createView(), depthClearValue: 0.0, depthLoadOp: "clear", depthStoreOp: "store" },
            });
            rpassOp.end();
            const ok = hcPass.encode({
              command: cmd,
              width: hcW,
              height: hcH,
              inverseViewProjection: hcInvVP,
              viewProjection: hcVP,
              cameraPosition: [-1, 0.25, 0.5],
              preExposure: 1.0,
              sunDirection: [0, 1, 0],
              sunActive: false,
              sunIrradiance: [0, 0, 0],
              skyScale: 0,
              glassGbuf: hcGbuf,
              glassDepth: hcDepth,
              opaqueHdr: hcHdrIn,
              opaqueDepth: hcOpaqueDepth,
              outputHdr: hcHdrOut,
              shadowQuery: query,
              shadowOpticsBuffer: hcOptics,
              maxActiveTilesHint: hcTiles,
              hasMaskedMaterials: true,
              coverageMaterials: { materials, revision: 1, identity: 1, acquireVtQueryFeedback: () => undefined },
              alphaContinuationTileCapacity: 256,
              alphaContinuationWaves: 6,
              onAlphaContinuationEncoded: (_res, recBuf) => { capturedRecords = recBuf; },
            });
            assert.equal(ok, true, "high-coverage encode must succeed");
            cmd.finish();
            await cmd.gpuDone;
            // Allow microtask readback to update dynamic deferred slice count
            await new Promise((r) => setTimeout(r, 10));
          }
          const tel = { ...hcPass.lastAlphaContinuationTelemetry };
          assert.ok(tel.deferredSlices >= 4, `High-coverage 1,280 tiles (cap=256) must scale beyond old 3-slice cap, got ${JSON.stringify(tel)}`);
          assert.ok(capturedRecords !== null);
          const totalPixels = hcTiles * 64;
          const countPipe = await device.createComputePipelineAsync({
            layout: "auto",
            compute: {
              module: device.createShaderModule({
                code: /* wgsl */ `
                  @group(0) @binding(0) var<storage, read> recs: array<vec4u>;
                  @group(0) @binding(1) var<storage, read_write> counts: array<atomic<u32>>;
                  @compute @workgroup_size(64)
                  fn main(@builtin(global_invocation_id) id: vec3u) {
                    if (id.x >= ${totalPixels}u) { return; }
                    let base = id.x * 5u;
                    let code = recs[base].y;
                    let ord = recs[base + 3u].y;
                    if (code == ${GLASS_DEFERRED}u) { atomicAdd(&counts[0], 1u); }
                    else if (code == ${GLASS_UNRESOLVED}u) { atomicAdd(&counts[1], 1u); }
                    else if (ord == 5u) { atomicAdd(&counts[2], 1u); }
                  }
                `
              }),
              entryPoint: "main"
            }
          });
          const countBuf = buf("hc-counts", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
          const countEnc = device.createCommandEncoder();
          countEnc.clearBuffer(countBuf);
          const countPass = countEnc.beginComputePass();
          countPass.setPipeline(countPipe);
          countPass.setBindGroup(0, device.createBindGroup({
            layout: countPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: capturedRecords } },
              { binding: 1, resource: { buffer: countBuf } }
            ]
          }));
          countPass.dispatchWorkgroups(Math.ceil(totalPixels / 64));
          countPass.end();
          device.queue.submit([countEnc.finish()]);
          const [deferredStuck, unresolvedCount, settledBacking] = await readBufferU32(device, countBuf);
          assert.equal(deferredStuck, 0, `High-coverage 1,280 tiles must leave 0 GLASS_DEFERRED pixels, got ${deferredStuck} (tel=${JSON.stringify(tel)})`);
          assert.equal(unresolvedCount, 0, `High-coverage 1,280 tiles must leave 0 GLASS_UNRESOLVED pixels, got ${unresolvedCount}`);
          assert.equal(settledBacking, totalPixels, `All ${totalPixels} high-coverage glass pixels must settle to opaque backing instance 5, got ${settledBacking}`);
          highCoverageResult = {
            viewport: `${hcW}x${hcH}`,
            activeTiles: hcTiles,
            totalPixels,
            tileCapacity: tel.tileCapacity,
            encodedSlices: tel.encodedSlices,
            deferredSlices: tel.deferredSlices,
            lastDeferredTiles: tel.lastDeferredTiles,
            deferredStuck,
            settledBacking,
          };
        } finally {
          await device.queue.onSubmittedWorkDone();
          hcPass.destroy();
        }
      }

      return {
      coverageOnlyRoutes: materials.routeCounts,
      coldStartCompileMs: Number(coldStartCompileMs.toFixed(2)),
      scratchBytesTile1: continuation.byteLength,
      passBytesClosed: bytesClosed,
      passBytesActive: bytesActive,
      capacityPlus1DeferredTiles: cap65DeferredTiles,
      full128OverflowLanes: full128Overflow,
      budgetExhaustedPending: exhaustedPending,
      noCandidatesBitExact: true,
      abbaMultiSlice: abba,
      highCoverageNonTruncation: highCoverageResult,
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    glassPass?.destroy();
    await continuation?.retire();
    await materials?.retire();
    await query?.retire();
    for (const l of leases) l.release();
    residency.destroy();
    maskImage?.source.close();
    maskImage?.preparation.dispose();
    for (const b of owned) b.destroy();
    products.destroy();
    graphics.destroy();
  }
}

async function runPart2ProductionRenderer() {
  const W = 256, H = 192;
  const rowBytes = W * 4;
  const images = [];

  // Alpha texture A: left half (u < 0.5) = transparent hole (alpha=0), right half (u >= 0.5) = opaque RED!
  const texA = await authoredTexture("base-color-srgb", (x, _y, size) =>
    x < size / 2 ? [255, 20, 20, 0] : [255, 20, 20, 255], 16
  );
  // Alpha texture B (for publication switch): INVERTED! left half = opaque RED, right half = transparent hole!
  const texB = await authoredTexture("base-color-srgb", (x, _y, size) =>
    x < size / 2 ? [255, 20, 20, 255] : [255, 20, 20, 0], 16
  );

  const runMode = async (giEnabled, testPublicationSwitch) => {
    const canvas = new OffscreenCanvas(W, H);
    const renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: giEnabled },
      imageTextureKernels: await evaluationImageKernels(),
    });
    const errors = [];
    let target;
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
      renderer.resize(W, H);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = false;
      renderer.setToneMapping("neutral");
      target = renderer.device.createTexture({
        size: [W, H],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });

      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(false);

      // Refracting solid glass wedge prism at (0, 1.5, 1.0), front face z=+1.35, back face centered at z=+0.75
      // tilted 18 deg (halfW=1.0, halfH=0.72 fills entire camera frustum with zero side-wall TIR ghosting)
      // so normal-incidence -Z rays refract along d_air = (-0.1670, 0, -0.9860) via 3D Core8 CWBVH-8.
      const glassMat = new StandardMaterial();
      glassMat.diffuse_color.set(1, 1, 1, 1);
      glassMat.roughness_factor = 0.02;
      glassMat.metallic_factor = 0;
      glassMat.ior = 1.5;
      glassMat.transmission_factor = 1.0;
      glassMat.attenuation_color.set(1, 1, 1, 1);
      glassMat.attenuation_distance = 100.0;
      glassMat.thickness_factor = 0.5;
      const prism = Mesh.from(buildWedgePrismGeometry(1.0, 0.72, 0.35, -0.25, (18 * Math.PI) / 180), glassMat);
      prism.position.set(0, 1.5, 1.0);
      scene.add(prism);

      const leafMat = new StandardMaterial();
      leafMat.diffuse_color.set(1.0, 0.05, 0.05, 1.0);
      leafMat.emissive_factor.set(2.8, 0.04, 0.04, 1.0);
      leafMat.roughness_factor = 0.8;
      leafMat.texture_albedo = texA;
      leafMat.transparency_mode = TransparencyMode.AlphaTested;
      leafMat.alpha_cutoff = 0.5;
      leafMat.draw_side = DrawSide.Double;

      const backMat = new StandardMaterial();
      backMat.diffuse_color.set(0.05, 1.0, 0.1, 1.0);
      backMat.emissive_factor.set(0.04, 2.8, 0.08, 1.0);
      backMat.roughness_factor = 0.8;
      backMat.draw_side = DrawSide.Double;

      // Center refracted ray exits prism back face at (0, 1.5, 0.75) along (-0.1670, 0, -0.9860).
      // Panel basis: local +Z faces prism (+sinY, 0, +cosY), local +X points right (+cosY, 0, -sinY), +Y up.
      const bendX = -0.1670, bendZ = -0.9860;
      const yaw = Math.atan2(-bendX, -bendZ);
      const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
      const refrCenter = (t, rightOffset = 0, upOffset = 0) => [
        bendX * t + cosY * rightOffset,
        1.5 + upOffset,
        0.75 + bendZ * t - sinY * rightOffset,
      ];
      const panelMatrix = (pos, scaleX = 1, rot90 = false) => {
        const rx = cosY * scaleX, ry = 0, rz = -sinY * scaleX;
        const ux = 0, uy = 1, uz = 0;
        const fx = sinY, fy = 0, fz = cosY;
        if (!rot90) {
          return new Float32Array([
            rx, ry, rz, 0,
            ux, uy, uz, 0,
            fx, fy, fz, 0,
            pos[0], pos[1], pos[2], 1,
          ]);
        }
        // Roll +90 deg around local +Z: new X = old Y (up), new Y = -old X (left)
        return new Float32Array([
          ux, uy, uz, 0,
          -rx, -ry, -rz, 0,
          fx, fy, fz, 0,
          pos[0], pos[1], pos[2], 1,
        ]);
      };

      const leafMeshes = [];
      // Top-left (right=-0.50, up=+0.50): Standard UV 2-layer stacked alpha panel (t=2.60 and t=2.72)
      //   u < 0.5 (left) = HOLE -> GREEN; u >= 0.5 (right) = OPAQUE -> RED
      const quadStd = buildTexturedQuadGeometry(1.50, 0.90, "r018-leaf-std");
      for (const dt of [2.60, 2.72]) {
        const m = Mesh.from(quadStd, leafMat, panelMatrix(refrCenter(dt, -0.50, 0.50), 1, false));
        leafMeshes.push(m);
        scene.add(m);
      }
      // Bottom-left (right=-0.50, up=-0.50): MIRRORED UV (scaleX = -1, flipped winding)
      //   Left = OPAQUE -> RED; Right = HOLE -> GREEN
      {
        const m = Mesh.from(quadStd, leafMat, panelMatrix(refrCenter(2.60, -0.50, -0.50), -1, false));
        leafMeshes.push(m);
        scene.add(m);
      }
      // Right column (right=+0.85, up=0): ROTATED 90 deg
      //   Local +X points UP -> Top half (u >= 0.5) = OPAQUE -> RED; Bottom half (u < 0.5) = HOLE -> GREEN
      {
        const quadRot = buildTexturedQuadGeometry(1.90, 1.00, "r018-leaf-rot");
        const m = Mesh.from(quadRot, leafMat, panelMatrix(refrCenter(2.60, 0.85, 0), 1, true));
        leafMeshes.push(m);
        scene.add(m);
      }
      // Backing emissive green wall behind ALL alpha panels at t = 3.50
      {
        const backing = Mesh.from(new BoxGeometry(8.0, 5.0, 0.1), backMat, panelMatrix(refrCenter(3.50, 0, 0), 1, false));
        scene.add(backing);
      }

      const camera = new PerspectiveCamera({ aspect: W / H, fov: 36 });
      camera.position.set(0, 1.5, 3.2);
      camera.lookAt({ x: 0, y: 1.5, z: 1.0 });
      camera.update();
      const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: false });

      const getNativePub = () => {
        const nm = renderer._graphics?.render_world_if_created?.runtime(scene)?.nativeMaterials;
        return { id: nm?.identity ?? -1, rev: nm?.revision ?? 0 };
      };

      const drawN = async (n = 1) => {
        const goal = renderer.frame_count + n;
        const deadline = performance.now() + 60000;
        while (renderer.frame_count < goal) {
          assert.ok(performance.now() < deadline, `timeout waiting for frame (gi=${giEnabled})`);
          renderer.render(view);
          await new Promise((r) => setTimeout(r, 8));
        }
        await renderer.device.queue.onSubmittedWorkDone();
        assert.deepEqual(errors, [], `GPU validation errors: ${errors.join("; ")}`);
      };

      await renderer.prepare(scene);
      // Wait for Core8 shadowQuery + same-gen coverageMaterials + SolidGlassAlphaContinuation pipeline ready
      const waitReady = async () => {
        const deadline = performance.now() + 30000;
        while (performance.now() < deadline) {
          await drawN(2);
          const world = renderer.worldStates?.get(scene);
          const vs = [...renderer.viewStates.values()].at(-1);
          const owner = giEnabled ? world?.gi : world?.shadowAccel;
          const queryReady = owner?.activeShadowQuery?.shadowInlineReady === true;
          const active = vs?.solidGlassRefraction?.lastAlphaContinuationTelemetry?.active === true;
          if (queryReady && active) {
            await drawN(2);
            return { world, vs };
          }
        }
        const world = renderer.worldStates?.get(scene);
        const vs = [...renderer.viewStates.values()].at(-1);
        throw new Error(
          `Alpha continuation never became active (gi=${giEnabled}, hasGi=${!!world?.gi}, hasShadowAccel=${!!world?.shadowAccel}, ` +
          `queryReady=${!!(giEnabled ? world?.gi : world?.shadowAccel)?.activeShadowQuery?.shadowInlineReady}, ` +
          `telemetry=${JSON.stringify(vs?.solidGlassRefraction?.lastAlphaContinuationTelemetry)})`
        );
      };

      const { world, vs } = await waitReady();
      if (giEnabled) {
        assert.ok(world.gi !== null && world.shadowAccel === null, "GI ON must use GiRenderer and retire ShadowAccelerationOwner");
      } else {
        assert.ok(world.gi === null && world.shadowAccel !== null, "GI OFF must use ShadowAccelerationOwner with null GiRenderer");
      }

      const captureRgba = async (tag) => {
        const read = renderer.device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = renderer.device.createCommandEncoder();
        enc.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: rowBytes }, [W, H]);
        renderer.device.queue.submit([enc.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8ClampedArray(read.getMappedRange().slice(0));
        read.unmap();
        read.destroy();
        const preview = new OffscreenCanvas(W, H);
        preview.getContext("2d").putImageData(new ImageData(bytes, W, H), 0, 0);
        const png = new Uint8Array(await (await preview.convertToBlob({ type: "image/png" })).arrayBuffer());
        images.push({ name: tag, png: btoa(String.fromCharCode(...png)) });
        const region = (x0, y0, x1, y1) => {
          let r = 0, g = 0, b = 0, n = 0;
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const o = (y * W + x) * 4;
              r += bytes[o]; g += bytes[o + 1]; b += bytes[o + 2]; n++;
            }
          }
          return [Number((r / n).toFixed(1)), Number((g / n).toFixed(1)), Number((b / n).toFixed(1))];
        };
        // Verified refracted ROIs inside prism (x in [24..232], y in [16..176]):
        // - Standard top-left: left=HOLE (GREEN), right=OPAQUE (RED)
        // - Mirrored bottom-left: left=OPAQUE (RED), right=HOLE (GREEN)
        // - Rotated 90 deg right column: top=OPAQUE (RED), bottom=HOLE (GREEN)
        const ascii = [];
        for (let gy = 0; gy < 24; gy++) {
          let row = "";
          for (let gx = 0; gx < 32; gx++) {
            const c = region(gx * 8, gy * 8, (gx + 1) * 8, (gy + 1) * 8);
            if (c[0] > c[1] * 1.35 && c[0] > 90) row += "R";
            else if (c[1] > c[0] * 1.35 && c[1] > 90) row += "G";
            else if (c[0] > 130 && c[1] > 130) row += "Y";
            else row += ".";
          }
          ascii.push(`${String(gy * 8).padStart(3, "0")}:${row}`);
        }
        return {
          stdHole: region(74, 58, 100, 84),
          stdSolid: region(108, 58, 132, 84),
          mirSolid: region(74, 104, 100, 132),
          mirHole: region(112, 104, 138, 132),
          rotSolid: region(152, 58, 184, 84),
          rotHole: region(152, 104, 184, 132),
          ascii: "\n" + ascii.join("\n"),
        };
      };

      const initialRois = await captureRgba(giEnabled ? "glass-gi-on" : "glass-gi-off");
      const summaryRois = {
        stdHole: initialRois.stdHole,
        stdSolid: initialRois.stdSolid,
        mirSolid: initialRois.mirSolid,
        mirHole: initialRois.mirHole,
        rotSolid: initialRois.rotSolid,
        rotHole: initialRois.rotHole,
      };
      const expectGreen = (rgb, name) => assert.ok(
        rgb[1] > rgb[0] * 1.6 && rgb[1] > 80,
        `gi=${giEnabled}: ${name} must refract GREEN backing through hole, got ${JSON.stringify(summaryRois)}${initialRois.ascii}`
      );
      const expectRed = (rgb, name) => assert.ok(
        rgb[0] > rgb[1] * 1.6 && rgb[0] > 80,
        `gi=${giEnabled}: ${name} must refract RED opaque leaf, got ${JSON.stringify(summaryRois)}${initialRois.ascii}`
      );
      expectGreen(initialRois.stdHole, "stdHole");
      expectRed(initialRois.stdSolid, "stdSolid");
      expectRed(initialRois.mirSolid, "mirSolid");
      expectGreen(initialRois.mirHole, "mirHole");
      expectRed(initialRois.rotSolid, "rotSolid");
      expectGreen(initialRois.rotHole, "rotHole");

      const telemetry = { ...vs.solidGlassRefraction.lastAlphaContinuationTelemetry };

      let switchResult = null;
      if (testPublicationSwitch) {
        // 1. Material publication switch: assign a fresh material with inverted alpha texture texB!
        const leafMatB = new StandardMaterial();
        leafMatB.diffuse_color.set(1.0, 0.05, 0.05, 1.0);
        leafMatB.emissive_factor.set(2.8, 0.04, 0.04, 1.0);
        leafMatB.roughness_factor = 0.8;
        leafMatB.texture_albedo = texB;
        leafMatB.transparency_mode = TransparencyMode.AlphaTested;
        leafMatB.alpha_cutoff = 0.5;
        leafMatB.draw_side = DrawSide.Double;
        const prevPub = getNativePub();
        for (const m of leafMeshes) {
          m.material = leafMatB;
        }
        const deadline = performance.now() + 25000;
        let switchedRois = null;
        let lastCandidate = null;
        while (performance.now() < deadline) {
          await drawN(2);
          const curPub = getNativePub();
          const changed = curPub.id !== prevPub.id || curPub.rev !== prevPub.rev;
          if (changed && vs.solidGlassRefraction.lastAlphaContinuationTelemetry.active) {
            const candidate = await captureRgba(giEnabled ? "glass-gi-on-switched" : "glass-gi-off-switched");
            lastCandidate = candidate;
            if (candidate.stdHole[0] > candidate.stdHole[1] * 1.6 && candidate.stdSolid[1] > candidate.stdSolid[0] * 1.6) {
              switchedRois = candidate;
              break;
            }
          }
        }
        assert.ok(
          switchedRois !== null,
          `gi=${giEnabled}: material publication switch did not flip glass alpha output (prev=${JSON.stringify(prevPub)}, cur=${JSON.stringify(getNativePub())}, last=${JSON.stringify(lastCandidate ? { stdHole: lastCandidate.stdHole, stdSolid: lastCandidate.stdSolid, mirSolid: lastCandidate.mirSolid, mirHole: lastCandidate.mirHole, rotSolid: lastCandidate.rotSolid, rotHole: lastCandidate.rotHole } : null)})${lastCandidate?.ascii ?? ""}`
        );
        assert.ok(switchedRois.mirSolid[1] > switchedRois.mirSolid[0] * 1.6 && switchedRois.mirSolid[1] > 80,
          `gi=${giEnabled}: switched mirrored solid must flip to GREEN hole, got ${JSON.stringify(switchedRois)}`);
        assert.ok(switchedRois.mirHole[0] > switchedRois.mirHole[1] * 1.6 && switchedRois.mirHole[0] > 80,
          `gi=${giEnabled}: switched mirrored hole must flip to RED solid, got ${JSON.stringify(switchedRois)}`);
        assert.ok(switchedRois.rotSolid[1] > switchedRois.rotSolid[0] * 1.6 && switchedRois.rotSolid[1] > 80,
          `gi=${giEnabled}: switched rotated solid must flip to GREEN hole, got ${JSON.stringify(switchedRois)}`);
        assert.ok(switchedRois.rotHole[0] > switchedRois.rotHole[1] * 1.6 && switchedRois.rotHole[0] > 80,
          `gi=${giEnabled}: switched rotated hole must flip to RED solid, got ${JSON.stringify(switchedRois)}`);

        // 2. Material retirement: remove all masked materials -> coverage & continuation must retire to 0 B!
        const pubBeforeRetire = getNativePub();
        for (const m of leafMeshes) {
          m.material = backMat;
        }
        const retireDeadline = performance.now() + 20000;
        let retiredTelemetry = null;
        while (performance.now() < retireDeadline) {
          await drawN(2);
          const curPub = getNativePub();
          const changed = curPub.id !== pubBeforeRetire.id || curPub.rev !== pubBeforeRetire.rev;
          const t = vs.solidGlassRefraction.lastAlphaContinuationTelemetry;
          if (changed && !t.active && t.scratchBytes === 0) {
            retiredTelemetry = { ...t };
            break;
          }
        }
        assert.ok(retiredTelemetry !== null,
          `gi=${giEnabled}: removing masked materials did not retire continuation to 0 B (before=${JSON.stringify(pubBeforeRetire)}, cur=${JSON.stringify(getNativePub())}, last=${JSON.stringify(vs.solidGlassRefraction.lastAlphaContinuationTelemetry)})`);
        switchResult = {
          prevPub,
          switchedPub: pubBeforeRetire,
          retiredPub: getNativePub(),
          rois: {
            stdHole: switchedRois.stdHole,
            stdSolid: switchedRois.stdSolid,
            mirSolid: switchedRois.mirSolid,
            mirHole: switchedRois.mirHole,
            rotSolid: switchedRois.rotSolid,
            rotHole: switchedRois.rotHole,
          },
          retiredTelemetry,
        };
      }

      return { giEnabled, telemetry, initialRois, switchResult };
    } finally {
      target?.destroy();
      await renderer.destroy();
    }
  };

  // Part 2B — Real Production `Renderer` Full-Frame ABBA (GI OFF & GI ON) at 640x360 (3,600 8x8 tiles > 1,024!):
  //   Compares "noMask" vs "maskedZeroCandidates" (proves 0 empty deferred slices!) and "maskedZeroCandidates" vs "activeMultiSlice"
  //   (proves automatic multi-slice scaling > tileCapacity=1024 without truncation).
  const runFullFrameAbba = async (giEnabled) => {
    const FW = 640, FH = 360; // 80 x 45 = 3,600 8x8 tiles (> 1,024 single-slice capacity!)
    const canvas = new OffscreenCanvas(FW, FH);
    const renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: giEnabled },
      imageTextureKernels: await evaluationImageKernels(),
    });
    const targets = [];
    const errors = [];
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
      renderer.resize(FW, FH);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = false;
      renderer.setToneMapping("neutral");

      const makeSceneView = (mode) => {
        const scene = new Scene();
        scene.physical_environment.setSource("physical");
        scene.physical_environment.setSolarEnabled(false);
        const glassMat = new StandardMaterial();
        glassMat.diffuse_color.set(1, 1, 1, 1);
        glassMat.roughness_factor = 0.02;
        glassMat.ior = 1.5;
        glassMat.transmission_factor = 1.0;
        glassMat.attenuation_color.set(1, 1, 1, 1);
        glassMat.attenuation_distance = 100.0;
        glassMat.thickness_factor = 0.5;
        const prism = Mesh.from(buildWedgePrismGeometry(1.4, 0.9, 0.35, -0.25, (18 * Math.PI) / 180), glassMat);
        prism.position.set(0, 1.5, 1.0);
        scene.add(prism);

        const backMat = new StandardMaterial();
        backMat.diffuse_color.set(0.05, 1.0, 0.1, 1.0);
        backMat.emissive_factor.set(0.04, 2.8, 0.08, 1.0);
        backMat.roughness_factor = 0.8;
        backMat.draw_side = DrawSide.Double;
        const backing = Mesh.from(new BoxGeometry(10.0, 6.0, 0.1), backMat);
        backing.position.set(-0.6, 1.5, -2.8);
        scene.add(backing);

        if (mode === "zero-cand" || mode === "active-multi") {
          const leafMat = new StandardMaterial();
          leafMat.diffuse_color.set(1.0, 0.05, 0.05, 1.0);
          leafMat.emissive_factor.set(2.8, 0.04, 0.04, 1.0);
          leafMat.roughness_factor = 0.8;
          leafMat.texture_albedo = texA;
          leafMat.transparency_mode = TransparencyMode.AlphaTested;
          leafMat.alpha_cutoff = 0.5;
          leafMat.draw_side = DrawSide.Double;
          if (mode === "zero-cand") {
            const off = Mesh.from(buildTexturedQuadGeometry(0.5, 0.5, "r018-glass-off-mask"), leafMat);
            off.position.set(0, 1.5, 12.0); // behind camera -> 0 alpha candidates hit by glass!
            scene.add(off);
          } else {
            // Giant 2-layer alpha panel covering the entire refracted frustum -> > 1,024 tiles overflow Pass 0!
            const q = buildTexturedQuadGeometry(6.0, 4.0, "r018-glass-full-mask");
            const m1 = Mesh.from(q, leafMat);
            m1.position.set(-0.5, 1.5, -1.6);
            const m2 = Mesh.from(q, leafMat);
            m2.position.set(-0.5, 1.5, -1.8);
            scene.add(m1);
            scene.add(m2);
          }
        }
        const camera = new PerspectiveCamera({ aspect: FW / FH, fov: 36 });
        camera.position.set(0, 1.5, 2.5);
        camera.lookAt({ x: 0, y: 1.5, z: 1.0 });
        camera.update();
        const target = renderer.device.createTexture({
          size: [FW, FH],
          format: "rgba8unorm",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        });
        targets.push(target);
        const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: false });
        return { scene, view };
      };

      const sNoMask = makeSceneView("no-mask");
      const sZero = makeSceneView("zero-cand");
      const sActive = makeSceneView("active-multi");
      await Promise.all([renderer.prepare(sNoMask.scene), renderer.prepare(sZero.scene), renderer.prepare(sActive.scene)]);

      const waitReady = async (scene, view, expectAlpha) => {
        const deadline = performance.now() + 30000;
        while (performance.now() < deadline) {
          const goal = renderer.frame_count + 2;
          while (renderer.frame_count < goal) {
            renderer.render(view);
            await new Promise((r) => setTimeout(r, 4));
          }
          await renderer.device.queue.onSubmittedWorkDone();
          const world = renderer.worldStates?.get(scene);
          const vs = renderer.viewStates.get(view);
          const owner = giEnabled ? world?.gi : world?.shadowAccel;
          const queryReady = owner?.activeShadowQuery?.shadowInlineReady === true;
          const active = vs?.solidGlassRefraction?.lastAlphaContinuationTelemetry?.active === true;
          if (queryReady && (!expectAlpha || active)) {
            for (let i = 0; i < 6; i++) {
              const g = renderer.frame_count + 1;
              while (renderer.frame_count < g) {
                renderer.render(view);
                await new Promise((r) => setTimeout(r, 4));
              }
              await renderer.device.queue.onSubmittedWorkDone();
            }
            return vs;
          }
        }
        throw new Error(`Glass full-frame ABBA timeout (gi=${giEnabled}, expectAlpha=${expectAlpha})`);
      };

      await waitReady(sNoMask.scene, sNoMask.view, false);
      const vsZero = await waitReady(sZero.scene, sZero.view, true);
      const vsActive = await waitReady(sActive.scene, sActive.view, true);

      const measurePair = async (viewA, viewB) => {
        const dev = renderer.device;
        const hasTs = dev.features.has("timestamp-query");
        const qset = hasTs ? dev.createQuerySet({ type: "timestamp", count: 2 }) : null;
        const resolveBuf = hasTs ? dev.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
        const readBuf = hasTs ? dev.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null;
        let track = null;
        const origCreateEnc = dev.createCommandEncoder.bind(dev);
        dev.createCommandEncoder = function patchedCreateEnc(desc) {
          const enc = origCreateEnc(desc);
          const origBegin = enc.beginComputePass.bind(enc);
          const origFinish = enc.finish.bind(enc);
          enc.beginComputePass = (pd) => {
            if (track && track.inTarget && !track.internalStamp) track.computePasses++;
            return origBegin(pd);
          };
          enc.finish = (fd) => {
            if (track && track.stamped && hasTs) {
              enc.resolveQuerySet(qset, 0, 2, resolveBuf, 0);
              enc.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, 16);
            }
            return origFinish(fd);
          };
          return enc;
        };
        const passA = renderer.viewStates.get(viewA).solidGlassRefraction;
        const passB = renderer.viewStates.get(viewB).solidGlassRefraction;
        const origA = passA.encode.bind(passA);
        const origB = passB.encode.bind(passB);
        const wrap = (fn) => function wrapped(inp) {
          if (!track) return fn(inp);
          const enc = inp?.command?.gpu_encoder;
          if (hasTs && enc) {
            track.internalStamp = true;
            enc.beginComputePass({ timestampWrites: { querySet: qset, beginningOfPassWriteIndex: 0 } }).end();
            track.internalStamp = false;
            track.stamped = true;
          }
          track.inTarget = true;
          const t0 = performance.now();
          const r = fn(inp);
          track.cpuMs = performance.now() - t0;
          track.inTarget = false;
          if (hasTs && enc) {
            track.internalStamp = true;
            enc.beginComputePass({ timestampWrites: { querySet: qset, endOfPassWriteIndex: 1 } }).end();
            track.internalStamp = false;
          }
          return r;
        };
        passA.encode = wrap(origA);
        passB.encode = wrap(origB);
        const runOne = async (v, collect) => {
          track = collect ? { inTarget: false, internalStamp: false, stamped: false, computePasses: 0, cpuMs: 0 } : null;
          const g = renderer.frame_count + 1;
          while (renderer.frame_count < g) {
            renderer.render(v);
            await new Promise((r) => setTimeout(r, 4));
          }
          const doneTrack = track;
          track = null;
          await dev.queue.onSubmittedWorkDone();
          if (!doneTrack) return null;
          let gpuMs = null;
          if (hasTs && doneTrack.stamped) {
            await readBuf.mapAsync(GPUMapMode.READ);
            const ticks = new BigUint64Array(readBuf.getMappedRange().slice(0));
            readBuf.unmap();
            gpuMs = Number((Number(ticks[1] - ticks[0]) / 1e6).toFixed(4));
          }
          return { gpuMs, cpuMs: Number(doneTrack.cpuMs.toFixed(4)), computePasses: doneTrack.computePasses };
        };
        try {
          for (let i = 0; i < 4; i++) {
            await runOne(viewA, false);
            await runOne(viewB, false);
          }
          const pattern = ["A", "B", "B", "A", "A", "B", "B", "A", "A", "B", "B", "A"];
          const legs = [];
          for (const leg of pattern) legs.push({ leg, ...(await runOne(leg === "A" ? viewA : viewB, true)) });
          const pick = (leg, k) => legs.filter((x) => x.leg === leg).map((x) => x[k]);
          const mean = (arr) => Number((arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length)).toFixed(4));
          const delta = (k) => [0, 1, 2].map((g) => Number((((legs[g * 4 + 1][k] + legs[g * 4 + 2][k]) - (legs[g * 4][k] + legs[g * 4 + 3][k])) * 0.5).toFixed(4)));
          return {
            legA: { meanGpuMs: hasTs ? mean(pick("A", "gpuMs")) : null, meanCpuMs: mean(pick("A", "cpuMs")), computePasses: Math.max(...pick("A", "computePasses")) },
            legB: { meanGpuMs: hasTs ? mean(pick("B", "gpuMs")) : null, meanCpuMs: mean(pick("B", "cpuMs")), computePasses: Math.max(...pick("B", "computePasses")) },
            abbaDeltaGpuMs: hasTs ? delta("gpuMs") : null,
            abbaDeltaCpuMs: delta("cpuMs"),
          };
        } finally {
          passA.encode = origA;
          passB.encode = origB;
          dev.createCommandEncoder = origCreateEnc;
          qset?.destroy();
          resolveBuf?.destroy();
          readBuf?.destroy();
        }
      };

      const noMaskVsZeroCand = await measurePair(sNoMask.view, sZero.view);
      const zeroCandVsActiveMulti = await measurePair(sZero.view, sActive.view);
      assert.deepEqual(errors, [], `Glass full-frame ABBA errors (gi=${giEnabled}): ${errors.join("; ")}`);

      const zeroTel = { ...vsZero.solidGlassRefraction.lastAlphaContinuationTelemetry };
      const activeTel = { ...vsActive.solidGlassRefraction.lastAlphaContinuationTelemetry };
      assert.equal(zeroTel.deferredSlices, 0, `Glass maskedZeroCandidates must encode 0 deferred slices (gi=${giEnabled}), got ${JSON.stringify(zeroTel)}`);
      assert.equal(zeroTel.lastDeferredTiles, 0, `Glass maskedZeroCandidates must report 0 deferred tiles (gi=${giEnabled}), got ${JSON.stringify(zeroTel)}`);
      assert.ok(activeTel.lastDeferredTiles > 0 && activeTel.deferredSlices >= 1, `Glass activeMultiSlice (640x360) must spill and auto-scale deferredSlices >= 1 (gi=${giEnabled}), got ${JSON.stringify(activeTel)}`);
      assert.equal(zeroCandVsActiveMulti.legB.computePasses, 3, `Fused multi-slice SolidGlassRefractionPass must stay at exactly 3 compute passes (Classify + Trace+Slices + Shade), got ${zeroCandVsActiveMulti.legB.computePasses}`);

      return {
        giEnabled,
        viewport: `${FW}x${FH}`,
        zeroTel,
        activeTel,
        noMaskVsMaskedZeroCand: noMaskVsZeroCand,
        maskedZeroCandVsActiveMultiSlice: zeroCandVsActiveMulti,
      };
    } finally {
      for (const t of targets) t.destroy();
      await renderer.destroy();
    }
  };

  try {
    const giOff = await runMode(false, true);
    const giOn = await runMode(true, false);
    const fullFrameAbbaGiOff = await runFullFrameAbba(false);
    const fullFrameAbbaGiOn = await runFullFrameAbba(true);
    return { giOff, giOn, fullFrameAbbaGiOff, fullFrameAbbaGiOn, images };
  } finally {
    releaseFixtureTexture(texA);
    releaseFixtureTexture(texB);
  }
}

export async function runGlassMainFrameAlphaGpu(device) {
  const part1 = await runPart1ControlsAndTiming(device);
  const part2 = await runPart2ProductionRenderer();
  return { part1, part2 };
}
