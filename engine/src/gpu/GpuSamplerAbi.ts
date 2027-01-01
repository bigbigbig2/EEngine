import type { Texture } from "../texture/Texture.js";

/** Physical texture sampling word shared by resident and Native material paths. */
export const GPU_SAMPLER_ADDRESS_MODE = Object.freeze({
  Clamp: 0,
  Repeat: 1,
  MirrorRepeat: 2
});

export const GPU_SAMPLER_CLASS = Object.freeze({
  AddressUBits: 0,
  AddressVBits: 2,
  AddressMask: 0x3,
  LinearBit: 1 << 4,
  MipShift: 5,
  MipMask: 0xe0,
  FullMipCode: 7,
  Fallback: (1 << 4) | (1 << 2) | 1
});

export function encodeSamplerClass(
  texture: Texture | null,
  residentMipRange?: readonly [number, number]
): {
  readonly value: number;
  readonly fallback: boolean;
} {
  if (texture === null) {
    return { value: GPU_SAMPLER_CLASS.Fallback, fallback: false };
  }
  const u = addressMode(texture.wrapS);
  const v = addressMode(texture.wrapT);
  const nearest = texture.magFilter === 0 && texture.minFilter === 0;
  const linear = texture.magFilter === 1 && texture.minFilter === 1;
  const fallback = u === null || v === null || (!nearest && !linear);
  if (fallback) {
    return { value: GPU_SAMPLER_CLASS.Fallback, fallback: true };
  }
  return {
    value:
      u |
      (v << GPU_SAMPLER_CLASS.AddressVBits) |
      (linear ? GPU_SAMPLER_CLASS.LinearBit : 0) |
      (mipClampCode(texture, residentMipRange) << GPU_SAMPLER_CLASS.MipShift),
    fallback: false
  };
}

function mipClampCode(texture: Texture | null, residentMipRange?: readonly [number, number]): number {
  if (texture === null || residentMipRange === undefined) return GPU_SAMPLER_CLASS.FullMipCode;
  const asset = texture.image_source;
  if (asset === undefined) return GPU_SAMPLER_CLASS.FullMipCode;
  const maxMip = asset.directory.mipCount - 1;
  const availableMip = residentMipRange[0];
  if (!Number.isInteger(availableMip) || availableMip <= 0)
    return GPU_SAMPLER_CLASS.FullMipCode;
  // Codes 0..6 carry the actual minimum available mip. Code 7 is reserved
  // for a complete chain, keeping the ABI valid for every supported texture
  // dimension instead of deriving a value from maxMip.
  return availableMip <= 6 && availableMip <= maxMip
    ? availableMip
    : GPU_SAMPLER_CLASS.FullMipCode;
}

function addressMode(value: number): number | null {
  if (value === 0) return GPU_SAMPLER_ADDRESS_MODE.Clamp;
  if (value === 1) return GPU_SAMPLER_ADDRESS_MODE.Repeat;
  if (value === 2) return GPU_SAMPLER_ADDRESS_MODE.MirrorRepeat;
  return null;
}
