import { isDeepStrictEqual } from "node:util";
import { canonicalJson, contentHash } from "../../../engine/tools/asset-compiler-store.mjs";

const hash = (value) => contentHash(canonicalJson(value));
const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const vector = (value) => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);

export function auditSceneIdentity(metadata, release, baseline = null) {
  const issues = [];
  const flag = (field, reason, status = "INVALID") => issues.push({ field, reason, status });
  const stats = metadata?.exportStats;
  const cameras = metadata?.cameras;
  const size = metadata?.resolution;
  const source = metadata?.cook?.source;
  if (metadata?.schema !== "eengine-blender-scene-meta-v1" || !stats || !Array.isArray(cameras) ||
      !Array.isArray(size) || size.length !== 2 || !size.every(positive)) {
    return { status: "INVALID", issues: [{ field: "metadata", status: "INVALID", reason: "schema, camera list or resolution" }] };
  }
  const active = cameras.filter((camera) => camera?.active === true);
  const camera = active[0];
  if (active.length !== 1 || !camera?.id || !vector(camera.position) || !vector(camera.target) ||
      isDeepStrictEqual(camera.position, camera.target) || !Number.isFinite(camera.fovDegrees) ||
      camera.fovDegrees <= 0 || camera.fovDegrees >= 180 || !(camera.near > 0 && camera.far > camera.near) ||
      new Set(cameras.map((item) => item?.id)).size !== cameras.length) flag("camera", "ambiguous or invalid active projection");
  if (!metadata.viewSettings?.viewTransform || !Number.isFinite(metadata.viewSettings.exposure) ||
      !metadata.world?.kind || !Array.isArray(metadata.lights)) flag("lighting", "missing scene or photography metadata");
  if (!digest(source?.sha256) || !positive(stats.glbBytes) || source?.bytes !== stats.glbBytes ||
      !positive(release?.blobCount) || metadata.cook?.published?.products !== release?.blobCount || !digest(release?.releaseId)) {
    flag("release", "cook input, byte extent or product count mismatch");
  }
  if (!positive(stats.exportedInstances) || !positive(stats.exportedTriangles) || !positive(stats.uniqueMeshes)) flag("geometry", "invalid geometry counts");
  const table = stats.emitterSampling;
  if (!table || typeof table !== "object" || Array.isArray(table)) flag("emitterSampling", "missing emitter census");
  let omittedInstances = 0;
  for (const [name, counts] of Object.entries(table ?? {})) {
    if (!counts || !positive(counts.total) || !Number.isSafeInteger(counts.kept) || counts.kept < 0 || counts.kept > counts.total) {
      flag("emitter:" + name, "invalid instance counts");
    } else if (counts.total !== counts.kept) {
      omittedInstances += counts.total - counts.kept;
      flag("emitter:" + name, counts.kept + " of " + counts.total + " instances retained", "FAIL");
    }
  }
  const materials = stats.materialsNormalized;
  if (!materials || !Object.keys(materials).length || Object.values(materials).some((count) => !positive(count))) {
    flag("materials", "missing or invalid conversion census");
  }
  for (const [kind, count] of Object.entries(materials ?? {})) {
    if (/fallback|unsupported|face-dependent-emission/i.test(kind) && count > 0) flag("material:" + kind, count + " unproven substitutions", "FAIL");
  }
  if (stats.texturesMissing !== 0) flag("texturesMissing", "missing textures or missing texture audit");
  const identity = {
    sceneId: metadata.sceneId, file: metadata.blendFile, blender: metadata.blenderVersion,
    pixelAspect: metadata.pixelAspect ?? null, unitScale: metadata.unitScale ?? null,
    sourceIssues: metadata.sourceIssues ?? null,
    resolution: size, cameraId: camera?.id ?? null, cameraHash: hash(camera ?? null),
    lightHash: hash([metadata.sun ?? null, metadata.world ?? null, metadata.lights ?? null, ...(metadata.directionalPortalProfiles ? [metadata.directionalPortalProfiles] : [])]),
    viewHash: hash(metadata.viewSettings ?? null), conversionHash: hash(stats),
    glbHash: source?.sha256, releaseId: release?.releaseId
  };
  if (!baseline) flag("source", "independent source snapshot not supplied", "UNVERIFIED");
  else {
    if (baseline.protocol !== "eengine-source-snapshot-v1" || !digest(baseline.sourceHash) || !digest(baseline.exporterHash)) {
      flag("source", "missing source or exporter identity");
    }
    for (const [key, value] of Object.entries(identity)) {
      if (value === undefined || !isDeepStrictEqual(value, baseline.identity?.[key])) flag(key, "differs from frozen source contract", "STALE");
    }
  }
  const status = ["FAIL", "INVALID", "STALE", "UNVERIFIED"].find((state) => issues.some((issue) => issue.status === state)) ?? "MATCH";
  return { status, scope: "export-metadata", identity, omittedInstances, issues };
}
