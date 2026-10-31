import { loadCookedScene } from "../../examples/integrated/dungeon-warkarma-texture-compression/cooked-scene.ts";
import type { Renderer, Scene } from "../../engine/src/index.ts";

export const AUTHORED_SOURCE = Object.freeze({
  url: "/assets/web-authored-large/large.glb",
  bytes: 477591060,
  triangles: 4871612,
  primitives: 1920,
  sha256: "54b608872aec11ce07b26fad6c0ad14a662314e6480bf8d833e5088b59c9851f"
});

/** Reads the complete native offline package. Browser startup never cooks GLB
 * geometry or imports encoded source images through the bounded Web route. */
export async function loadAuthoredOfflineScene(
  renderer: Renderer,
  scene: Scene,
  phase: (value: string) => void,
  geometryCapacityBytes: number
) {
  const base = new URL("/assets/web-authored-large/cooked/", location.href).href;
  const response = await fetch(new URL("scene.materials.json", base));
  if (!response.ok)
    throw new Error("Complete authored offline package is not mounted; run its native cook first");
  const manifest = await response.json();
  if (
    manifest.source.sha256 !== AUTHORED_SOURCE.sha256 ||
    manifest.source.bytes !== AUTHORED_SOURCE.bytes ||
    manifest.source.triangles !== AUTHORED_SOURCE.triangles ||
    manifest.source.primitives !== AUTHORED_SOURCE.primitives
  ) {
    throw new Error("Authored offline package does not contain the complete frozen source");
  }
  const loaded = await loadCookedScene(
    renderer,
    scene,
    base,
    new AbortController().signal,
    phase,
    geometryCapacityBytes,
    10
  );
  if (
    loaded.geometry.sourceTriangles !== AUTHORED_SOURCE.triangles ||
    loaded.geometry.instances !== AUTHORED_SOURCE.primitives ||
    renderer.sourcePublicationEvidence()?.products?.active !== loaded.geometry.packs
  ) {
    await renderer.releaseScene(scene);
    loaded.dispose();
    throw new Error("Authored offline geometry publication is incomplete");
  }
  return loaded;
}

export type AuthoredOfflineScene = Awaited<ReturnType<typeof loadAuthoredOfflineScene>>;
