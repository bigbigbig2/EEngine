import type { ImageKernelSource } from "../../engine/src/assets.ts";

/** Built-in MIT GPU BC7/BC5/BC4 kernels (Microsoft DirectXTex + Godot Betsy). */
export async function exampleImageKernels(): Promise<ImageKernelSource> {
  return {
    revision: "mit-directxtex-betsy-v1",
    scope: "builtin-mit"
  };
}
