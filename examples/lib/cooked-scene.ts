import { loadAssetRelease } from "../../engine/src/loaders/loadAssetRelease.ts";
import type { Renderer, Scene } from "../../engine/src/index.ts";
import type { StandardMaterial } from "../../engine/src/material/StandardMaterial.ts";

/** Examples consume the same production release loader as applications. */
export async function loadCookedScene(
  renderer: Renderer,
  scene: Scene,
  base: string,
  signal: AbortSignal,
  phase: (value: string) => void,
  _geometryCapacityBytes = 1024 ** 3,
  configureMaterials?: (materials: readonly StandardMaterial[]) => void,
  onFraming?: (framing: { center: [number, number, number]; radius: number }) => void
) {
  const started = performance.now();
  phase("Reading immutable asset release");
  const source = await loadAssetRelease(new URL("release.json", base).href, signal);
  const attached: string[] = [];
  const catalogReady = performance.now();
  const manifest = source.product as typeof source.product & {
    framing?: { center: [number, number, number]; radius: number };
    playground?: unknown;
  };
  const bounds = source.product.bounds;
  const center = [0, 1, 2].map((axis) => (bounds[axis]! + bounds[axis + 3]!) / 2) as [number, number, number];
  const framing = manifest.framing ?? {
    center,
    radius: Math.hypot(...[0, 1, 2].map((axis) => (bounds[axis + 3]! - bounds[axis]!) / 2))
  };
  try {
    onFraming?.(framing);
    for await (const cell of source.cells(signal)) {
      await source.activateCell(cell, scene, signal);
      attached.push(cell.key);
    }
    configureMaterials?.(source.materials);
    const activationReady = performance.now();
    phase("Preparing shared models, materials and resident textures");
    await renderer.prepare(scene);
    const ready = performance.now();
    return {
      manifest,
      releaseId: source.release.root.releaseId,
      materials: source.materials,
      framing,
      dispose: async () => {
        for (const key of attached) source.deactivateCell(key);
        await renderer.releaseScene(scene);
        await source.close();
      },
      settled: () => renderer.whenSceneSettled(scene, signal),
      initialization: Object.freeze({
        catalogStartedAtMs: started,
        catalogReadyAtMs: catalogReady,
        navigationTimeOriginMs: performance.timeOrigin,
        cellActivationReadyAtMs: activationReady,
        scenePreparationStartedAtMs: activationReady,
        scenePublicationReadyAtMs: ready,
        bootstrapReadyAtMs: ready,
        textureAliases: source.product.images.length,
        uniqueTextureProducts: source.product.images.length
      })
    };
  } catch (error) {
    for (const key of attached) source.deactivateCell(key);
    await renderer.releaseScene(scene);
    await source.close();
    throw error;
  }
}
