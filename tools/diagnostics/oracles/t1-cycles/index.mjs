// T1 physical truth (render diagnostics v3, D4 merged card part A).
// 1. exportSceneForCycles: the live page's scene description (world-space triangles + normals, material factors,
//    sun, authored constant environment, point lights) plus the capture camera. Exported from the frame the
//    engine just rendered, so the Cycles scene cannot drift from the engine scene.
// 2. renderT1: content-addressed cache .local/diagnostics/oracle-cache/t1/<sceneHash>/<cameraHash>/; on explicitly authorized miss runs
//    Blender headless (render.py) on the GPU. The runner holds the repository GPU lock and calls this only while
//    the browser is idle, so GPU work stays serial.
// 3. loadT1 / combineT1SeedEnsemble: float planes converted to engine coordinates, plus unbiased multi-seed linear
//    radiance ensemble averaging (`variance = sigma^2 / K`, zero OIDN bias) to unlock JOD >= 9.5 / FLIP <= 0.05 gating.
// 4. roundTrip: geometry (world position / normal) agreement with the engine G-buffer and sun visibility
//    agreement with T0. A T1 that fails the round trip is INVALID evidence, never a truth.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { luminance } from "../../detectors/numeric.mjs";

export const T1_DEFAULTS = Object.freeze({
  samples: 128,
  seed: 0,
  sunSamples: 32,
  maxBounces: 8,
  contactAoDistance: 1.0,
  filterGlossy: 0, // R0-2: always explicit (Blender default 1.0 blurs glossy and loses lighting detail)
  judge: false,
  lobeBounces: null, // { diffuse, glossy, transmission } caps for the per-lobe truncation check
  timeoutMs: 60 * 60_000,
  // round trip (draft)
  posAbsTol: 0.01, // m
  posRelTol: 0.004, // of camera distance
  normalDot: 0.97,
  minGeometryMatch: 0.97,
  minSunAgreement: 0.97, // draft
  sunEdgeMarginPx: 3
});

/**
 * Decision-tier reference (refactoring plan V2 §2.9 R0-2, user decision 2026-12-12): 1024 spp per seed, no denoising,
 * no adaptive stop, Filter Glossy 0, caustics ON (a caustics-off render is decomposition only, never the truth).
 */
export const T1_JUDGE = Object.freeze({
  samples: 1024,
  sunSamples: 64,
  denoise: false,
  caustics: true,
  judge: true,
  filterGlossy: 0
});

/** Quality part of the T1 identity: every option that changes the rendered truth. */
export function t1Quality(o) {
  return {
    s: o.samples,
    ss: o.sunSamples,
    b: o.maxBounces,
    ao: o.contactAoDistance,
    dn: o.denoise !== false,
    cs: !!o.caustics,
    g: o.glassMaterials ?? [],
    sd: o.seed ?? 0,
    fg: o.filterGlossy ?? 0,
    jd: !!o.judge,
    lb: o.lobeBounces ?? null,
    // Keep default (skipSunRender / directIbl falsy) byte-identical to existing R0b caches while isolating new modes.
    ...(o.skipSunRender ? { noSun: true } : {}),
    ...(o.directIbl ? { directIbl: true } : {})
  };
}

/** Blender version recorded by the toolchain manifest (part of every T1 identity). */
export function blenderVersion(repoRoot) {
  try {
    return JSON.parse(readFileSync(resolve(repoRoot, ".local/tools/toolchain-manifest.json"), "utf8")).blender?.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Cache entry check (plan V2 §2.4): meta.json alone is not evidence. Every output listed in meta.outputs must
 * exist with the recorded size and sha256; a cache written before the manifest existed, a deleted or edited
 * plane, or a Blender version change makes the entry stale.
 */
export function verifyT1Cache(dir, { blender = null, hash = true } = {}) {
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) {
    return { ok: false, reason: "no meta.json" };
  }
  let meta;
  try { meta = JSON.parse(readFileSync(metaPath, "utf8")); } catch { return { ok: false, reason: "unreadable T1 metadata" }; }
  if (!meta?.outputs || !Object.keys(meta.outputs).length) {
    return { ok: false, reason: "meta.json has no output manifest (pre-A3 cache)" };
  }
  if (blender && meta.blenderVersion && !String(meta.blenderVersion).startsWith(String(blender).split(".").slice(0, 2).join("."))) {
    return { ok: false, reason: `rendered by Blender ${meta.blenderVersion}, toolchain is ${blender}` };
  }
  for (const group of Object.values(meta.planes ?? {})) {
    for (const plane of Object.values(group)) {
      if (!Object.hasOwn(meta.outputs, plane.file)) return { ok: false, reason: "unlisted T1 output: " + plane.file };
    }
  }
  for (const [file, rec] of Object.entries(meta.outputs)) {
    const fp = join(dir, file);
    if (!existsSync(fp)) {
      return { ok: false, reason: `output ${file} missing` };
    }
    if (statSync(fp).size !== rec.bytes) {
      return { ok: false, reason: `output ${file} size changed` };
    }
    if (hash && createHash("sha256").update(readFileSync(fp)).digest("hex") !== rec.sha256) {
      return { ok: false, reason: `output ${file} content changed` };
    }
  }
  return { ok: true, meta };
}

export function blenderExe(repoRoot) {
  const manifest = JSON.parse(readFileSync(resolve(repoRoot, ".local/tools/toolchain-manifest.json"), "utf8"));
  if (!manifest.blender?.ready) {
    throw new Error("Blender is not ready in .local/tools/toolchain-manifest.json");
  }
  return manifest.blender.exe;
}

/**
 * Runs in the page (scene protocol v2). Returns { desc, geom, textures }.
 * Exported from the frame the engine just rendered, so the Cycles scene cannot drift from the engine scene.
 */
export async function exportSceneForCycles(session, { environmentRadiance = null } = {}) {
  const res = await session.page.evaluate(({ environmentRadiance }) => {
    const bridge = globalThis.__EENGINE_ECP__;
    const scene = bridge?.scene;
    if (!scene) {
      throw new Error("bridge has no bound scene");
    }
    const col = (c) => (c ? (c.r !== undefined ? [c.r, c.g, c.b] : [c[0], c[1], c[2]]) : [0, 0, 0]);
    const alphaOf = (c) => (c ? (c.a !== undefined ? c.a : c[3] ?? 1) : 1);
    const b64 = (view) => {
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    };
    const warnings = [];
    const textures = [];
    const texIds = new Map();
    const textureId = (tex) => {
      if (!tex) {
        return null;
      }
      if (texIds.has(tex)) {
        return texIds.get(tex);
      }
      const id = textures.length;
      texIds.set(tex, id);
      const registry = globalThis.__EENGINE_T1_TEXTURE_SOURCES__;
      const raw = !tex.image && registry && tex.label ? registry.get(tex.label) : null;
      const img = tex.image ?? raw?.image;
      const rec = { id, label: tex.label ?? "", wrapS: tex.wrapS, wrapT: tex.wrapT, colorSpace: img?.color_space ?? null, kind: "unsupported", fromRegistry: !!raw };
      const src = img?.source;
      try {
        if (!img) {
          rec.reason = tex.image_source ? `cooked ImageTextureSource '${tex.label}' and no raw source registered in __EENGINE_T1_TEXTURE_SOURCES__` : "texture has no image";
        } else if (img.encoded_mime_type) {
          const v = src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
          Object.assign(rec, { kind: "encoded", mime: img.encoded_mime_type, bytes: b64(v) });
        } else if (src && ArrayBuffer.isView(src.data)) {
          Object.assign(rec, { kind: "raw", width: src.width, height: src.height, channels: src.itemSize, dataType: img.data_type, normalized: img.normalized !== false, bytes: b64(src.data) });
        } else if (src && (ArrayBuffer.isView(src) || src instanceof ArrayBuffer)) {
          const v = src instanceof ArrayBuffer ? new Uint8Array(src) : src;
          Object.assign(rec, { kind: "raw", width: img.width, height: img.height, channels: img.channel_count, dataType: img.data_type, normalized: img.normalized !== false, bytes: b64(v) });
        } else if (src && typeof src.width === "number" && typeof OffscreenCanvas !== "undefined") {
          const c = new OffscreenCanvas(src.width, src.height);
          const g = c.getContext("2d");
          g.drawImage(src, 0, 0);
          const d = g.getImageData(0, 0, src.width, src.height).data;
          Object.assign(rec, { kind: "raw", width: src.width, height: src.height, channels: 4, dataType: "uint8", normalized: true, bytes: b64(d) });
        } else {
          rec.reason = `unknown image source ${Object.prototype.toString.call(src)}`;
        }
      } catch (e) {
        rec.reason = `read failed: ${e?.message ?? e}`;
      }
      if (rec.kind === "unsupported") {
        warnings.push(`texture ${id} '${rec.label}': ${rec.reason}`);
      }
      textures.push(rec);
      return id;
    };
    const slot = (mat, texKey, uvKey) => {
      const tex = mat[texKey];
      if (!tex) {
        return null;
      }
      const uvSet = mat[`${uvKey}_uv_set`] ?? 0;
      if (uvSet !== 0) {
        warnings.push(`material '${mat.name}' ${texKey} uses uv set ${uvSet}; only uv0 is exported`);
      }
      return { texture: textureId(tex), uvSet, offset: [...(mat[`${uvKey}_uv_offset`] ?? [0, 0])], scale: [...(mat[`${uvKey}_uv_scale`] ?? [1, 1])], rotation: mat[`${uvKey}_uv_rotation`] ?? 0 };
    };
    const materialOf = (mat) => ({
      name: mat.name ?? "",
      unlit: !!mat.is_unlit,
      baseColor: col(mat.diffuse_color ?? mat.base_color_factor),
      alpha: alphaOf(mat.diffuse_color),
      transparencyMode: mat.transparency_mode ?? 0,
      alphaCutoff: mat.alpha_cutoff ?? 0.5,
      doubleSided: mat.draw_side === 1,
      roughness: mat.roughness_factor ?? 1,
      metallic: mat.metallic_factor ?? 0,
      ior: mat.ior_factor ?? 1.5,
      transmission: mat.transmission_factor ?? 0,
      specular: mat.specular_factor ?? 1,
      specularColor: col(mat.specular_color_factor ?? [1, 1, 1]),
      emissive: col(mat.emissive_factor),
      normalScale: mat.normal_scale ?? 1,
      clearcoat: mat.clearcoat_factor ?? 0,
      clearcoatRoughness: mat.clearcoat_roughness_factor ?? 0,
      clearcoatNormalScale: mat.clearcoat_normal_scale ?? 1,
      coatTint: col(mat.coat_tint ?? [1, 1, 1]),
      coatIor: mat.coat_ior_factor ?? 1.5,
      coatDarkening: mat.coat_darkening_factor ?? 1,
      diffuseRoughness: mat.diffuse_roughness_factor ?? 0,
      f82Tint: col(mat.f82_tint ?? [1, 1, 1]),
      thinFilmWeight: mat.thin_film_weight ?? 0,
      thinFilmThicknessNm: mat.thin_film_thickness_nm ?? 0,
      thinFilmIor: mat.thin_film_ior ?? 1.3,
      sheenWeight: mat.fuzz_weight ?? 0,
      sheenRoughness: mat.fuzz_roughness ?? 0.5,
      sheenTint: col(mat.fuzz_color ?? [1, 1, 1]),
      anisotropy: mat.anisotropy_strength ?? 0,
      anisotropyRotation: mat.anisotropy_rotation ?? 0,
      translucencyWeight: mat.translucency_weight ?? 0,
      hasAppearanceGraph: mat.appearance_definition !== undefined,
      maps: {
        baseColor: slot(mat, "texture_albedo", "base_color"),
        normal: slot(mat, "texture_normal", "normal"),
        orm: slot(mat, "texture_orm", "orm"),
        occlusion: slot(mat, "texture_occlusion", "occlusion"),
        emissive: slot(mat, "texture_emissive", "emissive"),
        specular: slot(mat, "texture_specular", "specular"),
        specularColor: slot(mat, "texture_specular_color", "specular_color"),
        clearcoat: slot(mat, "texture_clearcoat", "clearcoat"),
        clearcoatRoughness: slot(mat, "texture_clearcoat_roughness", "clearcoat_roughness"),
        clearcoatNormal: slot(mat, "texture_clearcoat_normal", "clearcoat_normal")
      }
    });
    const matCache = new Map();
    const parts = [];
    const meshes = [];
    const points = [];
    const spots = [];
    const rects = [];
    const directionals = [];
    let offset = 0;
    const colInt = (l) => ({ color: col(l.color), intensity: l.intensity, radius: l.radius ?? 0, castsShadow: l.casts_shadow !== false });
    const pos = (m) => [m[12], m[13], m[14]];
    const axis = (m, k) => {
      const v = [m[k], m[k + 1], m[k + 2]];
      const l = Math.hypot(...v) || 1;
      return v.map((x) => x / l);
    };
    scene.root.traverse((node) => {
      if (node.visible === false) {
        return;
      }
      const m = node.worldMatrix;
      if (node.isPointLight) {
        points.push({ name: node.name ?? "", position: pos(m), distance: node.distance ?? null, ...colInt(node) });
        return;
      }
      if (node.isSpotLight) {
        spots.push({ name: node.name ?? "", position: pos(m), forward: axis(m, 8), angle: node.angle, penumbra: node.penumbra, distance: node.distance ?? null, ...colInt(node) });
        return;
      }
      if (node.isRectAreaLight) {
        rects.push({ name: node.name ?? "", position: pos(m), normal: axis(m, 8), right: axis(m, 0), width: node.width, height: node.height, twoSided: !!node.twoSided, radiance: node.radiance, distance: node.distance ?? null, areaRole: node.areaRole ?? "auto", ...colInt(node) });
        return;
      }
      if (node.isDirectionalLight) {
        directionals.push({ name: node.name ?? "", forward: axis(m, 8), ...colInt(node) });
        return;
      }
      const geometry = node.geometry;
      if (!geometry || typeof geometry.snapshot !== "function") {
        return;
      }
      const snap = geometry.snapshot();
      const P0 = snap.attributes.get("position");
      if (!P0) {
        return;
      }
      const nor = snap.attributes.get("normal");
      const uvA = snap.attributes.get("uv0") ?? snap.attributes.get("uv") ?? snap.attributes.get("texcoord0");
      const idx = snap.indices;
      const p = P0.data;
      const cc = P0.componentCount;
      const a = [m[0], m[1], m[2]];
      const b = [m[4], m[5], m[6]];
      const c = [m[8], m[9], m[10]];
      const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const bc = cross(b, c);
      const ca = cross(c, a);
      const ab = cross(a, b);
      const det = a[0] * bc[0] + a[1] * bc[1] + a[2] * bc[2];
      const tri = idx.length / 3;
      const P = new Float32Array(tri * 9);
      const N = new Float32Array(tri * 9);
      const UV = uvA ? new Float32Array(tri * 6) : null;
      const flipWinding = det < 0;
      for (let t = 0; t < idx.length; t++) {
        // Negative-determinant mirrored transforms invert triangle winding; swap corners 1 <-> 2
        // matching EEngine (`hot_instance_mirrored`) so Cycles geometric normal agrees with shading normal.
        const cInTri = t % 3;
        const srcT = flipWinding && cInTri !== 0 ? t - cInTri + (3 - cInTri) : t;
        const v = idx[srcT] * cc;
        const x = p[v];
        const y = p[v + 1];
        const z = p[v + 2];
        P[t * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
        P[t * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        P[t * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        let nx = 0;
        let ny = 0;
        let nz = 0;
        if (nor) {
          const w = idx[srcT] * nor.componentCount;
          const ox = nor.data[w];
          const oy = nor.data[w + 1];
          const oz = nor.data[w + 2];
          nx = (ox * bc[0] + oy * ca[0] + oz * ab[0]) / det;
          ny = (ox * bc[1] + oy * ca[1] + oz * ab[1]) / det;
          nz = (ox * bc[2] + oy * ca[2] + oz * ab[2]) / det;
        }
        const l = Math.hypot(nx, ny, nz) || 1;
        N[t * 3] = nx / l;
        N[t * 3 + 1] = ny / l;
        N[t * 3 + 2] = nz / l;
        if (UV) {
          const w = idx[srcT] * uvA.componentCount;
          UV[t * 2] = uvA.data[w];
          UV[t * 2 + 1] = uvA.data[w + 1];
        }
      }
      if (!nor) {
        for (let t = 0; t < tri; t++) {
          const o = t * 9;
          const e1 = [P[o + 3] - P[o], P[o + 4] - P[o + 1], P[o + 5] - P[o + 2]];
          const e2 = [P[o + 6] - P[o], P[o + 7] - P[o + 1], P[o + 8] - P[o + 2]];
          const f = cross(e1, e2);
          const l = Math.hypot(...f) || 1;
          for (let k = 0; k < 3; k++) {
            N[o + k * 3] = f[0] / l;
            N[o + k * 3 + 1] = f[1] / l;
            N[o + k * 3 + 2] = f[2] / l;
          }
        }
      }
      const mat = node.material ?? {};
      if (!matCache.has(mat)) {
        matCache.set(mat, materialOf(mat));
      }
      const material = matCache.get(mat);
      if (material.hasAppearanceGraph) {
        warnings.push(`mesh '${node.name}' material '${material.name}' has a custom appearance graph; exported as factors + standard maps`);
      }
      if (material.maps.normal && !UV) {
        warnings.push(`mesh '${node.name}' has a normal map but no uv0`);
      }
      const rec = { name: node.name ?? "", triangles: tri, positionOffset: offset * 4, normalOffset: (offset + P.length) * 4, uvOffset: UV ? (offset + P.length + N.length) * 4 : null, castShadow: node.castShadow !== false, material };
      meshes.push(rec);
      parts.push(P, N);
      offset += P.length + N.length;
      if (UV) {
        parts.push(UV);
        offset += UV.length;
      }
    });
    const all = new Float32Array(offset);
    let o = 0;
    for (const part of parts) {
      all.set(part, o);
      o += part.length;
    }
    const env = scene.physical_environment;
    const snap = env.snapshot();
    const vsmLightSize = Number(bridge.renderer?.vsmSettings?.lightSize ?? 1.0);
    const sunAngularDiameterDeg = (2 * Math.atan(Math.max(0.0005, vsmLightSize * 0.00465)) * 180) / Math.PI;
    const hf = scene.volumetrics?.heightFog;
    const hfMaxExt = hf?.enabled ? Math.max(Number(hf.extinction?.[0] ?? 0), Number(hf.extinction?.[1] ?? 0), Number(hf.extinction?.[2] ?? 0)) : 0;
    const volumetrics = hf?.enabled && hfMaxExt >= 1e-3 ? {
      scattering: [Number(hf.scattering?.[0] ?? 0), Number(hf.scattering?.[1] ?? 0), Number(hf.scattering?.[2] ?? 0)],
      extinction: [Number(hf.extinction?.[0] ?? 0), Number(hf.extinction?.[1] ?? 0), Number(hf.extinction?.[2] ?? 0)],
      baseHeight: Number(hf.baseHeight ?? 0),
      heightFalloff: Number(hf.heightFalloff ?? 0),
      g: Number(hf.g ?? 0),
      maxDistance: Number(hf.maxDistance ?? 120)
    } : null;
    return {
      geomBase64: b64(all),
      textures,
      desc: {
        protocol: "eengine-t1-scene-v2",
        meshes,
        pointLights: points,
        spotLights: spots,
        rectLights: rects,
        directionalLights: directionals,
        sun: { enabled: !!env.solarEnabled, direction: [...snap.sunDirectionWorld], irradiance: [...snap.sunIrradiance], angularDiameterDeg: sunAngularDiameterDeg },
        environment: { source: env.source, constantRadiance: environmentRadiance },
        ...(volumetrics ? { volumetrics } : {}),
        warnings
      }
    };
  }, { environmentRadiance });
  const textures = res.textures.map((t) => ({ ...t, bytes: t.bytes ? Buffer.from(t.bytes, "base64") : null }));
  return { desc: res.desc, geom: Buffer.from(res.geomBase64, "base64"), textures };
}

const halfToFloat = (h) => {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  if (e === 0) {
    return s * f * 2 ** -24;
  }
  if (e === 31) {
    return f ? NaN : s * Infinity;
  }
  return s * (1 + f / 1024) * 2 ** (e - 15);
};

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/**
 * Decode an exported raw texture to linear float32 RGBA, rows top-to-bottom (engine order).
 */
export function decodeTexture(t) {
  if (t.kind !== "raw") {
    return null;
  }
  const { width: w, height: h, channels: ch } = t;
  const n = w * h;
  const b = t.bytes;
  let read;
  if (t.dataType === "uint8" || t.dataType === "uint8clamped") {
    const v = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    read = (i) => v[i] / 255;
  } else if (t.dataType === "uint16") {
    const v = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    read = t.colorSpace === 2 ? (i) => halfToFloat(v[i]) : (i) => v[i] / 65535;
  } else if (t.dataType === "float32") {
    const v = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    read = (i) => v[i];
  } else if (t.dataType === "float16") {
    const v = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    read = (i) => halfToFloat(v[i]);
  } else {
    throw new Error(`texture ${t.id}: unsupported data type ${t.dataType}`);
  }
  const out = new Float32Array(n * 4);
  const srgb = t.colorSpace === 1;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 4; c++) {
      let v;
      if (c < ch) {
        v = read(i * ch + c);
      } else if (c === 3) {
        v = 1;
      } else {
        v = ch === 1 ? read(i * ch) : 0;
      }
      if (srgb && c < 3) {
        v = srgbToLinear(v);
      }
      out[i * 4 + c] = v;
    }
  }
  return { width: w, height: h, data: out };
}

/** Write textures next to the scene: raw -> <id>.f32 (linear RGBA, rows top-to-bottom), encoded -> original bytes. */
export function writeSceneTextures(dir, textures) {
  const index = [];
  for (const t of textures) {
    const base = { id: t.id, label: t.label, wrapS: t.wrapS, wrapT: t.wrapT, colorSpace: t.colorSpace, kind: t.kind };
    if (t.kind === "raw") {
      const d = decodeTexture(t);
      const file = `tex${t.id}.f32`;
      writeFileSync(join(dir, file), Buffer.from(d.data.buffer));
      index.push({ ...base, file, width: d.width, height: d.height, format: "f32-rgba-linear" });
    } else if (t.kind === "encoded") {
      const ext = t.mime === "image/png" ? "png" : t.mime === "image/jpeg" ? "jpg" : t.mime === "image/webp" ? "webp" : "bin";
      const file = `tex${t.id}.${ext}`;
      writeFileSync(join(dir, file), t.bytes);
      index.push({ ...base, file, format: "encoded", mime: t.mime });
    } else {
      index.push({ ...base, reason: t.reason });
    }
  }
  return index;
}

/** Windowed distance fade of the engine (DirectLightingReference.lightSphereDistanceAttenuation), worst case over the scene bounds. */
export function distanceFadeWarnings(desc, geom) {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const m of desc.meshes) {
    const p = new Float32Array(geom.buffer, geom.byteOffset + m.positionOffset, m.triangles * 9);
    for (let i = 0; i < p.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], p[i + k]);
        hi[k] = Math.max(hi[k], p[i + k]);
      }
    }
  }
  const out = [];
  for (const l of [...(desc.pointLights ?? []), ...(desc.spotLights ?? []), ...(desc.rectLights ?? [])]) {
    const cutoff = l.distance;
    if (!(cutoff > 0) || cutoff > 1e30) {
      continue;
    }
    let far = 0;
    for (let c = 0; c < 8; c++) {
      const q = [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]];
      far = Math.max(far, Math.hypot(q[0] - l.position[0], q[1] - l.position[1], q[2] - l.position[2]));
    }
    const r = Math.max(0, far - (l.radius ?? 0)) / cutoff;
    const fade = Math.max(0, 1 - r ** 4) ** 2;
    if (fade < 0.98) {
      out.push(`light '${l.name}': engine distance window ${cutoff} m fades to ${fade.toFixed(3)} at the scene bounds (${far.toFixed(1)} m); Cycles has no window`);
    }
  }
  return out;
}

const sha = (...parts) => {
  const h = createHash("sha256");
  for (const p of parts) {
    h.update(typeof p === "string" ? p : p);
  }
  return h.digest("hex").slice(0, 16);
};

/**
 * Render (or reuse) the T1 truth for one capture.
 */
export function renderT1({ repoRoot, desc, geom, textures = [], environmentMap = null, camera, width, height, options = {} }) {
  const o = { ...T1_DEFAULTS, ...options };
  if (!environmentMap && (desc.environment.source !== "authored" || !desc.environment.constantRadiance)) {
    return { status: "INVALID", reason: `T1 needs the authored constant environment or a baked environment map (source=${desc.environment.source})` };
  }
  const unsupported = textures.filter((x) => x.kind === "unsupported");
  if (unsupported.length && !o.allowMissingTextures) {
    return { status: "INVALID", reason: `textures not exportable: ${unsupported.map((x) => `${x.id} ${x.reason}`).join("; ")}` };
  }
  const script = resolve(repoRoot, "tools/diagnostics/oracles/t1-cycles/render.py");
  const texHash = sha(...textures.map((x) => JSON.stringify({ ...x, bytes: undefined })), ...textures.filter((x) => x.bytes).map((x) => x.bytes));
  const envHash = environmentMap ? sha(JSON.stringify([environmentMap.width, environmentMap.height]),
    Buffer.from(environmentMap.data.buffer, environmentMap.data.byteOffset, environmentMap.data.byteLength),
    environmentMap.strength == null || environmentMap.strength === 1 ? "" : String(environmentMap.strength)) : "none";
  const calibrationPath = resolve(repoRoot, ".local/diagnostics/t1-calibration.json");
  const calibration = existsSync(calibrationPath) ? JSON.parse(readFileSync(calibrationPath, "utf8")) : null;
  const hasLocal = (desc.pointLights?.length ?? 0) + (desc.spotLights?.length ?? 0) + (desc.rectLights?.length ?? 0) > 0;
  if (hasLocal && !calibration && !o.allowUncalibrated) {
    return { status: "INVALID", reason: "local lights need .local/diagnostics/t1-calibration.json (run oracles/t1-cycles/calibrate.py)" };
  }
  const badScale = calibration ? Object.entries(calibration.scale ?? {}).filter(([, s]) => !(Math.abs(s - 1) <= 0.01)) : [];
  if (badScale.length && !o.allowUncalibrated) {
    return { status: "INVALID", reason: `light calibration deviates > 1%: ${badScale.map(([k, s]) => `${k}=${s}`).join(", ")}` };
  }
  const blender = blenderVersion(repoRoot);
  const sceneHash = sha(JSON.stringify({ ...desc, warnings: undefined, protocol: 2 }), geom, readFileSync(script), texHash, envHash, JSON.stringify(calibration?.scale ?? null), `blender ${blender}`);
  const cam = { viewMatrix: camera.viewMatrix, projectionMatrix: camera.projectionMatrix, position: camera.position, width, height };
  if (o.judge && o.denoise !== false) {
    return { status: "INVALID", reason: "judge-tier T1 must not be denoised (plan V2 §2.9 R0-2)" };
  }
  const quality = t1Quality(o);
  const cameraHash = sha(JSON.stringify(cam), JSON.stringify(quality));
  const dir = resolve(repoRoot, ".local/diagnostics/oracle-cache/t1", sceneHash, cameraHash);
  let staleReason = null;
  if (existsSync(join(dir, "meta.json"))) {
    const v = verifyT1Cache(dir, { blender });
    if (v.ok) {
      return { status: "VALID", dir, cached: true, sceneHash, cameraHash, seed: o.seed ?? 0, blender };
    }
    staleReason = v.reason;
  }
  if (!o.allowReferenceBuild) {
    return { status: "UNCOVERED", reason: staleReason ?? "missing T1 cache; use --build-references explicitly", dir, sceneHash, cameraHash };
  }
  mkdirSync(dir, { recursive: true });
  const texIndex = writeSceneTextures(dir, textures);
  let env = null;
  if (environmentMap) {
    writeFileSync(join(dir, "environment.f32"), Buffer.from(environmentMap.data.buffer, environmentMap.data.byteOffset, environmentMap.data.byteLength));
    env = { file: "environment.f32", width: environmentMap.width, height: environmentMap.height, format: "f32-rgb-linear-equirect", strength: environmentMap.strength ?? 1 };
  }
  writeFileSync(join(dir, "scene.json"), JSON.stringify({ ...desc, camera: cam, textures: texIndex, environmentMap: env }));
  writeFileSync(join(dir, "scene.bin"), geom);
  const t0 = Date.now();
  const args = [
    "-b", "--factory-startup", "--python-exit-code", "1", "--python", script, "--",
    "--desc", join(dir, "scene.json"), "--geom", join(dir, "scene.bin"), "--out", dir,
    "--samples", String(o.samples), "--sun-samples", String(o.sunSamples), "--max-bounces", String(o.maxBounces),
    "--contact-ao-distance", String(o.contactAoDistance), "--seed", String(o.seed ?? 0)
  ];
  args.push("--filter-glossy", String(o.filterGlossy ?? 0));
  if (o.judge) {
    args.push("--judge");
  }
  for (const [lobe, n] of Object.entries(o.lobeBounces ?? {})) {
    if (n != null) {
      args.push(`--${lobe}-bounces`, String(n));
    }
  }
  if (o.denoise === false) {
    args.push("--no-denoise");
  }
  if (o.caustics) {
    args.push("--caustics");
  }
  if (o.glassMaterials?.length) {
    args.push("--glass-materials", o.glassMaterials.join(","));
  }
  if (o.skipSunRender) {
    args.push("--skip-sun");
  }
  if (o.directIbl) {
    args.push("--direct-ibl");
  }
  if (calibration) {
    args.push("--calibration", calibrationPath);
  }
  const r = spawnSync(blenderExe(repoRoot), args, { encoding: "utf8", timeout: o.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || !existsSync(join(dir, "meta.json"))) {
    const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split(/\r?\n/).filter(Boolean).slice(-12).join("\n");
    return { status: "INVALID", reason: `blender exited ${r.status ?? r.signal}: ${tail}`, dir };
  }
  const fresh = verifyT1Cache(dir, { blender, hash: false });
  if (!fresh.ok) {
    return { status: "INVALID", reason: `fresh render fails its own manifest: ${fresh.reason}`, dir };
  }
  return { status: "VALID", dir, cached: false, wallMs: Date.now() - t0, sceneHash, cameraHash, seed: o.seed ?? 0, blender, ...(staleReason ? { replacedStaleCache: staleReason } : {}) };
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
        for (let i = 0; i < data.length; i += 3) {
          const y = data[i + 1];
          data[i + 1] = data[i + 2];
          data[i + 2] = -y;
        }
      }
      out[key] = data;
    }
    return out;
  };
  return { meta, main: load("main"), sun: load("sun") };
}

/**
 * Unbiased linear-radiance ensemble average across K >= 2 independent-seed T1 cache directories (variance = sigma^2 / K).
 * Streams one seed at a time (cutting peak RAM & HDD I/O by Kx when `planes` is narrowed, e.g. `["main.combined"]`),
 * and rejects duplicate seeds/directories, mismatched scene/camera/blender/settings identity, or non-finite radiance values.
 */
export function combineT1SeedEnsemble(runs, { blender = null, hash = true, planes = null } = {}) {
  if (!Array.isArray(runs) || runs.length < 2) {
    return { status: "INVALID", reason: "combineT1SeedEnsemble requires >= 2 independent-seed T1 runs" };
  }
  const planeAllow = Array.isArray(planes) && planes.length > 0 ? new Set(planes) : null;
  const dirs = [];
  const seeds = [];
  const metas = [];
  let baseIdentity = null;

  for (const item of runs) {
    const dir = typeof item === "string" ? item : item?.dir;
    if (!dir) {
      return { status: "INVALID", reason: "missing T1 cache directory in ensemble" };
    }
    const absDir = resolve(dir);
    if (dirs.includes(absDir)) {
      return { status: "INVALID", reason: `duplicate cache directory in ensemble: ${absDir}` };
    }
    const verified = verifyT1Cache(absDir, { blender, hash });
    if (!verified.ok) {
      return { status: "INVALID", reason: `invalid T1 cache member (${absDir}): ${verified.reason}` };
    }
    const meta = verified.meta;
    const seed = meta.seed ?? meta.settings?.seed;
    if (!Number.isSafeInteger(seed)) {
      return { status: "INVALID", reason: `T1 cache member lacks integer seed (${absDir})` };
    }
    if (seeds.includes(seed)) {
      return { status: "INVALID", reason: `duplicate seed ${seed} in T1 ensemble` };
    }
    const sceneJsonPath = join(absDir, "scene.json");
    const sceneObj = existsSync(sceneJsonPath) ? JSON.parse(readFileSync(sceneJsonPath, "utf8")) : null;
    const sceneBinPath = join(absDir, "scene.bin");
    const sceneBinSig = existsSync(sceneBinPath)
      ? (hash
          ? createHash("sha256").update(readFileSync(sceneBinPath)).digest("hex")
          : String(statSync(sceneBinPath).size))
      : null;
    const blenderMajorMinor = meta.blenderVersion ? String(meta.blenderVersion).split(".").slice(0, 2).join(".") : null;
    const identity = JSON.stringify({
      width: meta.width,
      height: meta.height,
      samples: meta.samples,
      tier: meta.tier ?? null,
      blenderMajorMinor,
      glassMaterials: meta.glassMaterials ?? null,
      lightScale: meta.lightScale ?? meta.calibrationScale ?? null,
      settings: meta.settings ? { ...meta.settings, seed: undefined } : null,
      sceneHash: typeof item === "object" && item?.sceneHash ? item.sceneHash : null,
      sceneBinSig,
      camera: sceneObj?.camera ?? null,
      environment: sceneObj?.environment ?? null,
      environmentMap: sceneObj?.environmentMap ?? null,
      sun: sceneObj?.sun ?? null,
      meshCount: Array.isArray(sceneObj?.meshes) ? sceneObj.meshes.length : null
    });
    if (!baseIdentity) {
      baseIdentity = identity;
    } else if (identity !== baseIdentity) {
      return { status: "INVALID", reason: "T1 ensemble members differ in scene, blender, resolution, camera, or render quality identity" };
    }
    dirs.push(absDir);
    seeds.push(seed);
    metas.push(meta);
  }

  const k = dirs.length;
  const invK = 1 / k;
  const half = Math.floor(k / 2);

  const loadPlane = (dir, meta, groupName, key) => {
    const p = meta.planes?.[groupName]?.[key];
    if (!p?.file) {
      return null;
    }
    const buf = readFileSync(join(dir, p.file));
    const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4).slice();
    if (key === "position" || key === "normal") {
      for (let i = 0; i < data.length; i += 3) {
        const y = data[i + 1];
        data[i + 1] = data[i + 2];
        data[i + 2] = -y;
      }
    }
    return data;
  };

  const outGroups = { main: {}, sun: {} };
  const accumulators = { main: new Map(), sun: new Map() };
  let halfA = null;
  let halfB = null;

  for (const groupName of ["main", "sun"]) {
    for (const key of Object.keys(metas[0].planes?.[groupName] ?? {})) {
      const fqKey = `${groupName}.${key}`;
      if (planeAllow && !planeAllow.has(fqKey)) {
        continue;
      }
      if (!metas.every((m) => m.planes?.[groupName]?.[key]?.file)) {
        continue;
      }
      if (key === "position" || key === "normal") {
        outGroups[groupName][key] = loadPlane(dirs[0], metas[0], groupName, key);
        continue;
      }
      accumulators[groupName].set(key, null);
    }
  }

  for (let m = 0; m < k; m++) {
    for (const groupName of ["main", "sun"]) {
      for (const [key, acc] of accumulators[groupName].entries()) {
        const src = loadPlane(dirs[m], metas[m], groupName, key);
        if (!src) {
          continue;
        }
        let sum = acc;
        if (!sum) {
          sum = new Float64Array(src.length);
          accumulators[groupName].set(key, sum);
          if (groupName === "main" && key === "combined" && half >= 1) {
            halfA = new Float64Array(src.length);
            halfB = new Float64Array(src.length);
          }
        } else if (src.length !== sum.length) {
          return { status: "INVALID", reason: `plane length mismatch in ${groupName}.${key} of seed ${seeds[m]}` };
        }
        const isFirstHalf = groupName === "main" && key === "combined" && half >= 1 && m < half;
        const isSecondHalf = groupName === "main" && key === "combined" && half >= 1 && m >= k - half;
        for (let i = 0; i < src.length; i++) {
          const val = src[i];
          if (!Number.isFinite(val)) {
            return { status: "INVALID", reason: `non-finite value in ${groupName}.${key} of seed ${seeds[m]}` };
          }
          sum[i] += val;
          if (isFirstHalf) {
            halfA[i] += val;
          } else if (isSecondHalf) {
            halfB[i] += val;
          }
        }
      }
    }
  }

  for (const groupName of ["main", "sun"]) {
    for (const [key, sum] of accumulators[groupName].entries()) {
      if (!sum) {
        continue;
      }
      const out = new Float32Array(sum.length);
      for (let i = 0; i < sum.length; i++) {
        out[i] = sum[i] * invK;
      }
      outGroups[groupName][key] = out;
    }
  }

  // Split-half linear RGB relative MAD (`firstHalf` vs `secondHalf`) quantifies residual Monte Carlo self-noise.
  const combLen = outGroups.main.combined?.length ?? 0;
  const splitHalfRelMad = [0, 0, 0];
  let halfAF32 = null;
  let halfBF32 = null;
  if (half >= 1 && halfA && halfB && combLen > 0) {
    const invHalf = 1 / half;
    halfAF32 = new Float32Array(combLen);
    halfBF32 = new Float32Array(combLen);
    for (let i = 0; i < combLen; i++) {
      halfAF32[i] = halfA[i] * invHalf;
      halfBF32[i] = halfB[i] * invHalf;
    }
    for (let c = 0; c < 3; c++) {
      let absDiff = 0;
      let meanSum = 0;
      for (let idx = c; idx < combLen; idx += 3) {
        const a = halfAF32[idx];
        const b = halfBF32[idx];
        absDiff += Math.abs(a - b);
        meanSum += 0.5 * (a + b);
      }
      splitHalfRelMad[c] = meanSum > 1e-9 ? +(absDiff / meanSum).toFixed(6) : 0;
    }
  }

  const perSeedSamples = metas[0].samples ?? 0;
  return {
    status: "VALID",
    seedCount: k,
    seeds,
    dirs,
    samplesPerSeed: perSeedSamples,
    effectiveSamples: perSeedSamples * k,
    splitHalfRelMad,
    ...(halfAF32 && halfBF32 ? { halfA: halfAF32, halfB: halfBF32 } : {}),
    meta: { ...metas[0], seeds, seedCount: k, effectiveSamples: perSeedSamples * k },
    main: outGroups.main,
    sun: outGroups.sun
  };
}

/** Component radiance planes in the attribution's naming (3 floats per pixel). */
export function t1Components(t1) {
  const mul = (a, b, c) => {
    const out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) {
      out[i] = ((a[i] ?? 0) + (b ? b[i] : 0)) * c[i];
    }
    return out;
  };
  const m = t1.main;
  const s = t1.sun;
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
 * close to the engine geometric normal.
 */
export function roundTrip({ width, height, surface, t1, sunIrradiance, sunDirection, t0Truth = null, t0Dist = null, options = {} }) {
  const o = { ...T1_DEFAULTS, ...options };
  const n = width * height;
  const P = t1.main.position;
  const Nn = t1.main.normal;
  const match = new Uint8Array(n);
  const reason = new Uint8Array(n);
  let geoPx = 0;
  let geoOk = 0;
  let posErrSum = 0;
  let posFail = 0;
  let normalFail = 0;
  let missPx = 0;
  for (let i = 0; i < n; i++) {
    if (!surface.evalMask[i]) {
      continue;
    }
    geoPx++;
    if (P[i * 3] === 0 && P[i * 3 + 1] === 0 && P[i * 3 + 2] === 0) {
      reason[i] = 4;
      missPx++;
      continue;
    }
    const dx = P[i * 3] - surface.position[i * 3];
    const dy = P[i * 3 + 1] - surface.position[i * 3 + 1];
    const dz = P[i * 3 + 2] - surface.position[i * 3 + 2];
    const e = Math.hypot(dx, dy, dz);
    posErrSum += Math.min(e, 1);
    const tol = o.posAbsTol + o.posRelTol * surface.dist[i];
    let dot = Nn[i * 3] * surface.faceNormal[i * 3] + Nn[i * 3 + 1] * surface.faceNormal[i * 3 + 1] + Nn[i * 3 + 2] * surface.faceNormal[i * 3 + 2];
    dot = Math.abs(dot);
    const pOk = e <= tol;
    const nOk = dot >= o.normalDot;
    if (pOk && nOk) {
      match[i] = 1;
      geoOk++;
    } else {
      reason[i] = (pOk ? 0 : 1) | (nOk ? 0 : 2);
      if (!pOk) {
        posFail++;
      }
      if (!nOk) {
        normalFail++;
      }
    }
  }
  const geometryMatch = geoPx ? geoOk / geoPx : 0;
  let sunPx = 0;
  let sunOk = 0;
  let sunFalseLit = 0;
  let sunFalseShadow = 0;
  const sunBad = new Uint8Array(n);
  if (t0Truth && t1.sun.diffDir) {
    const E = luminance(sunIrradiance[0], sunIrradiance[1], sunIrradiance[2]);
    const [lx, ly, lz] = sunDirection;
    for (let i = 0; i < n; i++) {
      if (!match[i] || (t0Dist && t0Dist[i] < o.sunEdgeMarginPx)) {
        continue;
      }
      const nd = surface.faceNormal[i * 3] * lx + surface.faceNormal[i * 3 + 1] * ly + surface.faceNormal[i * 3 + 2] * lz;
      if (nd < 0.25) {
        continue;
      }
      const truth = t0Truth[i];
      if (truth > 0.1 && truth < 0.9) {
        continue;
      }
      const d = t1.sun.diffDir;
      const vis = (luminance(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) * Math.PI) / Math.max(E * nd, 1e-6);
      sunPx++;
      if ((vis >= 0.5) === (truth >= 0.5)) {
        sunOk++;
      } else if (vis >= 0.5) {
        sunFalseLit++;
        sunBad[i] = 1;
      } else {
        sunFalseShadow++;
        sunBad[i] = 2;
      }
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
