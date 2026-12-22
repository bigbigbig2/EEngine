import { isDeepStrictEqual } from "node:util";
import { canonicalJson, contentHash } from "../../../engine/tools/asset-compiler-store.mjs";

export function scaleRequest(value) {
  const scale = Number(value);
  if (!Number.isFinite(scale) || scale <= 0 || scale > 1) throw new RangeError("invalid render scale");
  const tag = scale === 1 ? "scale_100" : scale === 0.67 ? "scale_067" : "scale_" + String(scale).replace(".", "_");
  return { scale, tag, query: "&renderScale=" + scale };
}

export function rendererInput(renderer = globalThis.__EENGINE_ECP__?.renderer) {
  const grid = renderer.resolutionEvidence();
  const products = renderer.inspectAuditProducts();
  if (!products) throw new Error("no committed view products");
  return {
    ...grid,
    viewFrame: products.frameIndex,
    internalProduct: [products.internalWidth, products.internalHeight],
    outputProduct: [products.outputWidth, products.outputHeight],
    sse: [renderer.packed_visibility_sse_threshold, renderer.packed_visibility_motion_sse_scale, renderer.packed_visibility_periphery_sse_boost],
    effects: { gi: renderer.globalIlluminationSettings.enabled, ao: renderer.ambientOcclusionSettings.enabled,
      ssr: renderer.screenSpaceReflectionsSettings.enabled, shadow: renderer.shadowVisibilityEnabled, jitter: renderer.temporal_jitter_enabled },
    photography: { auto: renderer.autoExposureEnabled, fixed: renderer.fixedExposure, display: renderer.displayExposure, toneMapping: renderer.displayToneMapping }
  };
}

export function verifyInput(input, requested, previous = null) {
  const { scale } = scaleRequest(requested);
  if (input.renderScale !== scale || !Array.isArray(input.output) || input.output.length !== 2 ||
      !input.output.every((dim) => Number.isSafeInteger(dim) && dim > 0)) throw new Error("invalid scale or output grid");
  const expected = input.output.map((dim) => scale === 1 ? dim : dim < 16 ? Math.max(1, Math.floor(dim * scale)) :
    Math.min(dim, Math.max(16, 16 * Math.round(dim * scale / 16))));
  if (!isDeepStrictEqual(input.internal, expected) || !isDeepStrictEqual(input.internalProduct, expected) ||
      !isDeepStrictEqual(input.outputProduct, input.output)) throw new Error("wrong committed grid");
  if (!Number.isSafeInteger(input.viewFrame) || input.viewFrame <= (previous?.viewFrame ?? 0)) throw new Error("stale view sample");
  const { output, sse, effects, photography } = input;
  if (!sse.every(Number.isFinite) || Object.values(effects).some((value) => typeof value !== "boolean") ||
      typeof photography.auto !== "boolean" || !Number.isFinite(photography.fixed) || !Number.isFinite(photography.display) ||
      typeof photography.toneMapping !== "string") throw new Error("incomplete renderer input");
  const configHash = contentHash(canonicalJson({ output, sse, effects, photography }));
  if (previous?.configHash && previous.configHash !== configHash) throw new Error("non-scale configuration changed");
  return { ...input, configHash };
}

export function frameIdentity(camera, exposure, input, event, sample, recipe = null) {
  if (!Number.isFinite(exposure?.exposure) || exposure.exposure <= 0 || !Number.isSafeInteger(sample) || sample < 0 ||
      !camera?.position?.every(Number.isFinite) || camera.position.length !== 3 ||
      ![camera.viewMatrix, camera.projectionMatrix].every((matrix) => matrix?.length === 16 && matrix.every(Number.isFinite))) {
    throw new Error("invalid camera, event or exposure");
  }
  const { position, viewMatrix, projectionMatrix, near, far, fovDegrees } = camera;
  return { event, sample, viewFrame: input.viewFrame, configHash: input.configHash,
    cameraHash: contentHash(canonicalJson({ position, viewMatrix, projectionMatrix, near, far, fovDegrees })),
    worldHash: recipe ? contentHash(canonicalJson({ id: recipe.id, lighting: recipe.lighting })) : null,
    exposureHash: contentHash(canonicalJson(exposure)) };
}

export function compareScaleInputs(primary, other) {
  const frames = (manifest) => [...manifest.s0, ...manifest.trajectories.flatMap((trajectory) => trajectory.entries)];
  const original = frames(primary);
  const candidate = frames(other);
  if (!original.length || primary.scene !== other.scene || original.length !== candidate.length) throw new Error("mismatched frame set");
  for (const [index, row] of original.entries()) {
    const left = row.identity;
    const right = candidate[index].identity;
    if (!left || !right || left.worldHash !== right.worldHash || ["event", "sample", "configHash", "cameraHash"].some((key) => left[key] == null || left[key] !== right[key])) {
      throw new Error("camera or event mismatch at sample " + index);
    }
  }
}

export function referenceIdentity(metadata, options, width, height) {
  const lobes = options.directIbl ? { diffuse: 1, glossy: 1, transmission: 1 } :
    Object.fromEntries(Object.entries(options.lobeBounces ?? {}).filter(([, value]) => value != null));
  const tier = options.judge ? "judge" : "iterate";
  if (metadata?.tier !== tier || metadata.width !== width || metadata.height !== height || metadata.seed !== options.seed ||
      metadata.samples !== options.samples || metadata.sunSamples !== options.sunSamples ||
      metadata.maxBounces !== (options.directIbl ? 1 : options.maxBounces) ||
      metadata.denoise !== (options.denoise !== false) || metadata.caustics !== Boolean(options.caustics) ||
      metadata.filterGlossy !== options.filterGlossy || metadata.settings?.use_adaptive_sampling !== !options.judge ||
      !isDeepStrictEqual(metadata.lobeBounces ?? {}, lobes)) throw new Error("Cycles reference identity mismatch");
  return { tier, seed: metadata.seed, maxBounces: metadata.maxBounces, settingsHash: contentHash(canonicalJson(metadata.settings)) };
}
