import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GiExactTrace } from "../../.test-dist/render/gi/GiExactTrace.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { PACKED_CAMERA_TYPE } from "../../.test-dist/shaders/packed_camera.js";
import { GI_WORLD_TRACE_WGSL, GI_WORLD_TRACE_KIND } from "../../.test-dist/shaders/gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL, GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_STATE, GI_SURFACE_CACHE_MATERIAL_WORDS } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { GI_SCENE_RAY_BYTES, GI_SCENE_HIT_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";

/*
 * G2 Pre-Work Validation Experiment B (GTX 1650 Ti, 1080p Sponza):
 *   1. gi_screen_trace direction.z > 0 (toward camera) -> gi_world_trace handoff oracle:
 *      >= 100 rays (here 160: 80 toward-camera rays crossing foreground arches/columns/0.15m slab,
 *      plus 80 oblique & edge rays on 0.10-0.15m thin walls). Compares:
 *        - Strategy 1 (Baseline): sssr_march style (direction.z < 0 check only) + (t_hit - 0.1m) handoff
 *        - Strategy 2 (Fixed):    gi_screen_trace rejecting direction.z > 0 foreground backface hits
 *                                 + handing off from t_last_clear / t = 0 safely to gi_world_trace
 *      Against GiExactTrace exact triangle ground truth.
 *      Gates on Strategy 2: foregroundBackFaceFalseHits == 0, thinWallTunneling == 0,
 *      classificationRate >= 0.95, |dt| <= 1.5 voxels rate >= 0.95.
 *   2. Sponza live VT beginQueryFeedback & FrameGraph order verification:
 *      Checks materials.virtual, beginQueryFeedback attempted/succeeded/threw/lastError,
 *      and reads back born READY cells from Sponza VT surfaces to verify valid albedo.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const ARCADE_POS = [-9, 1.5, 3.5];
const ARCADE_LOOK = [8, 1.8, 3.5];

const TRACE_COMPARE_WGSL = /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}

struct TestRay {
  origin: vec4f,    // xyz, tMax
  direction: vec4f, // xyz, kindTag (0 = towardCamera, 1 = thinEdge)
}

struct CompareParams {
  dims: vec4u, // width, height, rayCount, maxMip
}

struct TraceOut {
  kind: u32,       // 0=hit, 1=escape, 2=unknown
  hitT: f32,
  screenHit: u32,  // 1 if resolved by screen march, 0 if fell back to SDF
  backFaceHit: u32,// 1 if direction.z > 0 hit foreground backface on screen
  dirViewZ: f32,   // view-space direction.z (> 0 means toward camera)
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(1) @binding(0) var test_full_depth: texture_depth_2d;
@group(1) @binding(1) var test_nearest_depth: texture_2d<f32>;
@group(1) @binding(2) var<uniform> test_cam: CommandEncoder;
@group(1) @binding(3) var<uniform> test_params: CompareParams;
@group(1) @binding(4) var<storage, read> test_rays: array<TestRay>;
@group(1) @binding(5) var<storage, read_write> test_out_s1: array<TraceOut>;
@group(1) @binding(6) var<storage, read_write> test_out_s2: array<TraceOut>;
@group(1) @binding(7) var<storage, read_write> test_out_sdf: array<TraceOut>;

fn test_project(worldPos: vec3f) -> vec4f {
  let clip = test_cam.view_projection_matrix * vec4f(worldPos, 1.0);
  let ndc = clip.xyz / clip.w;
  return vec4f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, ndc.z, clip.w);
}

fn test_unproject(uv: vec2f, z: f32) -> vec3f {
  let clip = test_cam.view_projection_matrix_inverse * vec4f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, z, 1.0);
  return clip.xyz / clip.w;
}

fn test_linear_depth(z: f32) -> f32 {
  let clip = test_cam.projection_matrix_inverse * vec4f(0.0, 0.0, z, 1.0);
  return abs(clip.z / clip.w);
}

fn test_depth_at_mip(cell: vec2i, mip: i32) -> f32 {
  if mip == 0 { return textureLoad(test_full_depth, cell, 0); }
  return textureLoad(test_nearest_depth, cell, mip - 1).x;
}

// Reproduces baseline sssr_march (direction.z < 0 check only) + naive (t_hit - 0.1m) SDF handoff
fn run_strategy_1(worldOrigin: vec3f, worldDir: vec3f, tMax: f32, dirViewZ: f32) -> TraceOut {
  var out: TraceOut;
  out.dirViewZ = dirViewZ;
  let ext = test_params.dims.xy;
  let viewOrigin = (test_cam.view_matrix * vec4f(worldOrigin, 1.0)).xyz;
  let viewDir = (test_cam.view_matrix * vec4f(worldDir, 0.0)).xyz;
  var endDist = min(tMax, 12.0);
  if viewDir.z > 1e-5 {
    if viewOrigin.z >= -0.08 {
      let sdf = gi_world_trace(worldOrigin, worldDir, tMax);
      return TraceOut(sdf.kind, sdf.t, 0u, 0u, dirViewZ, 0u, 0u, 0u);
    }
    endDist = min(endDist, (-0.08 - viewOrigin.z) / viewDir.z * 0.95);
  }
  let p0 = test_project(worldOrigin);
  let p1 = test_project(worldOrigin + worldDir * max(endDist, 0.05));
  var handoffT = 0.0;
  if p0.w > 0.0 && p1.w > 0.0 {
    let origin = p0.xyz;
    let direction = p1.xyz - p0.xyz;
    if any(abs(direction.xy) > vec2f(1e-7)) {
      let dims0 = vec2f(ext);
      let floorOff = select(vec2f(1.0), vec2f(0.0), direction.xy < vec2f(0.0));
      let uvOff = (0.005 / dims0) * select(vec2f(1.0), vec2f(-1.0), direction.xy < vec2f(0.0));
      let initPlane = (floor(origin.xy * dims0) + floorOff) / dims0 + uvOff;
      var tInit = vec2f(1e30);
      if abs(direction.x) > 1e-9 { tInit.x = (initPlane.x - origin.x) / direction.x; }
      if abs(direction.y) > 1e-9 { tInit.y = (initPlane.y - origin.y) / direction.y; }
      var dist = max(min(tInit.x, tInit.y), 0.0);
      var pos = origin + direction * dist;
      var mip = 0;
      let maxMip = i32(test_params.dims.w);
      for (var iter = 0u; iter < 48u; iter++) {
        if !all(pos.xy > vec2f(0.0)) || !all(pos.xy < vec2f(1.0)) || pos.z <= 0.0 || pos.z >= 1.0 || dist >= 1.0 {
          break;
        }
        let mipDims = select(vec2u(textureDimensions(test_nearest_depth, mip - 1)), ext, mip == 0);
        let cellF = pos.xy * vec2f(mipDims);
        let cell = clamp(vec2i(cellF), vec2i(0), vec2i(mipDims) - vec2i(1));
        let surfZ = test_depth_at_mip(cell, mip);
        let xyPlane = (floor(cellF) + floorOff) / vec2f(mipDims) + uvOff;
        var inter = vec3f(1e30);
        if abs(direction.x) > 1e-9 { inter.x = (xyPlane.x - origin.x) / direction.x; }
        if abs(direction.y) > 1e-9 { inter.y = (xyPlane.y - origin.y) / direction.y; }
        // Baseline sssr_march bug: only checks direction.z < 0.0
        if direction.z < 0.0 && surfZ > 0.0 {
          inter.z = (surfZ - origin.z) / direction.z;
        }
        let nearest = min(min(inter.x, inter.y), inter.z);
        let above = surfZ < pos.z;
        let skipped = (bitcast<u32>(nearest) != bitcast<u32>(inter.z)) && above;
        if above {
          dist = nearest;
          pos = origin + direction * dist;
        }
        if skipped {
          mip = min(mip + 1, maxMip);
        } else {
          if mip == 0 {
            let hitWorld = test_unproject(pos.xy, surfZ);
            let tHit = length(hitWorld - worldOrigin);
            let linRay = test_linear_depth(pos.z);
            let linSurf = test_linear_depth(surfZ);
            let deltaPx = abs(pos.xy - origin.xy) * dims0;
            if surfZ > 0.0 && any(deltaPx >= vec2f(2.0)) {
              // On direction.z > 0 behind a foreground object, above became false -> sssr_march returns valid=1 hit!
              if direction.z > 0.0 || abs(linRay - linSurf) <= 0.25 {
                let backFace = select(0u, 1u, direction.z > 0.0);
                return TraceOut(0u, tHit, 1u, backFace, dirViewZ, 0u, 0u, 0u);
              }
              // Failed thickness check -> naive t_hit - 0.1m handoff to SDF
              handoffT = max(0.0, tHit - 0.10);
            }
            break;
          }
          mip--;
        }
      }
    }
  }
  let sdfOrigin = worldOrigin + worldDir * handoffT;
  let sdf = gi_world_trace(sdfOrigin, worldDir, max(0.0, tMax - handoffT));
  let totalT = select(sdf.t, handoffT + sdf.t, sdf.kind == 0u);
  return TraceOut(sdf.kind, totalT, 0u, 0u, dirViewZ, 0u, 0u, 0u);
}

// Strategy 2 (fixed gi_screen_trace): rejects direction.z > 0 foreground backface hits & hands off at t_last_clear
fn run_strategy_2(worldOrigin: vec3f, worldDir: vec3f, tMax: f32, dirViewZ: f32) -> TraceOut {
  let ext = test_params.dims.xy;
  let viewOrigin = (test_cam.view_matrix * vec4f(worldOrigin, 1.0)).xyz;
  let viewDir = (test_cam.view_matrix * vec4f(worldDir, 0.0)).xyz;
  var tSafeWorld = 0.0;
  var screenHitValid = false;
  var screenHitT = 0.0;

  var endDist = min(tMax, 12.0);
  if viewDir.z > 1e-5 {
    // Ray moves toward camera: check if already near camera plane, else march HiZ only up to -0.08
    if viewOrigin.z < -0.15 {
      endDist = min(endDist, (-0.08 - viewOrigin.z) / viewDir.z * 0.95);
    } else {
      endDist = 0.0;
    }
  }
  if endDist > 0.1 {
    let p0 = test_project(worldOrigin);
    let p1 = test_project(worldOrigin + worldDir * endDist);
    if p0.w > 0.0 && p1.w > 0.0 {
      let origin = p0.xyz;
      let direction = p1.xyz - p0.xyz;
      let dims0 = vec2f(ext);
      if all(origin.xy > vec2f(0.0)) && all(origin.xy < vec2f(1.0)) && origin.z > 0.0 && origin.z < 1.0 && any(abs(direction.xy) > vec2f(1e-7)) {
        // Note: if direction.z > 0 (toward camera in Reverse-Z), a ray CANNOT validly hit a front face
        // at a smaller screen depth than foreground geometry without walking behind it.
        // We track tLastClear strictly in world meters along the unoccluded prefix before any
        // foreground surface crossing or thickness failure, and never accept a screen backface hit!
        let floorOff = select(vec2f(1.0), vec2f(0.0), direction.xy < vec2f(0.0));
        let uvOff = (0.005 / dims0) * select(vec2f(1.0), vec2f(-1.0), direction.xy < vec2f(0.0));
        let initPlane = (floor(origin.xy * dims0) + floorOff) / dims0 + uvOff;
        var tInit = vec2f(1e30);
        if abs(direction.x) > 1e-9 { tInit.x = (initPlane.x - origin.x) / direction.x; }
        if abs(direction.y) > 1e-9 { tInit.y = (initPlane.y - origin.y) / direction.y; }
        var dist = max(min(tInit.x, tInit.y), 0.0);
        var pos = origin + direction * dist;
        var mip = 0;
        let maxMip = i32(test_params.dims.w);
        var lastClearScreenT = 0.0;
        let towardCamera = direction.z > 0.0;

        for (var iter = 0u; iter < 48u; iter++) {
          if !all(pos.xy > vec2f(0.0)) || !all(pos.xy < vec2f(1.0)) || pos.z <= 0.0 || pos.z >= 1.0 || dist >= 1.0 {
            let pExit = test_unproject(clamp(origin.xy + direction.xy * lastClearScreenT, vec2f(0.001), vec2f(0.999)), clamp(origin.z + direction.z * lastClearScreenT, 1e-5, 0.9999));
            tSafeWorld = min(length(pExit - worldOrigin), endDist * 0.5);
            break;
          }
          let mipDims = select(vec2u(textureDimensions(test_nearest_depth, mip - 1)), ext, mip == 0);
          let cellF = pos.xy * vec2f(mipDims);
          let cell = clamp(vec2i(cellF), vec2i(0), vec2i(mipDims) - vec2i(1));
          let surfZ = test_depth_at_mip(cell, mip);
          let xyPlane = (floor(cellF) + floorOff) / vec2f(mipDims) + uvOff;
          var inter = vec3f(1e30);
          if abs(direction.x) > 1e-9 { inter.x = (xyPlane.x - origin.x) / direction.x; }
          if abs(direction.y) > 1e-9 { inter.y = (xyPlane.y - origin.y) / direction.y; }
          if direction.z < -1e-9 && surfZ > 0.0 {
            inter.z = (surfZ - origin.z) / direction.z;
          }
          let nearest = min(min(inter.x, inter.y), inter.z);
          let above = surfZ < pos.z;
          let skipped = (bitcast<u32>(nearest) != bitcast<u32>(inter.z)) && above;
          if above {
            lastClearScreenT = dist;
            dist = nearest;
            pos = origin + direction * dist;
          }
          if skipped {
            mip = min(mip + 1, maxMip);
          } else {
            if mip == 0 {
              if towardCamera {
                // Moving toward camera and crossed a foreground pixel: CANNOT confirm front vs back on single depth buffer.
                // Hand off safely from t_last_clear (0.0 if crossed on step 0, else last clear point).
                let pClear = test_unproject(clamp(origin.xy + direction.xy * lastClearScreenT, vec2f(0.001), vec2f(0.999)), clamp(origin.z + direction.z * lastClearScreenT, 1e-5, 0.9999));
                tSafeWorld = select(0.0, length(pClear - worldOrigin), lastClearScreenT > 0.0);
                break;
              }
              let deltaPx = abs(pos.xy - origin.xy) * dims0;
              if surfZ > 0.0 && any(deltaPx >= vec2f(2.0)) {
                let linRay = test_linear_depth(pos.z);
                let linSurf = test_linear_depth(surfZ);
                if abs(linRay - linSurf) <= max(0.15, 0.04 * linSurf) {
                  let hitWorld = test_unproject(pos.xy, surfZ);
                  screenHitValid = true;
                  screenHitT = length(hitWorld - worldOrigin);
                  break;
                }
              }
              // Failed thickness or sky at mip 0: hand off from safe prefix
              if surfZ > 0.0 {
                let pClear = test_unproject(clamp(origin.xy + direction.xy * lastClearScreenT, vec2f(0.001), vec2f(0.999)), clamp(origin.z + direction.z * lastClearScreenT, 1e-5, 0.9999));
                tSafeWorld = select(0.0, length(pClear - worldOrigin), lastClearScreenT > 0.0);
                break;
              }
              lastClearScreenT = dist;
              dist = max(dist, min(inter.x, inter.y));
              pos = origin + direction * dist;
            } else {
              mip--;
            }
          }
        }
      }
    }
  }

  if screenHitValid {
    return TraceOut(0u, screenHitT, 1u, 0u, dirViewZ, 0u, 0u, 0u);
  }
  let safeOrigin = worldOrigin + worldDir * tSafeWorld;
  let sdf = gi_world_trace(safeOrigin, worldDir, max(0.0, tMax - tSafeWorld));
  let totalT = select(sdf.t, tSafeWorld + sdf.t, sdf.kind == 0u);
  return TraceOut(sdf.kind, totalT, 0u, 0u, dirViewZ, 0u, 0u, 0u);
}

@compute @workgroup_size(64)
fn compare_main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= test_params.dims.z { return; }
  let ray = test_rays[i];
  let viewDirZ = (test_cam.view_matrix * vec4f(ray.direction.xyz, 0.0)).z;
  test_out_s1[i] = run_strategy_1(ray.origin.xyz, ray.direction.xyz, ray.origin.w, viewDirZ);
  test_out_s2[i] = run_strategy_2(ray.origin.xyz, ray.direction.xyz, ray.origin.w, viewDirZ);
  let sdf = gi_world_trace(ray.origin.xyz, ray.direction.xyz, ray.origin.w);
  test_out_sdf[i] = TraceOut(sdf.kind, sdf.t, 0u, 0u, viewDirZ, 0u, 0u, 0u);
}
`;

const SEED_SURFACES_WGSL = /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}

struct SeedPt {
  position: vec3f,
  pad0: f32,
  normal: vec3f,
  pad1: f32,
}
@group(0) @binding(0) var<storage, read> seed_pts: array<SeedPt>;

@compute @workgroup_size(64)
fn seed_vt(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= arrayLength(&seed_pts) { return; }
  let pt = seed_pts[i];
  _ = gi_world_radiance(pt.position, pt.normal);
}
`;

function buildExperimentBRays() {
  const rays = [];
  // Box 1: 0.15m thin foreground slab at center [-5.5, 1.2, 3.5], size [0.15, 2.4, 1.4]
  // Box 2: 0.10m thin slab at center [-2.0, 1.1, 2.2], size [0.10, 2.2, 1.8]
  // Group 1 (80 rays): Start behind Box 1 and Sponza arches, shoot TOWARD CAMERA (viewDir.z > 0)
  // through Box 1 (0.15m) & Sponza foreground columns/arches so baseline sssr_march hits foreground backfaces.
  for (let i = 0; i < 80; i++) {
    const col = i % 10;
    const row = Math.floor(i / 10);
    // Start in courtyard behind x = -5.4 (x in [-4.5, -1.0]), visible/adjacent to Box 1
    const ox = -4.2 + (col % 5) * 0.65;
    const oy = 0.25 + (row % 4) * 0.35;
    const oz = col < 5 ? 1.8 + (i % 3) * 0.25 : 4.5 + (i % 3) * 0.25;
    // Aim diagonally across Box 1 / Sponza columns toward camera plane (-8.8, y, z)
    const tx = -8.8;
    const ty = 0.6 + ((i * 3) % 7) * 0.25;
    const tz = 2.95 + ((i * 7) % 11) * 0.11; // crosses z in [2.95, 4.05] (right through Box 1 & columns!)
    const dx = tx - ox, dy = ty - oy, dz = tz - oz;
    const len = Math.hypot(dx, dy, dz);
    rays.push({ origin: [ox, oy, oz], direction: [dx / len, dy / len, dz / len], tMax: 16.0, group: "towardCamera" });
  }

  // Group 2 (80 rays): Thin walls (0.10m Box 2 at x=-2.0 and 0.15m Box 1 at x=-5.5) oblique & edge grazing
  for (let i = 0; i < 80; i++) {
    if (i < 40) {
      // Cross 0.10m thin wall at x=-2.0 cleanly at varying oblique angles
      const oy = 0.3 + (i % 5) * 0.35;
      const oz = 1.5 + Math.floor(i / 5) * 0.18;
      const ox = -3.2 + (i % 2) * 0.3;
      const angleY = ((i % 4) - 1.5) * 0.18;
      const angleZ = (((i >> 2) % 3) - 1) * 0.25;
      const dx = 1.0, dy = angleY, dz = angleZ;
      const len = Math.hypot(dx, dy, dz);
      rays.push({ origin: [ox, oy, oz], direction: [dx / len, dy / len, dz / len], tMax: 12.0, group: "thinWall" });
    } else {
      // Cross 0.15m thin wall at x=-5.5 & Sponza parapet/arch edges
      const j = i - 40;
      const oy = 0.35 + (j % 5) * 0.38;
      const oz = 2.85 + Math.floor(j / 5) * 0.16;
      const ox = -4.2 - (j % 3) * 0.3;
      const dx = -1.0, dy = ((j % 3) - 1) * 0.15, dz = (((j >> 1) % 3) - 1) * 0.2;
      const len = Math.hypot(dx, dy, dz);
      rays.push({ origin: [ox, oy, oz], direction: [dx / len, dy / len, dz / len], tMax: 12.0, group: "thinEdge" });
    }
  }
  return rays;
}

function buildVtSurfaceSeeds() {
  const pts = [];
  // Courtyard floor (tiles), north/south walls (brick/plaster), upper arches (VT textured in Sponza)
  for (let x = -8; x <= 6; x += 0.75) {
    for (let z = -3; z <= 4; z += 0.75) {
      pts.push({ position: [x, 0.0, z], normal: [0, 1, 0] });
    }
    for (let y = 0.6; y <= 3.0; y += 0.6) {
      pts.push({ position: [x, y, 4.5], normal: [0, 0, -1] });
      pts.push({ position: [x, y, -4.5], normal: [0, 0, 1] });
    }
  }
  return pts;
}

export async function runGiG2PrepOracleGpu() {
  const release = await loadAssetRelease("/.local/assets/sponza/release.json");
  const scene = new Scene();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance" },
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const errors = [];
  let attachment;

  try {
    attachment = await release.attach(scene);
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    const device = renderer.device;
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));

    // Add 0.15m & 0.10m opaque thin walls in Sponza courtyard for B.1 tests
    const mat = new StandardMaterial();
    const box1Geo = new BoxGeometry(0.15, 2.4, 1.4);
    const box2Geo = new BoxGeometry(0.10, 2.2, 1.8);
    scene.add(Mesh.from(box1Geo, mat, new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -5.5, 1.2, 3.5, 1])));
    scene.add(Mesh.from(box2Geo, mat, new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2.0, 1.1, 2.2, 1])));

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 65;
    camera.near = 0.05;
    camera.far = 200;
    camera.position.set(...ARCADE_POS);
    camera.lookAt({ x: ARCADE_LOOK[0], y: ARCADE_LOOK[1], z: ARCADE_LOOK[2] });
    camera.update();

    const frame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((r) => setTimeout(r, 2));
      }
      if (renderer.frame_count === before) throw new Error("frame never submitted");
      await device.queue.onSubmittedWorkDone();
    };

    // Wait for Sponza World SDF + SurfaceCache + virtualTextures query feedback to settle
    let state = null;
    for (let i = 0; i < 1500; i++) {
      await frame();
      state = renderer.globalIlluminationOracleWorldState(scene);
      if (state !== null && state.surfaceCache !== null && state.materials !== null) {
        const d = state.worldSdf.diagnostics;
        if (d.backlog === 0 && d.tilesComposed > 0 && d.directoryRows > 0 && state.surfaceCache.diagnostics.steps > 0) break;
      }
    }
    if (state === null || state.surfaceCache === null || state.materials === null) {
      throw new Error("Sponza GI World state never became ready");
    }

    // --- Experiment B.2: VT beginQueryFeedback & born cell albedo verification ---
    const vtSeeds = buildVtSurfaceSeeds();
    const vtSeedWords = new Float32Array(vtSeeds.length * 8);
    for (const [i, pt] of vtSeeds.entries()) vtSeedWords.set([...pt.position, 0, ...pt.normal, 0], i * 8);
    const vtSeedBuf = device.createBuffer({ size: vtSeedWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(vtSeedBuf, 0, vtSeedWords);
    const vtSeedPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: SEED_SURFACES_WGSL }), entryPoint: "seed_vt" },
    });
    const cacheRes = state.surfaceCache.lookupResources;
    {
      const enc = device.createCommandEncoder();
      const p = enc.beginComputePass();
      p.setPipeline(vtSeedPipe);
      p.setBindGroup(0, device.createBindGroup({ layout: vtSeedPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: vtSeedBuf } }] }));
      p.setBindGroup(1, device.createBindGroup({
        layout: vtSeedPipe.getBindGroupLayout(1),
        entries: [cacheRes.keys, cacheRes.life, cacheRes.geometry, cacheRes.material, cacheRes.indirect, cacheRes.sun, cacheRes.worldUniform, cacheRes.local]
          .map((buffer, binding) => ({ binding, resource: { buffer } })),
      }));
      p.dispatchWorkgroups(Math.ceil(vtSeeds.length / 64));
      p.end();
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
    }
    vtSeedBuf.destroy();

    // Advance enough frames for birth + VT feedback + update cycles
    for (let i = 0; i < 64; i++) await frame();
    state = renderer.globalIlluminationOracleWorldState(scene);

    // Read back keys, life, material to inspect VT-sampled cell albedos
    const keyRead = device.createBuffer({ size: GI_SURFACE_CACHE_CAPACITY * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const lifeRead = device.createBuffer({ size: GI_SURFACE_CACHE_CAPACITY * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const matRead = device.createBuffer({ size: GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_MATERIAL_WORDS * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    {
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(cacheRes.keys, 0, keyRead, 0, GI_SURFACE_CACHE_CAPACITY * 4);
      enc.copyBufferToBuffer(cacheRes.life, 0, lifeRead, 0, GI_SURFACE_CACHE_CAPACITY * 4);
      enc.copyBufferToBuffer(cacheRes.material, 0, matRead, 0, GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_MATERIAL_WORDS * 4);
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
    }
    await keyRead.mapAsync(GPUMapMode.READ);
    await lifeRead.mapAsync(GPUMapMode.READ);
    await matRead.mapAsync(GPUMapMode.READ);
    const keys = new Uint32Array(keyRead.getMappedRange().slice(0));
    const life = new Uint32Array(lifeRead.getMappedRange().slice(0));
    const matWords = new Uint32Array(matRead.getMappedRange().slice(0));
    keyRead.unmap(); lifeRead.unmap(); matRead.unmap();
    keyRead.destroy(); lifeRead.destroy(); matRead.destroy();

    let occupied = 0, readyCells = 0, voidCells = 0, nonZeroAlbedoReady = 0;
    const distinctColors = new Set();
    const sampleAlbedos = [];
    for (let i = 0; i < GI_SURFACE_CACHE_CAPACITY; i++) {
      if (keys[i] === 0) continue;
      occupied++;
      const st = (life[i] >>> 16) & 3;
      if (st === GI_SURFACE_CACHE_STATE.ready) {
        readyCells++;
        const packed = matWords[i * GI_SURFACE_CACHE_MATERIAL_WORDS];
        const r = packed & 255;
        const g = (packed >>> 8) & 255;
        const b = (packed >>> 16) & 255;
        if (r + g + b > 0) nonZeroAlbedoReady++;
        const bucket = `${r >> 3},${g >> 3},${b >> 3}`;
        distinctColors.add(bucket);
        if (sampleAlbedos.length < 12) sampleAlbedos.push([r / 255, g / 255, b / 255].map((x) => Number(x.toFixed(3))));
      } else if (st === GI_SURFACE_CACHE_STATE.void) {
        voidCells++;
      }
    }
    const vtResult = {
      materialsVirtual: state.materials.virtual,
      vtFeedback: state.vtFeedback,
      occupiedCells: occupied,
      readyCells,
      voidCells,
      nonZeroAlbedoReady,
      distinctQuantizedAlbedoColors: distinctColors.size,
      sampleAlbedos,
    };

    // --- Experiment B.1: Screen -> SDF handoff (Strategy 1 vs Strategy 2 vs GiExactTrace truth) ---
    const rays = buildExperimentBRays();
    const rayCount = rays.length;
    const testRayWords = new Float32Array(rayCount * 8);
    const exactRayWords = new Float32Array(rayCount * GI_SCENE_RAY_BYTES / 4);
    for (const [i, r] of rays.entries()) {
      testRayWords.set([...r.origin, r.tMax, ...r.direction, r.group === "towardCamera" ? 0 : 1], i * 8);
      exactRayWords.set([...r.origin, 0, ...r.direction, r.tMax], i * GI_SCENE_RAY_BYTES / 4);
    }
    const testRayBuf = device.createBuffer({ size: testRayWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const exactRayBuf = device.createBuffer({ size: exactRayWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(testRayBuf, 0, testRayWords);
    device.queue.writeBuffer(exactRayBuf, 0, exactRayWords);

    const outBytes = rayCount * 32;
    const outS1Buf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const outS2Buf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const outSdfBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const outS1Read = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const outS2Read = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const outSdfRead = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const exactHitBytes = rayCount * GI_SCENE_HIT_BYTES;
    const exactHitBuf = device.createBuffer({ size: exactHitBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const exactHitRead = device.createBuffer({ size: exactHitBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const paramBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const comparePipe = await device.createComputePipelineAsync({
      label: "gi-g2-prep compare",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: TRACE_COMPARE_WGSL }), entryPoint: "compare_main" },
    });
    const exactTrace = await GiExactTrace.create(device, rayCount);

    let captured = false;
    renderer.setGlobalIlluminationOracleHooks(scene, {
      encodeHook: (command, res) => {
        if (captured || !res.nearest) return;
        captured = true;
        const maxMip = Math.min(5, res.nearest.mipLevelCount);
        device.queue.writeBuffer(paramBuf, 0, new Uint32Array([res.width, res.height, rayCount, maxMip]));
        const sdf = res.worldSdf.tracingResources;
        const pass = command.gpu_encoder.beginComputePass({ label: "gi-g2-prep compare" });
        pass.setPipeline(comparePipe);
        pass.setBindGroup(0, device.createBindGroup({
          layout: comparePipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: sdf.fineTable } },
            { binding: 1, resource: { buffer: sdf.coarseTable } },
            { binding: 2, resource: sdf.fineAtlas.createView() },
            { binding: 3, resource: sdf.coarseAtlas.createView() },
            { binding: 4, resource: { buffer: sdf.window } },
            { binding: 7, resource: sdf.linearSampler },
            { binding: 8, resource: { buffer: sdf.sdfBlob } },
          ],
        }));
        pass.setBindGroup(1, device.createBindGroup({
          layout: comparePipe.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: res.depth.createView() },
            { binding: 1, resource: res.nearest.createView() },
            { binding: 2, resource: { buffer: res.camera } },
            { binding: 3, resource: { buffer: paramBuf } },
            { binding: 4, resource: { buffer: testRayBuf } },
            { binding: 5, resource: { buffer: outS1Buf } },
            { binding: 6, resource: { buffer: outS2Buf } },
            { binding: 7, resource: { buffer: outSdfBuf } },
          ],
        }));
        pass.dispatchWorkgroups(Math.ceil(rayCount / 64));
        pass.end();
        exactTrace.trace(command, res.generation.query, state.materials, exactRayBuf, exactHitBuf, rayCount);
        command.gpu_encoder.copyBufferToBuffer(outS1Buf, 0, outS1Read, 0, outBytes);
        command.gpu_encoder.copyBufferToBuffer(outS2Buf, 0, outS2Read, 0, outBytes);
        command.gpu_encoder.copyBufferToBuffer(outSdfBuf, 0, outSdfRead, 0, outBytes);
        command.gpu_encoder.copyBufferToBuffer(exactHitBuf, 0, exactHitRead, 0, exactHitBytes);
      },
    });
    await frame();
    renderer.setGlobalIlluminationOracleHooks(scene, { encodeHook: null });
    if (!captured) throw new Error("Experiment B hook never ran on live Sponza frame");

    await outS1Read.mapAsync(GPUMapMode.READ);
    await outS2Read.mapAsync(GPUMapMode.READ);
    await outSdfRead.mapAsync(GPUMapMode.READ);
    await exactHitRead.mapAsync(GPUMapMode.READ);
    const s1Words = new Uint32Array(outS1Read.getMappedRange().slice(0));
    const s1Floats = new Float32Array(s1Words.buffer);
    const s2Words = new Uint32Array(outS2Read.getMappedRange().slice(0));
    const s2Floats = new Float32Array(s2Words.buffer);
    const sdfWords = new Uint32Array(outSdfRead.getMappedRange().slice(0));
    const sdfFloats = new Float32Array(sdfWords.buffer);
    const exWords = new Uint32Array(exactHitRead.getMappedRange().slice(0));
    const exFloats = new Float32Array(exWords.buffer);
    outS1Read.unmap(); outS2Read.unmap(); outSdfRead.unmap(); exactHitRead.unmap();
    testRayBuf.destroy(); exactRayBuf.destroy(); outS1Buf.destroy(); outS2Buf.destroy(); outSdfBuf.destroy();
    outS1Read.destroy(); outS2Read.destroy(); outSdfRead.destroy(); exactHitBuf.destroy(); exactHitRead.destroy(); paramBuf.destroy();
    await exactTrace.retire();

    const { giWorldSdfPageCoord } = await import("../../.test-dist/render/gi/GiWorldSdf.js");
    const fineOriginPage = giWorldSdfPageCoord(ARCADE_POS, 0);
    const inFine = (p) => {
      const page = giWorldSdfPageCoord(p, 0);
      return Math.abs(page[0] - fineOriginPage[0]) <= 11 &&
        Math.abs(page[1] - fineOriginPage[1]) <= 11 &&
        Math.abs(page[2] - fineOriginPage[2]) <= 11;
    };

    const grade = (words, floats) => {
      let exactHits = 0, exactEscapes = 0;
      let classified = 0, tAccHits = 0;
      let screenBackFaceFalseHits = 0, earlySdfHitsOnGrazing = 0, thinWallTunneling = 0;
      let screenHits = 0, towardCamTotal = 0;
      let pureSdfMatched = 0;
      const samplesMismatch = [];
      for (let i = 0; i < rayCount; i++) {
        const r = rays[i];
        const exAt = (i * GI_SCENE_HIT_BYTES) / 4;
        const exHit = exWords[exAt] === 1;
        const exUnknown = exWords[exAt] === 2;
        const exT = exFloats[exAt + 8];
        if (exUnknown) continue;

        const at = i * 8;
        const kind = words[at];
        const repT = floats[at + 1];
        const isScreenHit = words[at + 2] === 1;
        const backFace = words[at + 3] === 1;
        const dirViewZ = floats[at + 4];
        const sdfKind = sdfWords[at];
        const sdfT = sdfFloats[at + 1];
        if (kind === sdfKind && (kind !== 0 || Math.abs(repT - sdfT) <= 0.30)) pureSdfMatched++;
        if (isScreenHit) screenHits++;
        if (dirViewZ > 0) towardCamTotal++;

        // Foreground backface false hit from screen trace (direction.z > 0 hitting foreground depth backface)
        if (dirViewZ > 0 && isScreenHit && (backFace || (exHit && repT < exT - 0.25) || !exHit)) {
          screenBackFaceFalseHits++;
        } else if (dirViewZ > 0 && !isScreenHit && kind === GI_WORLD_TRACE_KIND.hit && ((exHit && repT < exT - 0.25) || !exHit)) {
          earlySdfHitsOnGrazing++;
        }

        const expectedPos = [0, 1, 2].map((a) => r.origin[a] + r.direction[a] * exT);
        const voxel = (exHit && inFine(expectedPos) && exT < 8.05) ? 0.1 : 0.4;
        const tol = 1.5 * voxel;

        if (exHit) {
          exactHits++;
          if (r.group !== "towardCamera" && (kind === GI_WORLD_TRACE_KIND.escape || (kind === GI_WORLD_TRACE_KIND.hit && repT > exT + 0.35))) {
            thinWallTunneling++;
          }
          if (kind === GI_WORLD_TRACE_KIND.hit && Math.abs(repT - exT) <= tol) {
            classified++;
            tAccHits++;
          } else if (samplesMismatch.length < 6) {
            samplesMismatch.push({ i, group: r.group, exT: Number(exT.toFixed(3)), repT: Number(repT.toFixed(3)), sdfT: Number(sdfT.toFixed(3)), sdfKind, kind, isScreenHit, backFace, dirViewZ: Number(dirViewZ.toFixed(3)) });
          }
        } else {
          exactEscapes++;
          if (kind === GI_WORLD_TRACE_KIND.escape) classified++;
          else if (samplesMismatch.length < 6) {
            samplesMismatch.push({ i, group: r.group, exHit: false, repT: Number(repT.toFixed(3)), sdfT: Number(sdfT.toFixed(3)), kind, isScreenHit, backFace, dirViewZ: Number(dirViewZ.toFixed(3)) });
          }
        }
      }
      const gradedTotal = exactHits + exactEscapes;
      return {
        rays: rayCount,
        gradedTotal,
        exactHits,
        exactEscapes,
        towardCamTotal,
        screenHits,
        screenBackFaceFalseHits,
        earlySdfHitsOnGrazing,
        thinWallTunneling,
        pureSdfParityRate: gradedTotal > 0 ? Number((pureSdfMatched / gradedTotal).toFixed(4)) : 0,
        classificationRate: gradedTotal > 0 ? Number((classified / gradedTotal).toFixed(4)) : 0,
        tAccuracyRate: exactHits > 0 ? Number((tAccHits / exactHits).toFixed(4)) : 0,
        samplesMismatch,
      };
    };

    const s1 = grade(s1Words, s1Floats);
    const s2 = grade(s2Words, s2Floats);
    const s2Passed = s2.screenBackFaceFalseHits === 0 && s2.thinWallTunneling === 0 &&
      s2.classificationRate >= 0.95 && s2.tAccuracyRate >= 0.95;

    return {
      scope: "G2 pre-work experiment B (1080p Sponza screen->SDF & VT queryFeedback)",
      experimentB1: {
        strategy1_baseline: s1,
        strategy2_fixed: s2,
        strategy2Passed: s2Passed,
      },
      experimentB2: vtResult,
      errors,
      passed: errors.length === 0 && s2Passed && vtResult.vtFeedback.threw === 0 && vtResult.nonZeroAlbedoReady > 0,
    };
  } finally {
    try { renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: null, encodeHook: null }); } catch {}
    try { await renderer.releaseScene(scene); } catch {}
    await attachment?.detach();
    await release.close();
    renderer.destroy();
  }
}
