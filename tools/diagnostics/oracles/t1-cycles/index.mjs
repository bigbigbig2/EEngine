// T1 physical truth (render diagnostics v3, D4 merged card part A).
// 1. exportSceneForCycles: the live page's scene description (world-space triangles + normals, material factors,
//    sun, authored constant environment, point lights) plus the capture camera. Exported from the frame the
//    engine just rendered, so the Cycles scene cannot drift from the engine scene.
// 2. renderT1: content-addressed cache .local/diagnostics/oracle-cache/t1/<sceneHash>/<cameraHash>/; on miss runs
//    Blender headless (render.py) on the GPU. The runner holds the repository GPU lock and calls this only while
//    the browser is idle, so GPU work stays serial.
// 3. loadT1: float planes converted to engine coordinates.
// 4. roundTrip: geometry (world position / normal) agreement with the engine G-buffer and sun visibility
//    agreement with T0. A T1 that fails the round trip is INVALID evidence, never a truth.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { luminance } from "../../detectors/numeric.mjs";

export const T1_DEFAULTS = Object.freeze({
  samples: 128,
  sunSamples: 32,
  maxBounces: 8,
  contactAoDistance: 1.0,
  timeoutMs: 15 * 60_000,
  // round trip (draft)
  posAbsTol: 0.01, // m
  posRelTol: 0.004, // of camera distance
  normalDot: 0.97,
  minGeometryMatch: 0.97,
  minSunAgreement: 0.97, // draft
  sunEdgeMarginPx: 3
});

export function blenderExe(repoRoot) {
  const manifest = JSON.parse(readFileSync(resolve(repoRoot, ".local/tools/toolchain-manifest.json"), "utf8"));
  if (!manifest.blender?.ready) throw new Error("Blender is not ready in .local/tools/toolchain-manifest.json");
  return manifest.blender.exe;
}

/** Runs in the page. Returns { desc, geomBase64 } (geometry as one float32 buffer: positions then normals per mesh). */
export async function exportSceneForCycles(session, { environmentRadiance = null } = {}) {
  const res = await session.page.evaluate(({ environmentRadiance }) => {
    const bridge = globalThis.__EENGINE_ECP__;
    const scene = bridge?.scene;
    if (!scene) throw new Error("bridge has no bound scene");
    const col = (c) => (c ? (c.r !== undefined ? [c.r, c.g, c.b] : [c[0], c[1], c[2]]) : [0, 0, 0]);
    const parts = [];
    const meshes = [];
    const points = [];
    let offset = 0;
    scene.root.traverse((node) => {
      if (node.visible === false) return;
      if (node.isPointLight) {
        const m = node.worldMatrix;
        points.push({ name: node.name ?? "", position: [m[12], m[13], m[14]], color: col(node.color), intensity: node.intensity, distance: node.distance ?? null });
        return;
      }
      const geometry = node.geometry;
      if (!geometry || typeof geometry.snapshot !== "function") return;
      const snap = geometry.snapshot();
      const pos = snap.attributes.get("position");
      const nor = snap.attributes.get("normal");
      if (!pos) return;
      const m = node.worldMatrix, idx = snap.indices, p = pos.data, cc = pos.componentCount;
      // Normal matrix = inverse transpose of the upper 3x3 (column-major m, columns a, b, c). The rows of
      // M^-1 are (b x c, c x a, a x b) / det, so M^-T n = (n.x (b x c) + n.y (c x a) + n.z (a x b)) / det.
      const a = [m[0], m[1], m[2]], b = [m[4], m[5], m[6]], c = [m[8], m[9], m[10]];
      const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const bc = cross(b, c), ca = cross(c, a), ab = cross(a, b);
      const det = a[0] * bc[0] + a[1] * bc[1] + a[2] * bc[2];
      const tri = idx.length / 3;
      const P = new Float32Array(tri * 9), N = new Float32Array(tri * 9);
      for (let t = 0; t < idx.length; t++) {
        const v = idx[t] * cc, x = p[v], y = p[v + 1], z = p[v + 2];
        P[t * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
        P[t * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        P[t * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        let nx, ny, nz;
        if (nor) {
          const w = idx[t] * nor.componentCount, ox = nor.data[w], oy = nor.data[w + 1], oz = nor.data[w + 2];
          nx = (ox * bc[0] + oy * ca[0] + oz * ab[0]) / det;
          ny = (ox * bc[1] + oy * ca[1] + oz * ab[1]) / det;
          nz = (ox * bc[2] + oy * ca[2] + oz * ab[2]) / det;
        } else nx = ny = nz = 0;
        const l = Math.hypot(nx, ny, nz) || 1;
        N[t * 3] = nx / l; N[t * 3 + 1] = ny / l; N[t * 3 + 2] = nz / l;
      }
      if (!nor) {
        for (let t = 0; t < tri; t++) {
          const o = t * 9;
          const e1 = [P[o + 3] - P[o], P[o + 4] - P[o + 1], P[o + 5] - P[o + 2]], e2 = [P[o + 6] - P[o], P[o + 7] - P[o + 1], P[o + 8] - P[o + 2]];
          const f = cross(e1, e2), l = Math.hypot(...f) || 1;
          for (let k = 0; k < 3; k++) { N[o + k * 3] = f[0] / l; N[o + k * 3 + 1] = f[1] / l; N[o + k * 3 + 2] = f[2] / l; }
        }
      }
      const mat = node.material ?? {};
      const material = {
        name: mat.name ?? "",
        baseColor: col(mat.diffuse_color ?? mat.base_color_factor),
        roughness: mat.roughness_factor ?? 1,
        metallic: mat.metallic_factor ?? 0,
        emissive: col(mat.emissive_factor),
        doubleSided: mat.draw_side !== undefined && String(mat.draw_side).toLowerCase().includes("double")
      };
      meshes.push({ name: node.name ?? "", triangles: tri, positionOffset: offset * 4, normalOffset: (offset + P.length) * 4, castShadow: node.castShadow !== false, material });
      parts.push(P, N);
      offset += P.length + N.length;
    });
    const all = new Float32Array(offset);
    let o = 0;
    for (const part of parts) { all.set(part, o); o += part.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const env = scene.physical_environment;
    const snap = env.snapshot();
    return {
      geomBase64: btoa(bin),
      desc: {
        meshes,
        pointLights: points,
        sun: { enabled: !!env.solarEnabled, direction: [...snap.sunDirectionWorld], irradiance: [...snap.sunIrradiance] },
        environment: { source: env.source, constantRadiance: environmentRadiance }
      }
    };
  }, { environmentRadiance });
  return { desc: res.desc, geom: Buffer.from(res.geomBase64, "base64") };
}

const sha = (...parts) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(typeof p === "string" ? p : p);
  return h.digest("hex").slice(0, 16);
};

/**
 * Render (or reuse) the T1 truth for one capture. `camera` is the capture camera meta (view / projection
 * matrices, position) and [width, height] the capture resolution.
 */
export function renderT1({ repoRoot, desc, geom, camera, width, height, options = {} }) {
  const o = { ...T1_DEFAULTS, ...options };
  if (desc.environment.source !== "authored" || !desc.environment.constantRadiance) {
    return { status: "INVALID", reason: `T1 needs the authored constant environment (source=${desc.environment.source}); physical sky has no Cycles equivalent yet` };
  }
  // The generator script is part of the identity: any change to render.py invalidates cached truths.
  const script = resolve(repoRoot, "tools/diagnostics/oracles/t1-cycles/render.py");
  const sceneHash = sha(JSON.stringify({ ...desc, protocol: 1 }), geom, readFileSync(script));
  const cam = { viewMatrix: camera.viewMatrix, projectionMatrix: camera.projectionMatrix, position: camera.position, width, height };
  const cameraHash = sha(JSON.stringify(cam), JSON.stringify({ s: o.samples, ss: o.sunSamples, b: o.maxBounces, ao: o.contactAoDistance }));
  const dir = resolve(repoRoot, ".local/diagnostics/oracle-cache/t1", sceneHash, cameraHash);
  if (existsSync(join(dir, "meta.json"))) return { status: "VALID", dir, cached: true, sceneHash, cameraHash };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "scene.json"), JSON.stringify({ ...desc, camera: cam }));
  writeFileSync(join(dir, "scene.bin"), geom);
  const t0 = Date.now();
  const r = spawnSync(blenderExe(repoRoot), [
    "-b", "--factory-startup", "--python-exit-code", "1", "--python", script, "--",
    "--desc", join(dir, "scene.json"), "--geom", join(dir, "scene.bin"), "--out", dir,
    "--samples", String(o.samples), "--sun-samples", String(o.sunSamples), "--max-bounces", String(o.maxBounces),
    "--contact-ao-distance", String(o.contactAoDistance)
  ], { encoding: "utf8", timeout: o.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || !existsSync(join(dir, "meta.json"))) {
    const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split(/\r?\n/).filter(Boolean).slice(-12).join("\n");
    return { status: "INVALID", reason: `blender exited ${r.status ?? r.signal}: ${tail}`, dir };
  }
  return { status: "VALID", dir, cached: false, wallMs: Date.now() - t0, sceneHash, cameraHash };
}

/** Load all planes; normals/positions converted Blender (x, y, z) -> engine (x, z, -y). */
export function loadT1(dir) {
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  const load = (group) => {
    const out = {};
    for (const [key, p] of Object.entries(meta.planes[group] ?? {})) {
      const buf = readFileSync(join(dir, p.file));
      const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4).slice();
      if (key === "normal" || key === "position") {
        for (let i = 0; i < data.length; i += 3) { const y = data[i + 1]; data[i + 1] = data[i + 2]; data[i + 2] = -y; }
      }
      out[key] = data;
    }
    return out;
  };
  return { meta, main: load("main"), sun: load("sun") };
}

/** Component radiance planes in the attribution's naming (3 floats per pixel). */
export function t1Components(t1) {
  const mul = (a, b, c) => {
    const out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = ((a[i] ?? 0) + (b ? b[i] : 0)) * c[i];
    return out;
  };
  const m = t1.main, s = t1.sun;
  const zero = new Float32Array(m.combined.length);
  return {
    combined: m.combined,
    diffuse: mul(m.diffDir, m.diffInd, m.diffCol),
    glossy: mul(m.glossDir, m.glossInd, m.glossCol),
    emit: m.emit ?? zero,
    sunOnly: s.combined ?? zero,
    sunOnlyDiffuse: s.diffDir ? mul(s.diffDir, null, s.diffCol) : zero,
    sunOnlyGlossy: s.glossDir ? mul(s.glossDir, null, s.glossCol) : zero,
    contactAo: m.contactAo ?? null
  };
}

/**
 * Round trip: per engine-valid, non-edge pixel, Cycles world position within tolerance and shading normal
 * close to the engine geometric normal (flat faces; smooth spheres use a looser test). Sun visibility: Cycles
 * sun-only diffuse irradiance / (E cos) thresholded at 0.5 against the T0 truth, away from T0 shadow edges.
 */
export function roundTrip({ width, height, surface, t1, sunIrradiance, sunDirection, t0Truth = null, t0Dist = null, options = {} }) {
  const o = { ...T1_DEFAULTS, ...options };
  const n = width * height;
  const P = t1.main.position, Nn = t1.main.normal;
  const match = new Uint8Array(n);
  const reason = new Uint8Array(n); // bit0 = position, bit1 = normal, 4 = no Cycles hit
  let geoPx = 0, geoOk = 0, posErrSum = 0, posFail = 0, normalFail = 0, missPx = 0;
  for (let i = 0; i < n; i++) {
    if (!surface.evalMask[i]) continue;
    geoPx++;
    if (P[i * 3] === 0 && P[i * 3 + 1] === 0 && P[i * 3 + 2] === 0) { reason[i] = 4; missPx++; continue; }
    const dx = P[i * 3] - surface.position[i * 3], dy = P[i * 3 + 1] - surface.position[i * 3 + 1], dz = P[i * 3 + 2] - surface.position[i * 3 + 2];
    const e = Math.hypot(dx, dy, dz);
    posErrSum += Math.min(e, 1);
    const tol = o.posAbsTol + o.posRelTol * surface.dist[i];
    let dot = Nn[i * 3] * surface.faceNormal[i * 3] + Nn[i * 3 + 1] * surface.faceNormal[i * 3 + 1] + Nn[i * 3 + 2] * surface.faceNormal[i * 3 + 2];
    dot = Math.abs(dot); // Cycles reports the shading normal of the hit side; the engine flips towards the viewer
    const pOk = e <= tol, nOk = dot >= o.normalDot;
    if (pOk && nOk) { match[i] = 1; geoOk++; }
    else { reason[i] = (pOk ? 0 : 1) | (nOk ? 0 : 2); if (!pOk) posFail++; if (!nOk) normalFail++; }
  }
  const geometryMatch = geoPx ? geoOk / geoPx : 0;
  let sunPx = 0, sunOk = 0, sunFalseLit = 0, sunFalseShadow = 0;
  const sunBad = new Uint8Array(n); // 1 = Cycles lit / T0 shadow, 2 = Cycles shadow / T0 lit
  if (t0Truth && t1.sun.diffDir) {
    const E = luminance(sunIrradiance[0], sunIrradiance[1], sunIrradiance[2]);
    const [lx, ly, lz] = sunDirection;
    for (let i = 0; i < n; i++) {
      if (!match[i] || (t0Dist && t0Dist[i] < o.sunEdgeMarginPx)) continue;
      const nd = surface.faceNormal[i * 3] * lx + surface.faceNormal[i * 3 + 1] * ly + surface.faceNormal[i * 3 + 2] * lz;
      if (nd < 0.25) continue;
      const truth = t0Truth[i]; // T0 truth is one scalar per pixel
      if (truth > 0.1 && truth < 0.9) continue;
      const d = t1.sun.diffDir;
      const vis = (luminance(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) * Math.PI) / Math.max(E * nd, 1e-6);
      sunPx++;
      if ((vis >= 0.5) === (truth >= 0.5)) sunOk++;
      else if (vis >= 0.5) { sunFalseLit++; sunBad[i] = 1; }
      else { sunFalseShadow++; sunBad[i] = 2; }
    }
  }
  const sunAgreement = sunPx ? sunOk / sunPx : null;
  const pass = geometryMatch >= o.minGeometryMatch && (sunAgreement === null || sunAgreement >= o.minSunAgreement);
  return {
    pass,
    geometryMatch: Math.round(geometryMatch * 10000) / 10000,
    meanPosErrM: Math.round((geoPx ? posErrSum / geoPx : 0) * 10000) / 10000,
    geometryPx: geoPx,
    sunAgreement: sunAgreement === null ? null : Math.round(sunAgreement * 10000) / 10000,
    sunPx,
    failures: { positionPx: posFail, normalPx: normalFail, noHitPx: missPx, sunCyclesLitT0ShadowPx: sunFalseLit, sunCyclesShadowT0LitPx: sunFalseShadow },
    match,
    reason,
    sunBad
  };
}
