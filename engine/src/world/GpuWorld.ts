/**
 * Single Authoritative GpuWorld (Stage 2 / S1 — World Contract Owner).
 *
 * Owns ONE canonical GPU publication per Scene (instances, explicit OpenPBR 1.1
 * materials, lights, unified Core-8 geometry arena, dirty bounds, and publication
 * epoch). Eliminates redundant CPU scene mirrors and enforces <= 4 read-only
 * world storage buffers per shader stage from publication time.
 */

import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import { DrawSide, TransparencyMode } from "../material/enums.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { Scene } from "../scene/Scene.js";
import type { Node3D } from "../scene/Node3D.js";
import type { Light } from "../light/Light.js";
import {
  CORE8_WORLD_ABI_VERSION,
  WORLD_HEADER_BYTES,
  WORLD_INSTANCE_FLAGS,
  WORLD_INSTANCE_STRIDE_BYTES,
  WORLD_LIGHT_FLAGS,
  WORLD_LIGHT_STRIDE_BYTES,
  WORLD_LIGHT_TYPE,
  WORLD_MATERIAL_FLAGS,
  WORLD_MATERIAL_STRIDE_BYTES,
  packWorldInstanceRecord,
  packWorldLightRecord,
  packWorldMaterialRecord,
  type WorldInstanceRecordInput,
  type WorldLightRecordInput,
  type WorldMaterialRecordInput
} from "./Core8WorldAbi.js";

export interface GpuWorldDirtyBound {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly instanceSlot: number;
}

export interface GpuWorldBindings {
  readonly abiVersion: number;
  readonly publicationEpoch: number;
  readonly headerBuffer: GPUBuffer;
  readonly instanceBuffer: GPUBuffer;
  readonly materialBuffer: GPUBuffer;
  readonly lightBuffer: GPUBuffer;
  readonly geometryArenaBuffer: GPUBuffer;
  readonly storageBufferCount: 4;
}

export interface GpuWorldSnapshot {
  readonly publicationEpoch: number;
  readonly instanceCount: number;
  readonly materialCount: number;
  readonly lightCount: number;
  readonly bvhNodeCount: number;
  readonly triangleCount: number;
  readonly dirtyBounds: readonly GpuWorldDirtyBound[];
  readonly bindings: GpuWorldBindings;
  readonly allocatedBytes: number;
}

interface RetainedInstanceState {
  readonly prevMatrix: Float32Array;
  readonly currMatrix: Float32Array;
  readonly stableEntityId: number;
}

const INITIAL_INSTANCE_CAPACITY = 64;
const INITIAL_MATERIAL_CAPACITY = 32;
const INITIAL_LIGHT_CAPACITY = 16;

function roundUpPow2(value: number, minimum: number): number {
  let n = Math.max(minimum, 1);
  while (n < value) {
    n <<= 1;
  }
  return n;
}

function extractMaterialInput(mat: StandardMaterial | null | undefined): WorldMaterialRecordInput {
  if (!mat) {
    return {
      baseColor: [0.5, 0.5, 0.5],
      opacity: 1,
      metallic: 0,
      roughness: 0.5,
      ior: 1.5,
      specularWeight: 1,
      specularColor: [1, 1, 1],
      alphaCutoff: 0.5,
      coatWeight: 0,
      coatRoughness: 0,
      coatIor: 1.5,
      coatTint: [1, 1, 1],
      transmissionWeight: 0,
      transmissionDepth: 0,
      transmissionColor: [1, 1, 1],
      subsurfaceWeight: 0,
      subsurfaceRadius: 0,
      subsurfaceColor: [1, 1, 1],
      thinFilmWeight: 0,
      thinFilmThicknessNm: 0,
      thinFilmIor: 1.3,
      sheenWeight: 0,
      sheenRoughness: 0.5,
      sheenColor: [0, 0, 0],
      emissive: [0, 0, 0],
      anisotropy: 0,
      flags: 0
    };
  }
  const diffuse = mat.diffuse_color;
  const specColor = mat.specular_color_factor;
  const attenColor = mat.attenuation_color;
  const emissive = mat.emissive_factor;
  const sssColor = mat.translucency_color;
  const coatTint = mat.coat_tint;
  const fuzzColor = mat.fuzz_color;
  let flags = 0;
  if (mat.transparency_mode === TransparencyMode.AlphaTested) {
    flags |= WORLD_MATERIAL_FLAGS.AlphaMasked;
  } else if (mat.transparency_mode === TransparencyMode.Transparent) {
    flags |= WORLD_MATERIAL_FLAGS.AlphaBlended;
  }
  if (mat.draw_side === DrawSide.Double) {
    flags |= WORLD_MATERIAL_FLAGS.DoubleSided;
  }
  if (mat.is_unlit) {
    flags |= WORLD_MATERIAL_FLAGS.Unlit;
  }
  if (mat.clearcoat_factor > 1e-4) {
    flags |= WORLD_MATERIAL_FLAGS.HasClearcoat;
  }
  if (mat.transmission_factor > 1e-4) {
    flags |= WORLD_MATERIAL_FLAGS.HasTransmission;
  }
  if (mat.translucency_weight > 1e-4) {
    flags |= WORLD_MATERIAL_FLAGS.HasSubsurface;
  }
  if (mat.thin_film_weight > 1e-4) {
    flags |= WORLD_MATERIAL_FLAGS.HasThinFilm;
  }
  if (mat.fuzz_weight > 1e-4) {
    flags |= WORLD_MATERIAL_FLAGS.HasSheen;
  }
  if (Math.abs(mat.anisotropy_strength) > 1e-4) {
    flags |= WORLD_MATERIAL_FLAGS.HasAnisotropy;
  }
  if (emissive.r > 1e-5 || emissive.g > 1e-5 || emissive.b > 1e-5) {
    flags |= WORLD_MATERIAL_FLAGS.HasEmissive;
  }
  if (mat.opacity_micromap != null) {
    flags |= WORLD_MATERIAL_FLAGS.HasOpacityMicromap;
  }
  return {
    baseColor: [diffuse.r, diffuse.g, diffuse.b],
    opacity: diffuse.a,
    metallic: mat.metallic_factor,
    roughness: mat.roughness_factor,
    ior: mat.ior_factor,
    specularWeight: mat.specular_factor,
    specularColor: [specColor.r, specColor.g, specColor.b],
    alphaCutoff: mat.alpha_cutoff,
    coatWeight: mat.clearcoat_factor,
    coatRoughness: mat.clearcoat_roughness_factor,
    coatIor: mat.coat_ior_factor,
    coatTint: [coatTint.r, coatTint.g, coatTint.b],
    transmissionWeight: mat.transmission_factor,
    transmissionDepth: Number.isFinite(mat.attenuation_distance) ? mat.attenuation_distance : 0,
    transmissionColor: [attenColor.r, attenColor.g, attenColor.b],
    subsurfaceWeight: mat.translucency_weight,
    subsurfaceRadius: mat.subsurface_thickness,
    subsurfaceColor: [sssColor.r, sssColor.g, sssColor.b],
    thinFilmWeight: mat.thin_film_weight,
    thinFilmThicknessNm: mat.thin_film_thickness_nm,
    thinFilmIor: mat.thin_film_ior,
    sheenWeight: mat.fuzz_weight,
    sheenRoughness: mat.fuzz_roughness,
    sheenColor: [fuzzColor.r, fuzzColor.g, fuzzColor.b],
    emissive: [emissive.r, emissive.g, emissive.b],
    anisotropy: mat.anisotropy_strength,
    flags
  };
}

function matrixChanged(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs(a[i]! - b[i]!) > 1e-6) {
      return true;
    }
  }
  return false;
}

export class GpuWorld {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;

  private headerBuffer: GPUBuffer;
  private instanceBuffer: GPUBuffer;
  private materialBuffer: GPUBuffer;
  private lightBuffer: GPUBuffer;
  private geometryArenaBuffer: GPUBuffer;

  private instanceCapacity = INITIAL_INSTANCE_CAPACITY;
  private materialCapacity = INITIAL_MATERIAL_CAPACITY;
  private lightCapacity = INITIAL_LIGHT_CAPACITY;

  private instanceStaging: ArrayBuffer;
  private materialStaging: ArrayBuffer;
  private lightStaging: ArrayBuffer;
  private readonly headerStaging = new ArrayBuffer(WORLD_HEADER_BYTES);

  private readonly entityIds = new WeakMap<object, number>();
  private readonly retainedInstances = new Map<number, RetainedInstanceState>();
  private readonly dirtyBounds: GpuWorldDirtyBound[] = [];

  private nextEntityId = 1;
  private publicationEpoch = 0;
  private instanceCount = 0;
  private materialCount = 0;
  private lightCount = 0;
  private bvhRootNode = 0;
  private bvhNodeCount = 0;
  private triangleCount = 0;
  private domainMin: [number, number, number] = [-1000, -1000, -1000];
  private domainMax: [number, number, number] = [1000, 1000, 1000];
  private destroyed = false;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;

    this.instanceStaging = new ArrayBuffer(this.instanceCapacity * WORLD_INSTANCE_STRIDE_BYTES);
    this.materialStaging = new ArrayBuffer(this.materialCapacity * WORLD_MATERIAL_STRIDE_BYTES);
    this.lightStaging = new ArrayBuffer(this.lightCapacity * WORLD_LIGHT_STRIDE_BYTES);

    this.headerBuffer = this.createTrackedBuffer(
      "GpuWorld/header",
      WORLD_HEADER_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.instanceBuffer = this.createTrackedBuffer(
      "GpuWorld/instances",
      this.instanceStaging.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.materialBuffer = this.createTrackedBuffer(
      "GpuWorld/materials",
      this.materialStaging.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.lightBuffer = this.createTrackedBuffer(
      "GpuWorld/lights",
      this.lightStaging.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.geometryArenaBuffer = this.createTrackedBuffer(
      "GpuWorld/geometry-arena-empty",
      256,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
  }

  private createTrackedBuffer(label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const alignedSize = Math.max(16, (size + 15) & ~15);
    const buffer = this.device.createBuffer({ label, size: alignedSize, usage });
    this.accounting?.trackBuffer(buffer, "GpuWorld", "resident");
    return buffer;
  }

  private replaceBuffer(current: GPUBuffer, label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    this.accounting?.destroyedPhysical(current);
    current.destroy();
    return this.createTrackedBuffer(label, size, usage);
  }

  private stableIdFor(key: object): number {
    let id = this.entityIds.get(key);
    if (id === undefined) {
      id = this.nextEntityId++;
      this.entityIds.set(key, id);
    }
    return id;
  }

  /** Publish a complete, single-source Scene snapshot (instances, materials, lights) directly to Core-8 GPU buffers. */
  publishScene(scene: Scene): GpuWorldSnapshot {
    if (this.destroyed) {
      throw new Error("GpuWorld has been destroyed");
    }
    const materials: StandardMaterial[] = [];
    const materialSlotByRef = new Map<StandardMaterial, number>();
    const instances: Array<{
      node: Node3D;
      materialSlot: number;
      matrix: Float32Array;
      bounds: readonly [number, number, number, number];
      flags: number;
      entityId: number;
    }> = [];
    const lights: WorldLightRecordInput[] = [];

    scene.root.traverse((node: Node3D) => {
      const anyNode = node as unknown as Record<string, unknown>;
      if (anyNode.visible === false) {
        return;
      }
      const meshMat = anyNode.material as StandardMaterial | undefined;
      if (anyNode.geometry !== undefined || meshMat !== undefined) {
        let matSlot = 0;
        if (meshMat !== undefined) {
          let existing = materialSlotByRef.get(meshMat);
          if (existing === undefined) {
            existing = materials.length;
            materialSlotByRef.set(meshMat, existing);
            materials.push(meshMat);
          }
          matSlot = existing;
        }
        const wm = (anyNode.worldMatrix ?? anyNode.matrixWorld) as Float32Array | undefined;
        const curr = wm && wm.length >= 16 ? wm : IDENTITY_MAT4;
        const det =
          curr[0]! * (curr[5]! * curr[10]! - curr[6]! * curr[9]!) -
          curr[4]! * (curr[1]! * curr[10]! - curr[2]! * curr[9]!) +
          curr[8]! * (curr[1]! * curr[6]! - curr[2]! * curr[5]!);
        let flags = WORLD_INSTANCE_FLAGS.Active | WORLD_INSTANCE_FLAGS.ReceivesShadow;
        if (anyNode.castShadow !== false) {
          flags |= WORLD_INSTANCE_FLAGS.CastsShadow;
        }
        if (det < 0) {
          flags |= WORLD_INSTANCE_FLAGS.MirrorHandedness;
        }
        if (meshMat?.transparency_mode === TransparencyMode.AlphaTested) {
          flags |= WORLD_INSTANCE_FLAGS.AlphaTested;
        } else if (meshMat?.transparency_mode === TransparencyMode.Transparent) {
          flags |= WORLD_INSTANCE_FLAGS.Transparent;
        }
        if (meshMat?.draw_side === DrawSide.Double) {
          flags |= WORLD_INSTANCE_FLAGS.DoubleSided;
        }
        if (meshMat?.is_unlit) {
          flags |= WORLD_INSTANCE_FLAGS.Unlit;
        }
        const scaleMax = Math.max(
          Math.hypot(curr[0]!, curr[1]!, curr[2]!),
          Math.hypot(curr[4]!, curr[5]!, curr[6]!),
          Math.hypot(curr[8]!, curr[9]!, curr[10]!),
          1e-4
        );
        instances.push({
          node,
          materialSlot: matSlot,
          matrix: curr,
          bounds: [curr[12]!, curr[13]!, curr[14]!, scaleMax],
          flags,
          entityId: this.stableIdFor(node)
        });
      }
      const light = anyNode.light as Light | undefined;
      if (light !== undefined) {
        const anyLight = light as unknown as Record<string, unknown>;
        const wm = (anyNode.worldMatrix ?? anyNode.matrixWorld) as Float32Array | undefined;
        const pos: [number, number, number] = wm ? [wm[12]!, wm[13]!, wm[14]!] : [0, 0, 0];
        const col = (anyLight.color ?? { r: 1, g: 1, b: 1 }) as { r: number; g: number; b: number };
        const intensity = Number(anyLight.intensity ?? 1);
        const typeStr = String(anyLight.type ?? "point").toLowerCase();
        const type = typeStr.includes("dir")
          ? WORLD_LIGHT_TYPE.Directional
          : typeStr.includes("spot")
            ? WORLD_LIGHT_TYPE.Spot
            : typeStr.includes("rect") || typeStr.includes("area")
              ? WORLD_LIGHT_TYPE.RectArea
              : WORLD_LIGHT_TYPE.Point;
        lights.push({
          type,
          flags: WORLD_LIGHT_FLAGS.Enabled | (anyLight.castShadow !== false ? WORLD_LIGHT_FLAGS.CastsShadow : 0),
          shadowTileIndex: 0xffffffff,
          positionOrDirection: pos,
          range: Number(anyLight.range ?? anyLight.distance ?? 100),
          radiance: [col.r * intensity, col.g * intensity, col.b * intensity],
          radiusOrCosOuter: Number(anyLight.outerConeCos ?? anyLight.radius ?? 0.05),
          directionOrAxisU: wm ? [-wm[8]!, -wm[9]!, -wm[10]!] : [0, -1, 0],
          cosInnerOrHalfWidth: Number(anyLight.innerConeCos ?? anyLight.width ?? 0.5),
          axisV: wm ? [wm[4]!, wm[5]!, wm[6]!] : [0, 1, 0],
          halfHeight: Number(anyLight.height ?? 0.5)
        });
      }
    });

    const instanceRecords: WorldInstanceRecordInput[] = [];
    this.dirtyBounds.length = 0;

    for (let slot = 0; slot < instances.length; slot++) {
      const inst = instances[slot]!;
      let retained = this.retainedInstances.get(inst.entityId);
      let flags = inst.flags;
      if (retained === undefined) {
        retained = {
          prevMatrix: new Float32Array(inst.matrix),
          currMatrix: new Float32Array(inst.matrix),
          stableEntityId: inst.entityId
        };
        this.retainedInstances.set(inst.entityId, retained);
      } else {
        retained.prevMatrix.set(retained.currMatrix);
        const moved = matrixChanged(retained.currMatrix, inst.matrix);
        retained.currMatrix.set(inst.matrix);
        flags |= WORLD_INSTANCE_FLAGS.MotionValid;
        if (moved) {
          const r = inst.bounds[3];
          this.dirtyBounds.push({
            minX: inst.bounds[0] - r,
            minY: inst.bounds[1] - r,
            minZ: inst.bounds[2] - r,
            maxX: inst.bounds[0] + r,
            maxY: inst.bounds[1] + r,
            maxZ: inst.bounds[2] + r,
            instanceSlot: slot
          });
        }
      }
      instanceRecords.push({
        currentMatrix: retained.currMatrix,
        previousMatrix: retained.prevMatrix,
        worldBoundsSphere: inst.bounds,
        geometryIndex: slot,
        materialSlot: inst.materialSlot,
        flags,
        stableEntityId: inst.entityId
      });
    }

    const materialRecords = materials.length > 0
      ? materials.map((mat) => extractMaterialInput(mat))
      : [extractMaterialInput(null)];

    return this.publishDirect({
      instances: instanceRecords,
      materials: materialRecords,
      lights
    });
  }

  /** Publish raw structured World records directly (used by both production and GPU micro-oracles). */
  publishDirect(input: {
    readonly instances: readonly WorldInstanceRecordInput[];
    readonly materials: readonly WorldMaterialRecordInput[];
    readonly lights: readonly WorldLightRecordInput[];
    readonly geometryArenaWords?: Uint32Array;
    readonly bvhRootNode?: number;
    readonly bvhNodeCount?: number;
    readonly triangleCount?: number;
    readonly domainMin?: readonly [number, number, number];
    readonly domainMax?: readonly [number, number, number];
  }): GpuWorldSnapshot {
    if (this.destroyed) {
      throw new Error("GpuWorld has been destroyed");
    }

    const instCount = input.instances.length;
    if (instCount > this.instanceCapacity) {
      this.instanceCapacity = roundUpPow2(instCount, INITIAL_INSTANCE_CAPACITY);
      this.instanceStaging = new ArrayBuffer(this.instanceCapacity * WORLD_INSTANCE_STRIDE_BYTES);
      this.instanceBuffer = this.replaceBuffer(
        this.instanceBuffer,
        "GpuWorld/instances",
        this.instanceStaging.byteLength,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
    }
    const instView = new DataView(this.instanceStaging);
    for (let i = 0; i < instCount; i++) {
      packWorldInstanceRecord(instView, i * WORLD_INSTANCE_STRIDE_BYTES, input.instances[i]!);
    }
    if (instCount > 0) {
      this.device.queue.writeBuffer(
        this.instanceBuffer,
        0,
        this.instanceStaging,
        0,
        instCount * WORLD_INSTANCE_STRIDE_BYTES
      );
    }

    const matCount = Math.max(1, input.materials.length);
    if (matCount > this.materialCapacity) {
      this.materialCapacity = roundUpPow2(matCount, INITIAL_MATERIAL_CAPACITY);
      this.materialStaging = new ArrayBuffer(this.materialCapacity * WORLD_MATERIAL_STRIDE_BYTES);
      this.materialBuffer = this.replaceBuffer(
        this.materialBuffer,
        "GpuWorld/materials",
        this.materialStaging.byteLength,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
    }
    const matView = new DataView(this.materialStaging);
    for (let i = 0; i < input.materials.length; i++) {
      packWorldMaterialRecord(matView, i * WORLD_MATERIAL_STRIDE_BYTES, input.materials[i]!);
    }
    if (input.materials.length > 0) {
      this.device.queue.writeBuffer(
        this.materialBuffer,
        0,
        this.materialStaging,
        0,
        input.materials.length * WORLD_MATERIAL_STRIDE_BYTES
      );
    }

    const lightCount = input.lights.length;
    if (lightCount > this.lightCapacity) {
      this.lightCapacity = roundUpPow2(lightCount, INITIAL_LIGHT_CAPACITY);
      this.lightStaging = new ArrayBuffer(this.lightCapacity * WORLD_LIGHT_STRIDE_BYTES);
      this.lightBuffer = this.replaceBuffer(
        this.lightBuffer,
        "GpuWorld/lights",
        this.lightStaging.byteLength,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
    }
    const lightView = new DataView(this.lightStaging);
    for (let i = 0; i < lightCount; i++) {
      packWorldLightRecord(lightView, i * WORLD_LIGHT_STRIDE_BYTES, input.lights[i]!);
    }
    if (lightCount > 0) {
      this.device.queue.writeBuffer(
        this.lightBuffer,
        0,
        this.lightStaging,
        0,
        lightCount * WORLD_LIGHT_STRIDE_BYTES
      );
    }

    if (input.geometryArenaWords !== undefined) {
      const byteLen = Math.max(256, input.geometryArenaWords.byteLength);
      if (this.geometryArenaBuffer.size < byteLen) {
        this.geometryArenaBuffer = this.replaceBuffer(
          this.geometryArenaBuffer,
          "GpuWorld/geometry-arena",
          byteLen,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
      }
      this.device.queue.writeBuffer(
        this.geometryArenaBuffer,
        0,
        input.geometryArenaWords.buffer,
        input.geometryArenaWords.byteOffset,
        input.geometryArenaWords.byteLength
      );
      this.bvhRootNode = input.bvhRootNode ?? 0;
      this.bvhNodeCount = input.bvhNodeCount ?? 0;
      this.triangleCount = input.triangleCount ?? 0;
    }
    if (input.domainMin !== undefined) {
      this.domainMin = [input.domainMin[0], input.domainMin[1], input.domainMin[2]];
    }
    if (input.domainMax !== undefined) {
      this.domainMax = [input.domainMax[0], input.domainMax[1], input.domainMax[2]];
    }

    this.instanceCount = instCount;
    this.materialCount = input.materials.length;
    this.lightCount = lightCount;
    this.publicationEpoch++;

    this.writeHeader();
    return this.snapshot();
  }

  private writeHeader(): void {
    const view = new DataView(this.headerStaging);
    view.setUint32(0, this.instanceCount >>> 0, true);
    view.setUint32(4, this.materialCount >>> 0, true);
    view.setUint32(8, this.lightCount >>> 0, true);
    view.setUint32(12, this.publicationEpoch >>> 0, true);
    view.setUint32(16, this.bvhRootNode >>> 0, true);
    view.setUint32(20, this.bvhNodeCount >>> 0, true);
    view.setUint32(24, this.triangleCount >>> 0, true);
    view.setUint32(28, 0, true);
    view.setFloat32(32, this.domainMin[0], true);
    view.setFloat32(36, this.domainMin[1], true);
    view.setFloat32(40, this.domainMin[2], true);
    view.setFloat32(44, 0, true);
    view.setFloat32(48, this.domainMax[0], true);
    view.setFloat32(52, this.domainMax[1], true);
    view.setFloat32(56, this.domainMax[2], true);
    view.setFloat32(60, 0, true);
    this.device.queue.writeBuffer(this.headerBuffer, 0, this.headerStaging);
  }

  snapshot(): GpuWorldSnapshot {
    const allocatedBytes =
      this.headerBuffer.size +
      this.instanceBuffer.size +
      this.materialBuffer.size +
      this.lightBuffer.size +
      this.geometryArenaBuffer.size;
    return Object.freeze({
      publicationEpoch: this.publicationEpoch,
      instanceCount: this.instanceCount,
      materialCount: this.materialCount,
      lightCount: this.lightCount,
      bvhNodeCount: this.bvhNodeCount,
      triangleCount: this.triangleCount,
      dirtyBounds: Object.freeze([...this.dirtyBounds]),
      bindings: Object.freeze({
        abiVersion: CORE8_WORLD_ABI_VERSION,
        publicationEpoch: this.publicationEpoch,
        headerBuffer: this.headerBuffer,
        instanceBuffer: this.instanceBuffer,
        materialBuffer: this.materialBuffer,
        lightBuffer: this.lightBuffer,
        geometryArenaBuffer: this.geometryArenaBuffer,
        storageBufferCount: 4
      }),
      allocatedBytes
    });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const buf of [
      this.headerBuffer,
      this.instanceBuffer,
      this.materialBuffer,
      this.lightBuffer,
      this.geometryArenaBuffer
    ]) {
      this.accounting?.destroyedPhysical(buf);
      buf.destroy();
    }
    this.retainedInstances.clear();
    this.dirtyBounds.length = 0;
  }
}

const IDENTITY_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1
]);
