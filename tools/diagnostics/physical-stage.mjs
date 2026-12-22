// D4 merged card, part A: physical stage. For a converged static pose: capture the lighting decomposition,
// export the live scene to the T1 Cycles oracle, gate the truth with the round trip, run blockiness /
// dark-hole / energy-roi against it, attribute every finding to a lighting owner and write evidence images.
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { captureChannels, pick, REPO_ROOT } from "./browser/session.mjs";
import { detectBlockiness, detectDarkHoles, detectEnergyRoi } from "./detectors/physical.mjs";
import { luminance } from "./detectors/numeric.mjs";
import { attributePhysical } from "./attribution/physical.mjs";
import { exportSceneForCycles, loadT1, renderT1, roundTrip, t1Components } from "./oracles/t1-cycles/index.mjs";
import { reconstructSurface } from "./oracles/surface.mjs";
import { analyticSunVisibility } from "./oracles/t0-analytic-shadow.mjs";
import { distanceTransform } from "./lib/raster.mjs";
import { encodePng } from "./lib/png.mjs";
import { resamplePlane } from "./lib/resample.mjs";

const FLOAT_PLANES = [
  "linear_hdr",
  "depth_linear",
  "term_total",
  "term_sun",
  "term_local",
  "term_local_diff",
  "term_diff_ind",
  "term_spec_ind",
  "term_emit",
  "indirect_diffuse",
  "indirect_specular",
  "emissive",
  "sssr_raw"
];
const HALF_PLANES = ["geo_normal", "roughness_metallic", "local_direct", "albedo", "ao"];

function t0EdgeDistance(truth, width, height) {
  const edge = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x, a = truth[i] >= 0.5;
    if ((x + 1 < width && a !== truth[i + 1] >= 0.5) || (y + 1 < height && a !== truth[i + width] >= 0.5)) edge[i] = 1;
  }
  return distanceTransform(edge, width, height);
}

/**
 * Adds result.t1, result.metrics.{blockiness,"dark-hole","energy-roi"} and result.physicalFindings.
 * On a failed or impossible T1 the pose becomes INVALID (truth unusable), never PASS.
 */
export async function runPhysicalStage(session, caseDef, pose, result, outDir) {
  const cfg = { ...(caseDef.t1 ?? {}), ...(pose.t1 === true ? {} : pose.t1 ?? {}) };
  const t0 = Date.now();
  // Read non-term float planes, all 7 lighting-term planes (single lightingTermsRaw map), and half planes
  // in 3 bounded batches so Base64 payloads stay well below V8's 536 MB String::kMaxLength ceiling at 1080p.
  const termPlanes = FLOAT_PLANES.filter((n) => n.startsWith("term_"));
  const baseFloatPlanes = FLOAT_PLANES.filter((n) => !n.startsWith("term_"));
  const ch = {
    ...(await captureChannels(session, baseFloatPlanes)),
    ...(await captureChannels(session, termPlanes)),
    ...(await captureChannels(session, HALF_PLANES, { float32: false }))
  };
  const base = ch.depth_linear;
  const fail = (reason) => {
    result.t1 = { status: "INVALID", reason };
    result.invalidReasons = [...(result.invalidReasons ?? []), `T1: ${reason}`];
    result.verdict = { status: "INVALID", checks: result.verdict?.checks ?? [] };
  };
  if (!base?.available || !ch.linear_hdr?.available) return fail("depth_linear / linear_hdr unavailable");
  const { width, height } = base;
  const take = (name, comps) => {
    const c = ch[name];
    if (!c?.available) return null;
    const raw = pick(c, comps);
    if (c.width === width && c.height === height) return raw;
    return resamplePlane(raw, c.width, c.height, width, height, comps.length);
  };
  const hasTerms = !!(ch.term_total?.available && (ch.term_total.stats?.max?.[0] > 0 || ch.term_total.stats?.max?.[1] > 0 || ch.term_total.stats?.max?.[2] > 0));
  const camera = base.meta.camera;
  const exported = await exportSceneForCycles(session, { environmentRadiance: cfg.environmentRadiance ?? null });
  const surface = reconstructSurface({ width, height, depth: pick(base, [1]), linearDistance: pick(base, [0]), normal: take("geo_normal", [0, 1, 2]), camera }, { sunDirection: exported.desc.sun.direction, minNdotL: -2 });
  const t1Run = renderT1({ repoRoot: REPO_ROOT, desc: exported.desc, geom: exported.geom, textures: exported.textures, camera, width, height, options: { ...cfg.options, allowReferenceBuild: caseDef.allowReferenceBuild === true } });
  if (t1Run.status !== "VALID") return fail(t1Run.reason);
  const t1 = loadT1(t1Run.dir);
  if (t1.meta.width !== width || t1.meta.height !== height) return fail(`T1 ${t1.meta.width}x${t1.meta.height} != ${width}x${height}`);

  // Sun-visibility round trip against T0 on the same reconstructed surface.
  let t0Truth = null, t0Dist = null;
  if (exported.desc.sun.enabled) {
    const sunSurface = reconstructSurface({ width, height, depth: pick(base, [1]), linearDistance: pick(base, [0]), normal: take("geo_normal", [0, 1, 2]), camera }, { sunDirection: exported.desc.sun.direction });
    const tri = [];
    for (const m of exported.desc.meshes) if (m.castShadow) tri.push(new Float32Array(exported.geom.buffer, exported.geom.byteOffset + m.positionOffset, m.triangles * 9));
    const all = new Float32Array(tri.reduce((s, a) => s + a.length, 0));
    let o = 0;
    for (const a of tri) { all.set(a, o); o += a.length; }
    t0Truth = analyticSunVisibility(sunSurface, all, caseDef.oracle?.options ?? {}).truth;
    t0Dist = t0EdgeDistance(t0Truth, width, height);
  }
  const rt = roundTrip({ width, height, surface, t1, sunIrradiance: exported.desc.sun.irradiance, sunDirection: surface.sunDirection, t0Truth, t0Dist, options: cfg.options ?? {} });
  const t1Summary = {
    status: rt.pass ? "VALID" : "INVALID",
    cached: t1Run.cached,
    sceneHash: t1Run.sceneHash,
    cameraHash: t1Run.cameraHash,
    renderSeconds: t1.meta.renderSeconds,
    device: t1.meta.device,
    decompositionSource: hasTerms ? "lighting_terms" : "legacy_aov",
    roundTrip: { geometryMatch: rt.geometryMatch, meanPosErrM: rt.meanPosErrM, sunAgreement: rt.sunAgreement, sunPx: rt.sunPx, failures: rt.failures },
    cacheDir: t1Run.dir
  };
  writeRoundTripMap(join(outDir, `${result.id}-t1-roundtrip.png`), width, height, surface, rt);
  t1Summary.roundTripMap = `${result.id}-t1-roundtrip.png`;

  const hdr = take("linear_hdr", [0, 1, 2]);
  const sunDirect = hasTerms ? take("term_sun", [0, 1, 2]) : null;
  const localDirect = hasTerms ? take("term_local", [0, 1, 2]) : take("local_direct", [0, 1, 2]);
  const localDiffuse = hasTerms ? take("term_local_diff", [0, 1, 2]) : null;
  const indirectDiffuse = hasTerms ? take("term_diff_ind", [0, 1, 2]) : take("indirect_diffuse", [0, 1, 2]);
  const indirectSpecular = hasTerms ? take("term_spec_ind", [0, 1, 2]) : take("indirect_specular", [0, 1, 2]);
  const emissive = (hasTerms ? take("term_emit", [0, 1, 2]) : null) ?? take("emissive", [0, 1, 2]);
  const rm = take("roughness_metallic", [0, 1]);
  const albedo = take("albedo", [0, 1, 2]);

  t1Summary.radiometry = sunRadiometry({
    n: width * height,
    surface,
    t0Truth,
    rt,
    albedo,
    rm,
    hdr,
    comps: t1Components(t1),
    engineParts: { sun: sunDirect, ind: indirectDiffuse, spec: indirectSpecular, em: emissive, loc: localDirect },
    sun: exported.desc.sun
  });

  if (!rt.pass) {
    fail(`round trip failed (geometry ${rt.geometryMatch}, sun ${rt.sunAgreement})`);
    result.t1 = { ...t1Summary, status: "INVALID", reason: result.t1.reason };
    return;
  }

  const comps = t1Components(t1);
  const n = width * height;
  const mask = new Uint8Array(n), glossy = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!rt.match[i]) continue;
    const em = emissive ? luminance(emissive[i * 3], emissive[i * 3 + 1], emissive[i * 3 + 2]) : 0;
    const te = luminance(comps.emit[i * 3], comps.emit[i * 3 + 1], comps.emit[i * 3 + 2]);
    if (em > 1e-3 || te > 1e-3) continue;
    mask[i] = 1;
    if (rm && (rm[i * 2] < (cfg.glossyMaxRoughness ?? 0.55) || rm[i * 2 + 1] > 0.5)) glossy[i] = 1;
  }
  const det = caseDef.detectors ?? {};
  const input = { width, height, engine: hdr, truth: comps.combined, mask, rois: pose.rois ?? [] };
  const dark = detectDarkHoles(input, det["dark-hole"] ?? {});
  const energy = detectEnergyRoi(input, det["energy-roi"] ?? {});
  const block = detectBlockiness({ ...input, glossy }, det.blockiness ?? {});
  result.metrics = { ...(result.metrics ?? {}), blockiness: block.metrics, "dark-hole": dark.metrics, "energy-roi": energy.metrics };

  const findings = [...block.findings.slice(0, 4), ...dark.findings.slice(0, 6), ...energy.findings.slice(0, 6)];
  const engineParts = {
    total: hasTerms ? (take("term_total", [0, 1, 2]) ?? hdr) : hdr,
    sunDirect,
    localDirect,
    localDiffuse,
    indirectDiffuse,
    indirectSpecular,
    emissive
  };
  const zero = new Float32Array(n * 3);
  for (const k of ["indirectDiffuse", "indirectSpecular", "emissive"]) engineParts[k] ??= zero;
  const blockMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) blockMask[i] = mask[i] && glossy[i] ? 1 : 0;
  const attr = attributePhysical({
    width,
    height,
    engine: engineParts,
    truth: comps,
    findings,
    masks: { blockiness: blockMask, "dark-hole": dark.maps.hole, "bright-leak": energy.maps.over },
    extras: { sssr: take("sssr_raw", [0, 1, 2]), ao: take("ao", [0]), contactAo: comps.contactAo }
  });
  const ownersBySeed = {};
  const seedOf = { blockiness: "S2", "dark-hole": "S4", "bright-leak": "S3" };
  for (const f of findings) {
    const s = seedOf[f.kind];
    ownersBySeed[s] ??= {};
    ownersBySeed[s][f.attribution?.owner ?? "unattributed"] = (ownersBySeed[s][f.attribution?.owner ?? "unattributed"] ?? 0) + (f.attribution?.px ?? f.score);
  }
  result.t1 = { ...t1Summary, owners: attr.owners, mainOwner: attr.mainOwner, ownersBySeed, rois: energy.rois, glossyPx: glossy.reduce((s, v) => s + v, 0), evalPx: mask.reduce((s, v) => s + v, 0), stageMs: Date.now() - t0 };

  const exposure = exposureOf(comps.combined, mask);
  const ov = `${result.id}-physical-overview.png`;
  writePhysicalOverview(join(outDir, ov), { width, height, engine: hdr, truth: comps.combined, mask, dark, energy, block, exposure });
  result.t1.overview = ov;
  result.physicalFindings = findings.map((f, k) => {
    const crop = `${result.id}-p${String(k).padStart(2, "0")}-${f.kind}.png`;
    writePhysicalCrop(join(outDir, crop), { width, height, engine: hdr, truth: comps.combined, mask, dark, energy, block, exposure }, f.bbox);
    return { ...f, seed: seedOf[f.kind], crop };
  });
}

/** Median sun-direct radiance / analytic Lambert (engine decomposed, Cycles sun-only) and engine / Cycles total. */
function sunRadiometry({ n, surface, t0Truth, rt, albedo, rm, hdr, comps, engineParts, sun }) {
  if (!t0Truth || !albedo || !sun.enabled) return null;
  const E = sun.irradiance, [lx, ly, lz] = surface.sunDirection;
  const eng = [], cyc = [], tot = [];
  const L = (a, i) => (a ? luminance(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]) : 0);
  for (let i = 0; i < n; i += 3) {
    if (!rt.match[i] || t0Truth[i] < 0.99) continue;
    if (rm && (rm[i * 2] < 0.7 || rm[i * 2 + 1] > 0.1)) continue;
    const nd = surface.faceNormal[i * 3] * lx + surface.faceNormal[i * 3 + 1] * ly + surface.faceNormal[i * 3 + 2] * lz;
    if (nd < 0.3) continue;
    const analytic = luminance(albedo[i * 3] * E[0], albedo[i * 3 + 1] * E[1], albedo[i * 3 + 2] * E[2]) * nd / Math.PI;
    if (!(analytic > 1e-4)) continue;
    const sd = engineParts.sun
      ? L(engineParts.sun, i)
      : L(hdr, i) - L(engineParts.ind, i) - L(engineParts.spec, i) - L(engineParts.em, i) - L(engineParts.loc, i);
    eng.push(sd / analytic);
    cyc.push(L(comps.sunOnly, i) / analytic);
    tot.push(L(hdr, i) / Math.max(L(comps.combined, i), 1e-6));
  }
  const med = (a) => { if (!a.length) return null; a.sort((p, q) => p - q); return Math.round(a[a.length >> 1] * 1000) / 1000; };
  return { samples: eng.length, engineSunOverAnalytic: med(eng), cyclesSunOverAnalytic: med(cyc), engineTotalOverCycles: med(tot) };
}

/** Round-trip evidence: green = match, red = position, blue = normal, magenta = both, yellow = no Cycles hit. */
function writeRoundTripMap(path, width, height, surface, rt) {
  const hw = Math.floor(width / 2), hh = Math.floor(height / 2);
  const out = new Uint8Array(hw * hh * 4);
  const col = { 0: [20, 20, 24], 1: [255, 50, 50], 2: [50, 120, 255], 3: [230, 0, 230], 4: [255, 220, 0] };
  for (let y = 0; y < hh; y++) for (let x = 0; x < hw; x++) {
    const i = (y * 2) * width + x * 2;
    const c = rt.sunBad[i] === 1 ? [255, 140, 0] : rt.sunBad[i] === 2 ? [0, 230, 230] : rt.match[i] ? [40, 170, 60] : surface.evalMask[i] ? col[rt.reason[i]] ?? [255, 255, 255] : [20, 20, 24];
    out.set([...c, 255], (y * hw + x) * 4);
  }
  writeFileSync(path, encodePng(hw, hh, out));
}

function exposureOf(hdr, mask) {
  const v = [];
  for (let i = 0; i < mask.length; i += 5) if (mask[i]) v.push(luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]));
  v.sort((a, b) => a - b);
  return 0.18 / Math.max(v.length ? v[v.length >> 1] : 1, 1e-6);
}

const tm = (v, e) => { const x = Math.max(0, v * e); return Math.round(255 * Math.pow(x / (1 + x), 1 / 2.2)); };

function errorColor(i, { width, mask, dark, energy, block }, base) {
  const g = Math.round(base * 0.35);
  if (!mask[i]) return [20, 14, 26];
  const tile = block.maps.tile, tw = block.maps.tw;
  const tx = Math.floor((i % width) / tile), ty = Math.floor(Math.floor(i / width) / tile);
  if (energy.maps.over[i]) return [255, 40, 40];
  if (dark.maps.black[i]) return [0, 0, 0];
  if (dark.maps.hole[i]) return [40, 110, 255];
  if (tx < tw && block.maps.tileMask[ty * tw + tx]) return [255, 160, 0];
  return [g, g, g];
}

/** engine HDR | T1 truth | error (red = over-energy leak, blue = dark hole, black = black hole, orange = block tiles). */
export function writePhysicalOverview(path, ctx) {
  const { width, height, engine, truth, exposure } = ctx;
  const hw = Math.floor(width / 2), hh = Math.floor(height / 2), outW = hw * 3 + 8;
  const out = new Uint8Array(outW * hh * 4).fill(255);
  for (let y = 0; y < hh; y++) for (let x = 0; x < hw; x++) {
    const i = (y * 2) * width + x * 2;
    const put = (k, c) => out.set([...c, 255], (y * outW + k * (hw + 4) + x) * 4);
    put(0, [0, 1, 2].map((c) => tm(engine[i * 3 + c], exposure)));
    const t = [0, 1, 2].map((c) => tm(truth[i * 3 + c], exposure));
    put(1, t);
    put(2, errorColor(i, ctx, (t[0] + t[1] + t[2]) / 3));
  }
  writeFileSync(path, encodePng(outW, hh, out));
}

export function writePhysicalCrop(path, ctx, bbox, { size = 96, scale = 3 } = {}) {
  const { width, height, engine, truth, exposure } = ctx;
  const cx = Math.round((bbox[0] + bbox[2]) / 2), cy = Math.round((bbox[1] + bbox[3]) / 2);
  const sx = cx - (size >> 1), sy = cy - (size >> 1);
  const pw = size * scale, gap = 4, outW = pw * 3 + gap * 2;
  const out = new Uint8Array(outW * pw * 4).fill(255);
  for (let y = 0; y < pw; y++) for (let x = 0; x < pw; x++) {
    const px = sx + Math.floor(x / scale), py = sy + Math.floor(y / scale);
    const inside = px >= 0 && py >= 0 && px < width && py < height;
    const i = py * width + px;
    const t = inside ? [0, 1, 2].map((c) => tm(truth[i * 3 + c], exposure)) : [0, 0, 0];
    const cols = inside ? [[0, 1, 2].map((c) => tm(engine[i * 3 + c], exposure)), t, errorColor(i, ctx, (t[0] + t[1] + t[2]) / 3)] : [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    cols.forEach((c, k) => out.set([...c, 255], (y * outW + k * (pw + gap) + x) * 4));
  }
  writeFileSync(path, encodePng(outW, pw, out));
}
