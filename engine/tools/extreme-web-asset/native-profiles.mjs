export const qualityAnchors = Object.freeze({ high: 80, extreme: 50 });
export const bcPageAnchors = Object.freeze({
  high: Object.freeze({ uber: 4, lambda: 0.75, lookbackBytes: 64, zstdLevel: 9 }),
  extreme: Object.freeze({ uber: 4, lambda: 0.5, lookbackBytes: 128, zstdLevel: 9 })
});

export function bcPageProfile(quality, profile = "ship") {
  const base = bcPageAnchors[quality];
  if (!base) {
    throw new RangeError(`Unsupported virtual BC page quality tier: ${quality}`);
  }
  if (profile === "dev") {
    return Object.freeze({ uber: 1, lambda: 0, lookbackBytes: 0, zstdLevel: 3 });
  }
  if (profile === "ship") {
    return base;
  }
  throw new RangeError(`Unsupported cook profile: ${profile}`);
}

export function avifSpeedForProfile(profile = "ship") {
  if (profile === "dev") return 8;
  if (profile === "ship") return 6;
  throw new RangeError(`Unsupported cook profile: ${profile}`);
}

/** E0 native baseline arguments; input is already canonical, not an arbitrary source image. */
export function nativeAvifArguments(semantic, quality, speed = 6) {
  if (!Number.isInteger(quality) || quality < 0 || quality > 100) {
    throw new RangeError("AVIF quality must be an integer in 0..100");
  }
  if (![2, 4, 6, 8].includes(speed)) {
    throw new RangeError("Only the selected AVIF speed tiers (2, 4, 6, 8) are admitted");
  }
  const common = [
    "-q",
    String(quality),
    "-s",
    String(speed),
    "-c",
    "aom",
    "-d",
    "10",
    "--range",
    "full",
    "--ignore-exif",
    "--ignore-xmp",
    "--ignore-icc"
  ];
  if (semantic === "color-rgb" || semantic === "color-rgba") {
    return [
      ...common,
      "-a",
      "tune=iq",
      "--yuv",
      "444",
      "--cicp",
      "1/13/6",
      ...(semantic === "color-rgba" ? ["--qalpha", String(quality)] : [])
    ];
  }
  if (
    semantic === "normal-xy" ||
    semantic === "data-rg" ||
    semantic === "data-rgb" ||
    semantic === "data-rgba" ||
    semantic === "moment-xyz"
  ) {
    return [
      ...common,
      "-a",
      "tune=ssim",
      "--yuv",
      "444",
      "--cicp",
      "1/8/0",
      ...(semantic === "data-rgba" ? ["--qalpha", String(quality)] : [])
    ];
  }
  if (semantic === "scalar-r") {
    return [...common, "-a", "tune=ssim", "--yuv", "400", "--cicp", "1/8/6"];
  }
  throw new Error(`Unsupported native LDR AVIF semantic: ${semantic}`);
}
