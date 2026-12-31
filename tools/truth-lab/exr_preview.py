"""Write sRGB PNG previews (fixed exposure, clamp, no tonemap curve) of truth-lab EXR passes.

Usage: python exr_preview.py <cycles.exr> <exposure>
Writes combined.png, diffuse_direct.png, diffuse_indirect.png, glossy.png next to the EXR.
"""
import os
import sys

import cv2
import numpy as np
import OpenEXR


def load(path):
    f = OpenEXR.File(path)
    out = {}
    for part in f.parts:
        for name, ch in part.channels.items():
            out[name.replace("ViewLayer.", "")] = np.asarray(ch.pixels, dtype=np.float32)
    return out


def srgb(x):
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.power(x, 1.0 / 2.4) - 0.055)


def save(path, rgb, exposure):
    img = (srgb(rgb[..., :3] * exposure) * 255.0 + 0.5).astype(np.uint8)
    cv2.imwrite(path, cv2.cvtColor(img, cv2.COLOR_RGB2BGR))


def main():
    path = sys.argv[1]
    exposure = float(sys.argv[2]) if len(sys.argv) > 2 else 1.0
    L = load(path)
    d = os.path.dirname(path)
    save(os.path.join(d, "combined.png"), L["Combined"], exposure)
    dc = L["Diffuse Color"]
    save(os.path.join(d, "diffuse_direct.png"), L["Diffuse Direct"] * dc, exposure)
    save(os.path.join(d, "diffuse_indirect.png"), L["Diffuse Indirect"] * dc, exposure)
    gc = L["Glossy Color"]
    save(os.path.join(d, "glossy.png"), (L["Glossy Direct"] + L["Glossy Indirect"]) * gc, exposure)
    print("previews written", d)


main()
