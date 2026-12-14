/**
 * GpuVramGovernor：统一 4 GiB VRAM 软预逐出治理器（V2 §8 C6 / Card D1）。
 *
 * 以唯一物理真值账本 `ResourceAccounting`（6 个生命周期态之和，含 retiring 与瞬态重叠）
 * 为观测源，在总占用超过软水位（默认 4 GiB × 0.8375 ≈ 3.35 GiB）时按低扰动优先级逐级回收：
 * 1. 裁剪瞬态纹理池闲置缓存（`allocator_textures.trimTo`）；
 * 2. 裁剪瞬态缓冲池闲置缓存（`buffer_allocator_main.trimTo`）；
 * 3. 向虚拟纹理驻留系统发压力信号（停止推测预取、收紧 hold 窗口）；
 * 4. 向虚拟几何流送系统逐出冷页（`selectEvictionCandidates` + `beginRetirePage`）；
 * 5. 收紧 FrameCoordinator 瞬态重叠预算（256 MiB → 128 MiB），待回落至 0.90× 迟滞水位以下恢复。
 */

import type { ResourceAccounting } from "./ResourceAccounting.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

export const DEFAULT_VRAM_BUDGET_BYTES = 4 * GIB;
/** 3.35 GiB / 4.0 GiB = 0.8375，为驱动堆与提交重叠加留约 650 MiB 安全余量。 */
export const DEFAULT_VRAM_SOFT_WATERMARK_RATIO = 3.35 / 4.0;
export const DEFAULT_VRAM_RELEASE_HYSTERESIS = 0.9;
export const DEFAULT_TRANSIENT_OVERLAP_NORMAL_BYTES = 256 * MIB;
export const DEFAULT_TRANSIENT_OVERLAP_PRESSURE_BYTES = 128 * MIB;

export interface GpuVramGovernorOptions {
  readonly budgetBytes?: number;
  readonly softWatermarkBytes?: number;
  readonly releaseHysteresis?: number;
  readonly normalTransientOverlapBytes?: number;
  readonly pressureTransientOverlapBytes?: number;
}

export interface GpuVramGovernorTargets {
  readonly textureAllocator?: {
    trimTo(targetCachedBytes: number): number;
  };
  readonly bufferAllocator?: {
    trimTo(targetCachedBytes: number): number;
  };
  readonly virtualTextures?: {
    setMemoryPressure(high: boolean): void;
  };
  readonly frameCoordinator?: {
    setTransientOverlapBudget(bytes: number): void;
  };
  /** 回调用于按需回收冷几何页，返回本帧进入 retiring 的页数。 */
  readonly evictColdGeometryPages?: (maxBytes: number, frameIndex: number) => number;
  /** Card H2 (VSM 2.0): 4 GiB 应急高压回调，允许将单池从 4096² (64 MiB) 降档至 4096×2048 (32 MiB)。 */
  readonly setVsmAtlasPressure?: (high: boolean) => void;
}

export interface GpuVramGovernorEvidence {
  readonly schemaVersion: 1;
  readonly budgetBytes: number;
  readonly softWatermarkBytes: number;
  readonly releaseWatermarkBytes: number;
  readonly activePressure: boolean;
  readonly currentBytes: number;
  readonly peakBytes: number;
  readonly pressureActivations: number;
  readonly reclaimedTextureBytes: number;
  readonly reclaimedBufferBytes: number;
  readonly retiredVgPages: number;
  readonly lastActionFrame: number;
  readonly lastTickActions: readonly string[];
}

export class GpuVramGovernor {
  readonly budgetBytes: number;
  readonly softWatermarkBytes: number;
  readonly releaseWatermarkBytes: number;
  readonly normalTransientOverlapBytes: number;
  readonly pressureTransientOverlapBytes: number;

  private activePressure = false;
  private pressureActivations = 0;
  private reclaimedTextureBytes = 0;
  private reclaimedBufferBytes = 0;
  private retiredVgPages = 0;
  private lastActionFrame = -1;
  private lastTickActions: readonly string[] = Object.freeze([]);

  constructor(
    private readonly accounting: ResourceAccounting,
    options: GpuVramGovernorOptions = {}
  ) {
    const budgetBytes = Math.max(256 * MIB, Math.floor(options.budgetBytes ?? DEFAULT_VRAM_BUDGET_BYTES));
    const softWatermarkBytes = Math.min(
      budgetBytes,
      Math.max(
        128 * MIB,
        Math.floor(options.softWatermarkBytes ?? budgetBytes * DEFAULT_VRAM_SOFT_WATERMARK_RATIO)
      )
    );
    const hysteresis = Math.min(0.98, Math.max(0.5, options.releaseHysteresis ?? DEFAULT_VRAM_RELEASE_HYSTERESIS));
    this.budgetBytes = budgetBytes;
    this.softWatermarkBytes = softWatermarkBytes;
    this.releaseWatermarkBytes = Math.floor(softWatermarkBytes * hysteresis);
    this.normalTransientOverlapBytes = Math.max(
      32 * MIB,
      Math.floor(options.normalTransientOverlapBytes ?? DEFAULT_TRANSIENT_OVERLAP_NORMAL_BYTES)
    );
    this.pressureTransientOverlapBytes = Math.max(
      32 * MIB,
      Math.min(
        this.normalTransientOverlapBytes,
        Math.floor(options.pressureTransientOverlapBytes ?? DEFAULT_TRANSIENT_OVERLAP_PRESSURE_BYTES)
      )
    );
  }

  get underPressure(): boolean {
    return this.activePressure;
  }

  /**
   * 每帧边界执行一次。低于水位时零分配快路径退出；超水位时按 5 级优先顺序回收。
   */
  tick(frameIndex: number, targets: GpuVramGovernorTargets): boolean {
    const currentBytes = this.accounting.totalBytes;
    if (!this.activePressure && currentBytes <= this.softWatermarkBytes) {
      if (this.lastTickActions.length > 0) {
        this.lastTickActions = Object.freeze([]);
      }
      return false;
    }

    if (this.activePressure && currentBytes <= this.releaseWatermarkBytes) {
      this.activePressure = false;
      targets.virtualTextures?.setMemoryPressure(false);
      targets.frameCoordinator?.setTransientOverlapBudget(this.normalTransientOverlapBytes);
      targets.setVsmAtlasPressure?.(false);
      this.lastActionFrame = frameIndex;
      this.lastTickActions = Object.freeze(["release-pressure"]);
      return false;
    }

    const actions: string[] = [];
    if (!this.activePressure) {
      this.activePressure = true;
      this.pressureActivations++;
      actions.push("enter-pressure");
    }

    const excess = Math.max(0, currentBytes - this.releaseWatermarkBytes);

    // 1. 裁剪瞬态纹理闲置缓存
    if (targets.textureAllocator && this.accounting.totalBytes > this.releaseWatermarkBytes) {
      const targetCached = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.25));
      const freed = targets.textureAllocator.trimTo(targetCached);
      if (freed > 0) {
        this.reclaimedTextureBytes += freed;
        actions.push(`trim-textures:${freed}`);
      }
    }

    // 2. 裁剪瞬态缓冲闲置缓存
    if (targets.bufferAllocator && this.accounting.totalBytes > this.releaseWatermarkBytes) {
      const targetCached = Math.max(0, Math.floor(this.pressureTransientOverlapBytes * 0.125));
      const freed = targets.bufferAllocator.trimTo(targetCached);
      if (freed > 0) {
        this.reclaimedBufferBytes += freed;
        actions.push(`trim-buffers:${freed}`);
      }
    }

    // 3. VT 压力降载（停止推测预取并缩短 hold 窗口）
    if (targets.virtualTextures) {
      targets.virtualTextures.setMemoryPressure(true);
      actions.push("vt-pressure");
    }

    // 4. 若仍超过软水位，向虚拟几何请求逐出冷页
    if (targets.evictColdGeometryPages && this.accounting.totalBytes > this.softWatermarkBytes) {
      const remainingExcess = Math.max(
        16 * MIB,
        this.accounting.totalBytes - this.releaseWatermarkBytes
      );
      const retired = targets.evictColdGeometryPages(Math.min(remainingExcess, Math.max(excess, 64 * MIB)), frameIndex);
      if (retired > 0) {
        this.retiredVgPages += retired;
        actions.push(`retire-vg-pages:${retired}`);
      }
    }

    // 5. 收紧 FrameCoordinator 瞬态重叠预算
    if (targets.frameCoordinator) {
      targets.frameCoordinator.setTransientOverlapBudget(this.pressureTransientOverlapBytes);
      actions.push("tighten-transient-budget");
    }

    // 6. Card H2 (VSM 2.0): 极高压应急态通知 VSM 单池允许降档至 4096x2048 (32 MiB)
    if (targets.setVsmAtlasPressure && this.accounting.totalBytes > this.softWatermarkBytes) {
      targets.setVsmAtlasPressure(true);
      actions.push("vsm-atlas-pressure-32mib");
    }

    this.lastActionFrame = frameIndex;
    this.lastTickActions = Object.freeze(actions);
    return true;
  }

  evidence(): GpuVramGovernorEvidence {
    return Object.freeze({
      schemaVersion: 1,
      budgetBytes: this.budgetBytes,
      softWatermarkBytes: this.softWatermarkBytes,
      releaseWatermarkBytes: this.releaseWatermarkBytes,
      activePressure: this.activePressure,
      currentBytes: this.accounting.totalBytes,
      peakBytes: this.accounting.peakTotalBytes,
      pressureActivations: this.pressureActivations,
      reclaimedTextureBytes: this.reclaimedTextureBytes,
      reclaimedBufferBytes: this.reclaimedBufferBytes,
      retiredVgPages: this.retiredVgPages,
      lastActionFrame: this.lastActionFrame,
      lastTickActions: this.lastTickActions
    });
  }
}
