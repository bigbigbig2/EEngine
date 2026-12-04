import {
  loadAssetRelease,
  type AssetReleaseScene,
  type AssetReleaseSceneOptions,
  type CookedModelImpostorBinding
} from "../../engine/src/loaders/loadAssetRelease.ts";
import type { PerspectiveCamera, Renderer, Scene } from "../../engine/src/index.ts";
import type { StandardMaterial } from "../../engine/src/material/StandardMaterial.ts";
import { loadingFor } from "../shared/loading-screen.ts";

export async function loadCookedScene(
  renderer: Renderer,
  scene: Scene,
  base: string,
  signal: AbortSignal,
  phase: (value: string) => void,
  _geometryCapacityBytes = 1024 ** 3,
  configureMaterials?: (materials: readonly StandardMaterial[], materialIndex?: number) => void,
  onFraming?: (framing: { center: [number, number, number]; radius: number }) => void,
  camera?: PerspectiveCamera,
  impostorByModel?: ReadonlyMap<number, CookedModelImpostorBinding>,
  releaseOptions?: AssetReleaseSceneOptions,
  preloadedRelease?: Promise<AssetReleaseScene>
) {
  const started = performance.now();
  phase("Reading immutable asset release");
  const loader = loadingFor(renderer);
  const read = () =>
    preloadedRelease ??
    loadAssetRelease(new URL("release.json", base).href, signal, undefined, {
      rangeConcurrency: 8,
      ...releaseOptions
    });
  const source = await (loader ? loader.task("assets", "读取并核验离线场景目录", read) : read());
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
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      await renderer.releaseScene(scene);
    } finally {
      await source.close();
    }
  };
  try {
    onFraming?.(framing);
    const attach = () =>
      renderer.attachAssetRelease(scene, source, {
        signal,
        camera,
        onMaterial: configureMaterials && ((material, index) => configureMaterials([material], index)),
        ...(impostorByModel ? { impostorByModel } : {})
      });
    await (loader ? loader.task("geometry", "挂接初始场景成员与几何目录", attach) : attach());
    phase("Preparing view geometry and materials");
    return {
      manifest,
      releaseId: source.release.root.releaseId,
      get materials() {
        return source.materials;
      },
      startupEvidence: () => source.startupEvidence(),
      framing,
      dispose,
      settled: () => renderer.whenSceneSettled(scene, signal),
      initialization: Object.freeze({
        catalogStartedAtMs: started,
        catalogReadyAtMs: catalogReady,
        navigationTimeOriginMs: performance.timeOrigin,
        cellActivationReadyAtMs: performance.now(),
        textureAliases: source.product.images.length,
        uniqueTextureProducts: source.product.images.length
      })
    };
  } catch (error) {
    try {
      await dispose();
    } catch (retirementError) {
      throw new AggregateError([error, retirementError], "Cooked scene loading and cleanup failed");
    }
    throw error;
  }
}
