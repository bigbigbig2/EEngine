import { recordNativeFact } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";

/** Lattice position (x + 4y) refreshed at step k of a 4x4 interleave. */
const BAYER_4X4_ORDER = [0, 10, 2, 8, 5, 15, 7, 13, 1, 11, 3, 9, 4, 14, 6, 12] as const;
/** Lattice position (x + 8y) refreshed at step k of an 8x8 interleave. */
const BAYER_8X8_ORDER = [0, 36, 4, 32, 18, 54, 22, 50, 2, 38, 6, 34, 16, 52, 20, 48, 9, 45, 13, 41, 27, 63, 31, 59, 11, 47, 15, 43, 25, 61, 29, 57, 1, 37, 5, 33, 19, 55, 23, 51, 3, 39, 7, 35, 17, 53, 21, 49, 8, 44, 12, 40, 26, 62, 30, 58, 10, 46, 14, 42, 24, 60, 28, 56] as const;

/** View-local optical history. Roles advance only on a submitted command. */
export class CloudTemporal {
  private textures: GPUTexture[] = [];
  private camera: GPUBuffer | null = null;
  private ages: GPUTexture[] = [];
  private read = 0;
  private valid = false;
  private key = "";
  private time = 0;
  private phase = 0;
  /** Submitted-frame counter; the refreshed phase is derived from it. */
  private step = 0;
  private pending = false;
  constructor(private readonly device: GPUDevice) {}
  async prepare(): Promise<void> {}
  allocate(width: number, height: number, cameraBytes: number): void {
    if (this.textures.length) return;
    for (let i = 0; i < 4; i++) {
      this.textures.push(
        this.device.createTexture({
          label: "Cloud/optical history role",
          size: [width, height],
          format: "rgba16float",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
        }),
      );
    }
    this.ages = [0, 1].map(() =>
      this.device.createTexture({
        label: "Cloud/history age",
        size: [width, height],
        format: "r32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      }),
    );
    this.camera = this.device.createBuffer({
      size: cameraBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  get output(): readonly [GPUTexture, GPUTexture] {
    return [this.textures[(1 - this.read) * 2]!, this.textures[(1 - this.read) * 2 + 1]!];
  }
  /** stride 2: 2x2 phases in the original order; stride 4: 4x4 phases in
   * Bayer order so consecutive refreshes stay spatially spread. */
  begin(command: GPUCommandContext, camera: GPUBuffer, time: number, key: string, reset: boolean, stride = 2) {
    this.phase =
      stride === 8 ? BAYER_8X8_ORDER[this.step % 64]! : stride === 4 ? BAYER_4X4_ORDER[this.step % 16]! : this.step % 4;
    if (this.pending) throw new Error("Cloud history already staged");
    const valid = this.valid && !reset && key === this.key && time >= this.time && time - this.time <= 0.5;
    const resetMask =
      Number(!this.valid) |
      (Number(reset) << 1) |
      (Number(key !== this.key) << 2) |
      (Number(time < this.time) << 3) |
      (Number(time - this.time > 0.5) << 4);
    recordNativeFact(command.gpu_encoder, "weather.historyValid", Number(valid));
    recordNativeFact(command.gpu_encoder, "weather.historyResetMask", resetMask);
    recordNativeFact(command.gpu_encoder, "weather.time", time);
    const settings = command.allocateTransientBufferAndLoad(
      // x: 0 = no history, else 1 + refresh cycle (drives the march jitter sequence).
      new Float32Array([valid ? 1 + (Math.floor(this.step / (stride * stride)) % 4096) : 0, time - this.time, this.phase, stride]).buffer,
      GPUBufferUsage.UNIFORM,
    );
    const previous = [this.textures[this.read * 2]!, this.textures[this.read * 2 + 1]!] as const;
    const output = this.output;
    this.pending = true;

    command.observeSubmission({
      submitted: () => {
        this.read = 1 - this.read;
        this.valid = true;
        this.key = key;
        this.time = time;
        this.step = (this.step + 1) % 65536;
        this.pending = false;
      },
      aborted: () => {
        this.pending = false;
      },
      failed: () => {
        this.valid = false;
        this.pending = false;
      },
    });
    return {
      previous,
      output,
      settings,
      camera: this.camera!,
      previousAge: this.ages[this.read]!,
      outputAge: this.ages[1 - this.read]!,
    };
  }
  finish(command: GPUCommandContext, camera: GPUBuffer): void {
    command.gpu_encoder.copyBufferToBuffer(camera, 0, this.camera!, 0, camera.size);
  }
  release(done: Promise<unknown>): void {
    const textures = [...this.textures.splice(0), ...this.ages.splice(0)];
    const camera = this.camera;
    this.camera = null;
    this.valid = false;
    this.phase = 0;
    this.step = 0;
    void done.then(
      () => {
        textures.forEach((t) => t.destroy());
        camera?.destroy();
      },
      () => {
        textures.forEach((t) => t.destroy());
        camera?.destroy();
      },
    );
  }
  destroy(): void {
    this.release(Promise.resolve());
  }
}
