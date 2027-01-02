/**
 * Single Authoritative GpuWorld Facade (Stage 2 / S1+S2 — World Contract Owner).
 *
 * Unifies the real production `OEGPACK 7` Virtual Geometry residency (`GpuRenderWorld`),
 * compact instance table (`GpuScene`), Core-8 wide `CWBVH-8` (`WorldSceneQuery` / `GiSceneQuery`),
 * serially-reused `SharedTraversalWorkspace`, and GPU dynamic deformation (`DeformationComputePass`)
 * under ONE authoritative Core-8 world contract (<= 8 storage buffers per stage, zero secondary
 * 65 MiB `CoreMeta` mirror copy, zero parallel toy triangle arrays).
 */

import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GpuSceneBindings } from "../gpu/GpuScene.js";
import type { WorldSceneQuerySnapshot } from "../render/WorldSceneQuery.js";
import type { SharedTraversalWorkspaceEvidence } from "./SharedTraversalWorkspace.js";
import type { PackedGltfDeformation } from "../loaders/load_gltf.js";
import {
  CORE8_WORLD_ABI_VERSION,
  WORLD_HEADER_BYTES,
  WORLD_LIGHT_STRIDE_BYTES,
  WORLD_MATERIAL_STRIDE_BYTES,
  assertCore8StorageBudget,
  packWorldLightRecord,
  packWorldMaterialRecord,
  type WorldLightRecordInput,
  type WorldMaterialRecordInput
} from "./Core8WorldAbi.js";
import {
  DEFORM_BASE_VERTEX_STRIDE_BYTES,
  DEFORM_SKIN_STRIDE_BYTES,
  DeformationComputePass,
  type DeformedGeometryProduct
} from "./DeformationComputePass.js";

export interface GpuWorldProductionSnapshot {
  readonly abiVersion: number;
  readonly publicationEpoch: number;
  readonly instanceCount: number;
  readonly materialCount: number;
  readonly lightCount: number;
  readonly deformedInstanceCount: number;
  readonly hasRealVirtualGeometry: boolean;
  readonly hasCore8SpatialQuery: boolean;
  readonly core8StorageBuffersPerStage: number;
  readonly sharedWorkspace: SharedTraversalWorkspaceEvidence | null;
}

interface UploadedDeformationRecord {
  readonly source: PackedGltfDeformation;
  readonly baseVertices: GPUBuffer;
  readonly skinData: GPUBuffer;
  readonly boneMatrices: GPUBuffer;
  readonly morphDeltas: GPUBuffer;
}

/**
 * Authoritative World coordinator for Stage 2's unique production skeleton.
 * Binds live `GpuScene` + `GpuRenderWorldRuntime` + `WorldSceneQuerySnapshot` +
 * on-demand `DeformationComputePass` (0 B / 0 Pass when a scene has 0 deformed instances).
 */
export class GpuWorld {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;

  private publicationEpoch = 0;
  private lastRuntime: GpuRenderWorldRuntime | null = null;
  private lastSceneBindings: GpuSceneBindings | null = null;
  private lastQuerySnapshot: WorldSceneQuerySnapshot | null = null;
  private lastWorkspaceEvidence: SharedTraversalWorkspaceEvidence | null = null;
  private lightCount = 0;

  // On-demand GPU deformation pass & uploaded glTF skin/morph buffers (0 B when unused).
  private deformationPass: DeformationComputePass | null = null;
  private readonly deformations: UploadedDeformationRecord[] = [];
  private readonly deformationProducts: DeformedGeometryProduct[] = [];

  // Optional lightweight Core-8 world light/material uniform/storage tables for Layer-2 kernels.
  private headerBuffer: GPUBuffer | null = null;
  private materialBuffer: GPUBuffer | null = null;
  private lightBuffer: GPUBuffer | null = null;
  private destroyed = false;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;
    assertCore8StorageBudget("GpuWorld", 4);
  }

  /**
   * Synchronize authoritative live production references from `GpuRenderWorld`, `GpuScene`,
   * `WorldSceneQuery`, and `SharedTraversalWorkspace` (zero redundant GPU scene copies).
   */
  syncProductionWorld(input: {
    readonly runtime: GpuRenderWorldRuntime;
    readonly sceneBindings: GpuSceneBindings;
    readonly querySnapshot: WorldSceneQuerySnapshot | null;
    readonly workspaceEvidence: SharedTraversalWorkspaceEvidence | null;
    readonly lightCount: number;
  }): GpuWorldProductionSnapshot {
    if (this.destroyed) {
      throw new Error("GpuWorld has been destroyed");
    }
    this.lastRuntime = input.runtime;
    this.lastSceneBindings = input.sceneBindings;
    this.lastQuerySnapshot = input.querySnapshot;
    this.lastWorkspaceEvidence = input.workspaceEvidence;
    this.lightCount = input.lightCount;
    this.publicationEpoch++;
    return this.productionSnapshot();
  }

  /** Register real glTF skinning / morph payloads from `buildPackedGltfSource()` for GPU deformation. */
  async admitGltfDeformations(items: readonly PackedGltfDeformation[]): Promise<void> {
    if (this.destroyed) {
      throw new Error("GpuWorld has been destroyed");
    }
    this.clearDeformations();
    if (items.length === 0) {
      return;
    }
    this.deformationPass ??= new DeformationComputePass(this.device, this.accounting);
    await this.deformationPass.prepare();

    for (const item of items) {
      const baseBytes = Math.max(DEFORM_BASE_VERTEX_STRIDE_BYTES, item.baseVertices.byteLength);
      const skinBytes = Math.max(DEFORM_SKIN_STRIDE_BYTES, item.skinData.byteLength);
      const boneBytes = Math.max(64, item.boneMatrices.byteLength);
      const morphBytes = Math.max(16, item.morphDeltas.byteLength);

      const baseVertices = this.device.createBuffer({
        label: `GpuWorld/deform-base-${item.instanceIndex}`,
        size: baseBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const skinData = this.device.createBuffer({
        label: `GpuWorld/deform-skin-${item.instanceIndex}`,
        size: skinBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const boneMatrices = this.device.createBuffer({
        label: `GpuWorld/deform-bones-${item.instanceIndex}`,
        size: boneBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const morphDeltas = this.device.createBuffer({
        label: `GpuWorld/deform-morph-${item.instanceIndex}`,
        size: morphBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.device.queue.writeBuffer(
        baseVertices,
        0,
        item.baseVertices.buffer,
        item.baseVertices.byteOffset,
        item.baseVertices.byteLength
      );
      this.device.queue.writeBuffer(skinData, 0, item.skinData);
      this.device.queue.writeBuffer(
        boneMatrices,
        0,
        item.boneMatrices.buffer,
        item.boneMatrices.byteOffset,
        item.boneMatrices.byteLength
      );
      this.device.queue.writeBuffer(
        morphDeltas,
        0,
        item.morphDeltas.buffer,
        item.morphDeltas.byteOffset,
        item.morphDeltas.byteLength
      );
      this.accounting?.trackBuffer(baseVertices, "GpuWorld/Deformation", "resident");
      this.accounting?.trackBuffer(skinData, "GpuWorld/Deformation", "resident");
      this.accounting?.trackBuffer(boneMatrices, "GpuWorld/Deformation", "resident");
      this.accounting?.trackBuffer(morphDeltas, "GpuWorld/Deformation", "resident");
      this.deformations.push({ source: item, baseVertices, skinData, boneMatrices, morphDeltas });
    }
  }

  /**
   * Encode unified GPU Skinning / Morph / Wind deformation for all admitted deformed instances.
   * Zero-cost early return (0 GPU passes, 0 buffers) when no deformed instances exist.
   */
  encodeDeformations(
    encoder: GPUCommandEncoder,
    timeSeconds: number,
    windDirectionAndStrength: readonly [number, number, number, number] = [0, 0, 0, 0]
  ): readonly DeformedGeometryProduct[] {
    this.deformationProducts.length = 0;
    if (this.deformations.length === 0 || this.deformationPass === null) {
      return this.deformationProducts;
    }
    const windActive = Math.abs(windDirectionAndStrength[3]) > 1e-5;
    for (const rec of this.deformations) {
      const product = this.deformationPass.encode(encoder, {
        vertexCount: rec.source.vertexCount,
        baseVertices: rec.baseVertices,
        skinData: rec.skinData,
        boneMatrices: rec.boneMatrices,
        morphDeltas: rec.morphDeltas,
        morphWeights: rec.source.morphWeights,
        windDirectionAndStrength,
        timeSeconds,
        enableSkinning: rec.source.enableSkinning,
        enableMorph: rec.source.enableMorph,
        enableWind: windActive
      });
      this.deformationProducts.push(product);
    }
    return this.deformationProducts;
  }

  /** Publish compact OpenPBR material + light tables for Layer-2 compute consumers (on demand). */
  publishMaterialAndLightTables(
    materials: readonly WorldMaterialRecordInput[],
    lights: readonly WorldLightRecordInput[]
  ): Readonly<{ headerBuffer: GPUBuffer; materialBuffer: GPUBuffer; lightBuffer: GPUBuffer }> {
    if (this.destroyed) {
      throw new Error("GpuWorld has been destroyed");
    }
    const matBytes = Math.max(WORLD_MATERIAL_STRIDE_BYTES, materials.length * WORLD_MATERIAL_STRIDE_BYTES);
    const lightBytes = Math.max(WORLD_LIGHT_STRIDE_BYTES, lights.length * WORLD_LIGHT_STRIDE_BYTES);
    if (this.headerBuffer === null) {
      this.headerBuffer = this.device.createBuffer({
        label: "GpuWorld/header",
        size: WORLD_HEADER_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(this.headerBuffer, "GpuWorld", "resident");
    }
    if (this.materialBuffer === null || this.materialBuffer.size < matBytes) {
      if (this.materialBuffer !== null) {
        this.accounting?.destroyedPhysical(this.materialBuffer);
        this.materialBuffer.destroy();
      }
      this.materialBuffer = this.device.createBuffer({
        label: "GpuWorld/materials",
        size: matBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(this.materialBuffer, "GpuWorld", "resident");
    }
    if (this.lightBuffer === null || this.lightBuffer.size < lightBytes) {
      if (this.lightBuffer !== null) {
        this.accounting?.destroyedPhysical(this.lightBuffer);
        this.lightBuffer.destroy();
      }
      this.lightBuffer = this.device.createBuffer({
        label: "GpuWorld/lights",
        size: lightBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(this.lightBuffer, "GpuWorld", "resident");
    }
    if (materials.length > 0) {
      const staging = new ArrayBuffer(materials.length * WORLD_MATERIAL_STRIDE_BYTES);
      const dv = new DataView(staging);
      for (let i = 0; i < materials.length; i++) {
        packWorldMaterialRecord(dv, i * WORLD_MATERIAL_STRIDE_BYTES, materials[i]!);
      }
      this.device.queue.writeBuffer(this.materialBuffer, 0, staging);
    }
    if (lights.length > 0) {
      const staging = new ArrayBuffer(lights.length * WORLD_LIGHT_STRIDE_BYTES);
      const dv = new DataView(staging);
      for (let i = 0; i < lights.length; i++) {
        packWorldLightRecord(dv, i * WORLD_LIGHT_STRIDE_BYTES, lights[i]!);
      }
      this.device.queue.writeBuffer(this.lightBuffer, 0, staging);
    }
    const hdr = new Uint32Array(WORLD_HEADER_BYTES / 4);
    hdr[0] = this.lastRuntime?.instanceCount ?? 0;
    hdr[1] = materials.length >>> 0;
    hdr[2] = lights.length >>> 0;
    hdr[3] = (++this.publicationEpoch) >>> 0;
    this.device.queue.writeBuffer(this.headerBuffer, 0, hdr);
    return Object.freeze({
      headerBuffer: this.headerBuffer,
      materialBuffer: this.materialBuffer,
      lightBuffer: this.lightBuffer
    });
  }

  productionSnapshot(): GpuWorldProductionSnapshot {
    return Object.freeze({
      abiVersion: CORE8_WORLD_ABI_VERSION,
      publicationEpoch: this.publicationEpoch,
      instanceCount: this.lastRuntime?.instanceCount ?? 0,
      materialCount: this.lastRuntime?.materials.length ?? 0,
      lightCount: this.lightCount,
      deformedInstanceCount: this.deformations.length,
      hasRealVirtualGeometry: this.lastRuntime?.virtualGeometry != null,
      hasCore8SpatialQuery: this.lastQuerySnapshot?.query?.canEncodeCoreMeta() === true,
      core8StorageBuffersPerStage: 4,
      sharedWorkspace: this.lastWorkspaceEvidence
    });
  }

  private clearDeformations(): void {
    for (const rec of this.deformations) {
      for (const buf of [rec.baseVertices, rec.skinData, rec.boneMatrices, rec.morphDeltas]) {
        this.accounting?.destroyedPhysical(buf);
        buf.destroy();
      }
    }
    this.deformations.length = 0;
    this.deformationProducts.length = 0;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.clearDeformations();
    this.deformationPass?.destroy();
    this.deformationPass = null;
    for (const buf of [this.headerBuffer, this.materialBuffer, this.lightBuffer]) {
      if (buf !== null) {
        this.accounting?.destroyedPhysical(buf);
        buf.destroy();
      }
    }
    this.headerBuffer = null;
    this.materialBuffer = null;
    this.lightBuffer = null;
    this.lastRuntime = null;
    this.lastSceneBindings = null;
    this.lastQuerySnapshot = null;
    this.lastWorkspaceEvidence = null;
  }
}
