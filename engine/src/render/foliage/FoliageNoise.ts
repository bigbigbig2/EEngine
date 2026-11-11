import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";

export const FOLIAGE_NOISE_WIDTH = 128;
export const FOLIAGE_NOISE_FRAMES = 32;
export const FOLIAGE_NOISE_BYTES = FOLIAGE_NOISE_WIDTH ** 2 * FOLIAGE_NOISE_FRAMES;
const SOURCE_HASH = "f0625b9d869ac09e6f916ba54a56dfb94b0f717960251f55b62a994064f0f245";
let source: Promise<Uint8Array<ArrayBuffer>> | undefined;

function loadNoise(): Promise<Uint8Array<ArrayBuffer>> {
  if (!source) {
    source = (async () => {
      const response = await fetch(new URL("../assets/foliage/fast-uniform-r8.bin", import.meta.url));
      if (!response.ok) {
        throw new Error(`Foliage FAST data load failed: HTTP ${response.status}`);
      }
      const data = new Uint8Array(await response.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      const hash = [...digest].map((word) => word.toString(16).padStart(2, "0")).join("");
      if (data.length !== FOLIAGE_NOISE_BYTES || hash !== SOURCE_HASH) {
        throw new Error("Foliage FAST asset identity or extent mismatch");
      }
      return data;
    })().catch((error: unknown) => {
      source = undefined;
      throw error;
    });
  }
  return source;
}

/** One immutable noise texture per GraphicsContext, created only for an actual
 * hashed raster consumer selecting FAST. The context retires after its last
 * submitted use. Failed preparation is retryable; no random fallback. */
export class FoliageNoise {
  private texture: GPUTexture | undefined;
  private textureView: GPUTextureView | undefined;
  private handle: ResourceHandle | undefined;
  private preparing: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return this.texture ? FOLIAGE_NOISE_BYTES : 0;
  }

  get view(): GPUTextureView {
    if (!this.textureView) {
      throw new Error("Foliage FAST texture was not prepared");
    }
    return this.textureView;
  }

  prepare(): Promise<void> {
    if (this.stopped) {
      return Promise.reject(new Error("Foliage noise is destroyed"));
    }
    if (!this.preparing) {
      this.preparing = this.prepareCandidate().catch((error: unknown) => {
        this.preparing = undefined;
        throw error;
      });
    }
    return this.preparing;
  }

  private async prepareCandidate(): Promise<void> {
    if (
      this.device.limits.maxTextureDimension2D < FOLIAGE_NOISE_WIDTH ||
      this.device.limits.maxTextureArrayLayers < FOLIAGE_NOISE_FRAMES
    ) {
      throw new RangeError("Foliage FAST sequence exceeds negotiated texture limits");
    }
    const data = await loadNoise();
    if (this.stopped) {
      throw new Error("Foliage noise preparation was retired");
    }
    const texture = this.device.createTexture({
      label: "Foliage/EA FAST uniform scalar",
      size: [FOLIAGE_NOISE_WIDTH, FOLIAGE_NOISE_WIDTH, FOLIAGE_NOISE_FRAMES],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    try {
      this.device.queue.writeTexture(
        { texture },
        data,
        { bytesPerRow: FOLIAGE_NOISE_WIDTH, rowsPerImage: FOLIAGE_NOISE_WIDTH },
        [FOLIAGE_NOISE_WIDTH, FOLIAGE_NOISE_WIDTH, FOLIAGE_NOISE_FRAMES]
      );
      this.textureView = texture.createView({ dimension: "2d-array" });
      this.handle = this.accounting.created(
        {
          kind: "texture",
          owner: "FoliageNoise",
          category: "resident",
          bytes: FOLIAGE_NOISE_BYTES,
          label: texture.label
        },
        texture
      );
      this.texture = texture;
    } catch (error) {
      texture.destroy();
      throw error;
    }
  }

  destroy(): void {
    this.stopped = true;
    this.texture?.destroy();
    if (this.handle) {
      this.accounting.destroyed(this.handle);
    }
    this.texture = undefined;
    this.textureView = undefined;
    this.handle = undefined;
  }
}
