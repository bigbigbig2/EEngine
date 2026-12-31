"""Read a truth-lab Cycles multilayer EXR and print per-pass statistics over a pixel window.

Usage: python exr_stats.py <cycles.exr> [x0 y0 x1 y1]
"""
import sys

import numpy as np
import OpenEXR


def load_layers(path):
    f = OpenEXR.File(path)
    out = {}
    for part in f.parts:
        for name, ch in part.channels.items():
            out[name] = np.asarray(ch.pixels, dtype=np.float32)
    return out


def main():
    path = sys.argv[1]
    layers = load_layers(path)
    win = [int(v) for v in sys.argv[2:6]] if len(sys.argv) >= 6 else None
    for name in sorted(layers):
        a = layers[name]
        if win:
            x0, y0, x1, y1 = win
            a = a[y0:y1, x0:x1]
        if a.ndim == 3:
            m = a.reshape(-1, a.shape[-1]).mean(axis=0)
            print(f"{name:40s} mean={np.array2string(m, precision=5)} shape={layers[name].shape}")
        else:
            print(f"{name:40s} mean={a.mean():.5f} shape={layers[name].shape}")


main()
