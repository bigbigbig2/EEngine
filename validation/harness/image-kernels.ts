import { BUILTIN_MIT_IMAGE_KERNELS, type ImageKernelSource } from "../../engine/src/gpu/ImageTextureTranscoder.ts";

/** Built-in MIT GPU BC7/BC5/BC4 kernels (Microsoft DirectXTex + Godot Betsy). */
export async function validationImageKernels(): Promise<ImageKernelSource> {
  return BUILTIN_MIT_IMAGE_KERNELS;
}
