import { recordNativeFact } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";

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
        format: "r8uint",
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
  begin(command: GPUCommandContext, camera: GPUBuffer, time: number, key: string, reset: boolean) {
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
      new Float32Array([Number(valid), time - this.time, this.phase, 0]).buffer,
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
        this.phase = (this.phase + 1) % 4;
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
