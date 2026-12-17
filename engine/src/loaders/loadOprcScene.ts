/**
 * Public end-to-end loader for OEG-PROC (`.oprc.pak` / `OEG10MPK`) procedural 3D scenes.
 *
 * Connects:
 *   1. `OprcDirectVgProducer`: Direct-VG `GeometryProductProviderV1` (`eengine-vg-v5-soa4-query5`),
 *      bypassing `web-cook` QEM mesh simplification (`551` meshes -> `SoA4` `256 KiB` pages directly).
 *   2. `OprcMaterialCodec`: 3-plane `oprc-procedural-bc` Virtual Texture triples synthesized
 *      in-register on WebGPU via `FusedOprcProceduralBc7Bc5CS` (`0 B` intermediate RGBA8).
 *   3. `loadProductModel`: unified `ModelAsset` / `ModelInstance` scene publication + deterministic
 *      zero-leak `release()` / `dispose()` lifecycle.
 */

import type { ModelAsset } from "../assets/ModelAsset.js";
import { buildVirtualGeometrySceneSourceV1 } from "../assets/geometry-product/VirtualGeometrySceneSourceV1.js";
import type { WebGeometryPageSpillStoreV1 } from "../assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { parseOprcContainer } from "../assets/oprc/OprcContainer.js";
import {
  buildOprcDirectVgProduct,
  type OprcCameraPlacement,
  type OprcLightPlacement
} from "../assets/oprc/OprcDirectVgProducer.js";
import { buildOprcSceneMaterials } from "../assets/oprc/OprcMaterialCodec.js";
import type { VirtualGeometryGeometryProfile } from "../gpu/GpuRenderWorld.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { ModelInstance } from "../scene/ModelInstance.js";
import type { Scene } from "../scene/Scene.js";
import { loadProductModel } from "./loadProductModel.js";

export interface LoadOprcSceneOptions {
  readonly signal?: AbortSignal;
  readonly store?: WebGeometryPageSpillStoreV1;
  readonly maxStorageBytes?: number;
  /** Max logical VT resolution for smooth non-vector materials (`512` default; vector decal props stay `1024`). */
  readonly maxNonVectorDimension?: 512 | 1024;
  readonly scale?: number;
  readonly offset?: readonly [number, number, number];
  readonly onPhase?: (phase: string) => void;
}

export interface OprcSceneFraming {
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface OprcLoadedScene {
  readonly pakBytes: number;
  readonly asset: ModelAsset;
  readonly materials: readonly StandardMaterial[];
  readonly framing: OprcSceneFraming;
  readonly lights: readonly OprcLightPlacement[];
  readonly cameras: readonly OprcCameraPlacement[];
  readonly stats: {
    readonly meshCount: number;
    readonly submeshCount: number;
    readonly instanceCount: number;
    readonly sourceTriangleCount: number;
    readonly meshletCount: number;
    readonly groupCount: number;
    readonly pageCount: number;
    readonly totalGeometryPageBytes: number;
    readonly containerMaterialPackets: number;
    readonly matchedTexturedSlots: number;
    readonly uniqueMaterialSets: number;
    readonly totalOprtTiles: number;
    readonly totalOprtBytes: number;
    readonly geometryUnpackMs: number;
    readonly materialBuildMs: number;
    readonly totalCpuPrepareMs: number;
  };
  /** Instantiates and optionally attaches the `ModelInstance` to `scene`. */
  instantiate(scene?: Scene): ModelInstance;
  /** Releases `ModelAsset` geometry pages and closes all `ImageTextureSource` virtual planes + backing slab. */
  dispose(): void;
}

const DEFAULT_OPRC_GEOMETRY_PROFILE: VirtualGeometryGeometryProfile = Object.freeze({
  hasAuthoredVertexColor: false,
  hasUv0: true,
  hasUv1: false,
  hasUv2: false,
  hasNormal: true,
  hasTangent: false
});

async function fetchOprcBytes(
  source: string | URL | Uint8Array | ArrayBuffer,
  signal?: AbortSignal
): Promise<Uint8Array> {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  const response = await fetch(source, signal ? { signal } : undefined);
  if (!response.ok) {
    throw new Error(`Failed to fetch OPRC package (${response.status} ${response.statusText}): ${String(source)}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadOprcScene(
  source: string | URL | Uint8Array | ArrayBuffer,
  options: LoadOprcSceneOptions = {}
): Promise<OprcLoadedScene> {
  const tStart = performance.now();
  options.signal?.throwIfAborted();
  options.onPhase?.("Fetching / parsing OEG10MPK (.oprc.pak) container");

  const pakBytes = await fetchOprcBytes(source, options.signal);
  options.signal?.throwIfAborted();
  const container = parseOprcContainer(pakBytes);

  options.onPhase?.("Unpacking Direct-VG SoA4 meshlets & scene graph");
  const vg = await buildOprcDirectVgProduct(container, pakBytes);
  options.signal?.throwIfAborted();

  options.onPhase?.("Building OPRC procedural Virtual Texture triples");
  const matBatch = buildOprcSceneMaterials(
    container,
    vg.materialsMeta,
    vg.meshes,
    {
      maxNonVectorDimension: options.maxNonVectorDimension ?? 512,
      ...(options.signal ? { signal: options.signal } : {})
    }
  );

  let asset: ModelAsset;
  try {
    options.signal?.throwIfAborted();
    const profiles = Array.from(
      { length: vg.stats.meshCount },
      () => DEFAULT_OPRC_GEOMETRY_PROFILE
    );
    const sceneSourceResult = buildVirtualGeometrySceneSourceV1(
      vg.descriptor,
      profiles,
      vg.instances,
      matBatch.materials,
      {
        ...(options.scale !== undefined ? { scale: options.scale } : {}),
        ...(options.offset !== undefined ? { offset: options.offset } : {})
      }
    );

    const instMin = sceneSourceResult.source.boundsMin;
    const instMax = sceneSourceResult.source.boundsMax;
    const instMats = sceneSourceResult.source.currentTransforms;
    const instCount = sceneSourceResult.source.count;
    const bMin: [number, number, number] = [Infinity, Infinity, Infinity];
    const bMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    if (instMin && instMax && instMats && instCount > 0) {
      for (let i = 0; i < instCount; i++) {
        const b3 = i * 3;
        const mOff = i * 16;
        const mn0 = instMin[b3]!, mn1 = instMin[b3 + 1]!, mn2 = instMin[b3 + 2]!;
        const mx0 = instMax[b3]!, mx1 = instMax[b3 + 1]!, mx2 = instMax[b3 + 2]!;
        for (let corner = 0; corner < 8; corner++) {
          const lx = (corner & 1) !== 0 ? mx0 : mn0;
          const ly = (corner & 2) !== 0 ? mx1 : mn1;
          const lz = (corner & 4) !== 0 ? mx2 : mn2;
          const wx = instMats[mOff]! * lx + instMats[mOff + 4]! * ly + instMats[mOff + 8]! * lz + instMats[mOff + 12]!;
          const wy = instMats[mOff + 1]! * lx + instMats[mOff + 5]! * ly + instMats[mOff + 9]! * lz + instMats[mOff + 13]!;
          const wz = instMats[mOff + 2]! * lx + instMats[mOff + 6]! * ly + instMats[mOff + 10]! * lz + instMats[mOff + 14]!;
          if (wx < bMin[0]) bMin[0] = wx;
          if (wy < bMin[1]) bMin[1] = wy;
          if (wz < bMin[2]) bMin[2] = wz;
          if (wx > bMax[0]) bMax[0] = wx;
          if (wy > bMax[1]) bMax[1] = wy;
          if (wz > bMax[2]) bMax[2] = wz;
        }
      }
    } else {
      bMin[0] = bMin[1] = bMin[2] = -10;
      bMax[0] = bMax[1] = bMax[2] = 10;
    }
    const cx = 0.5 * (bMin[0] + bMax[0]);
    const cy = 0.5 * (bMin[1] + bMax[1]);
    const cz = 0.5 * (bMin[2] + bMax[2]);
    const radius = Math.max(
      0.5,
      0.5 * Math.hypot(bMax[0] - bMin[0], bMax[1] - bMin[1], bMax[2] - bMin[2])
    );
    const framing: OprcSceneFraming = Object.freeze({
      center: Object.freeze([cx, cy, cz]) as readonly [number, number, number],
      radius,
      min: Object.freeze([bMin[0], bMin[1], bMin[2]]) as readonly [number, number, number],
      max: Object.freeze([bMax[0], bMax[1], bMax[2]]) as readonly [number, number, number]
    });

    options.onPhase?.("Publishing Direct-VG Geometry Product model");
    asset = await loadProductModel(
      vg.provider,
      () => sceneSourceResult,
      {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.store ? { store: options.store } : {}),
        maxStorageBytes: options.maxStorageBytes ?? 256 * 1024 * 1024
      }
    );

    const totalCpuPrepareMs = performance.now() - tStart;
    const activeInstances = new Set<ModelInstance>();
    let disposed = false;

    return {
      pakBytes: pakBytes.byteLength,
      asset,
      materials: matBatch.materials,
      framing,
      lights: vg.lights,
      cameras: vg.cameras,
      stats: {
        meshCount: vg.stats.meshCount,
        submeshCount: vg.stats.submeshCount,
        instanceCount: vg.instances.length,
        sourceTriangleCount: vg.stats.sourceTriangleCount,
        meshletCount: vg.stats.meshletCount,
        groupCount: vg.stats.groupCount,
        pageCount: vg.stats.pageCount,
        totalGeometryPageBytes: vg.stats.totalPageBytes,
        containerMaterialPackets: matBatch.stats.containerMaterialPackets,
        matchedTexturedSlots: matBatch.stats.matchedTexturedSlots,
        uniqueMaterialSets: matBatch.stats.uniqueMaterialSets,
        totalOprtTiles: matBatch.stats.totalOprtTiles,
        totalOprtBytes: matBatch.stats.totalOprtBytes,
        geometryUnpackMs: vg.stats.unpackMs,
        materialBuildMs: matBatch.stats.buildMs,
        totalCpuPrepareMs
      },
      instantiate(scene?: Scene): ModelInstance {
        if (disposed) {
          throw new Error("OprcLoadedScene was already disposed");
        }
        const inst = asset.instantiate();
        activeInstances.add(inst);
        if (scene) {
          scene.add(inst);
        }
        return inst;
      },
      dispose(): void {
        if (disposed) return;
        disposed = true;
        for (const inst of activeInstances) {
          inst.parent?.remove(inst);
          inst.dispose();
        }
        activeInstances.clear();
        asset.release();
        matBatch.dispose();
      }
    };
  } catch (error) {
    matBatch.dispose();
    throw error;
  }
}
