#!/usr/bin/env python3
"""
Light-unit calibration for the T1 Cycles oracle.

Renders one white Lambert plane (albedo 1, no specular) under each local light type the exporter maps, reads
the Diffuse Direct pass (= irradiance / pi for Lambert) and compares it with the engine's formulas:
  point / spot : E = I * att * cos / r^2         (DirectLightingReference: 1 / d^2, spot smoothstep(coneCos, penumbraCos))
  rect         : E = L * integral(cos cos' / r^2 dA), L = Phi / (pi * A)   (LightDatabase.packRectAreaLightRecord)
Writes {"scale": {...}, "checks": [...]} where scale = engine / Cycles (multiply Blender energy by it) and a
spot falloff profile; render.py --calibration applies the scales.
Usage: blender -b --factory-startup --python calibrate.py -- --out calibration.json
"""
import argparse
import json
import math
import os
import sys

import bpy
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import render as cyc  # noqa: E402

RES = 257
HALF = 4.0  # plane / ortho half extent (m)
D = 2.0     # light height above the plane (m)


def args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True)
    p.add_argument("--samples", type=int, default=2048)
    return p.parse_args(argv)


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    cyc.setup_device(scene, False)
    cyc.configure(scene, RES, RES, ARGS.samples, 0, False, False)
    scene.cycles.adaptive_threshold = 0.001
    cyc.set_world(scene, [0, 0, 0])
    me = bpy.data.meshes.new("plane")
    me.from_pydata([(-HALF, -HALF, 0), (HALF, -HALF, 0), (HALF, HALF, 0), (-HALF, HALF, 0)], [], [(0, 1, 2, 3)])
    mat = bpy.data.materials.new("white")
    mat.use_nodes = True
    b = mat.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (1, 1, 1, 1)
    b.inputs["Roughness"].default_value = 1.0
    b.inputs["Specular IOR Level"].default_value = 0.0
    me.materials.append(mat)
    ob = bpy.data.objects.new("plane", me)
    bpy.context.collection.objects.link(ob)
    cam = bpy.data.cameras.new("cam")
    cam.type = "ORTHO"
    cam.ortho_scale = 2 * HALF
    co = bpy.data.objects.new("cam", cam)
    co.location = (0, 0, 10)
    bpy.context.collection.objects.link(co)
    scene.camera = co
    return scene


def diff_dir(scene, tag):
    out = os.path.join(os.path.dirname(os.path.abspath(ARGS.out)), f"_cal_{tag}")
    os.makedirs(out, exist_ok=True)
    _, planes = cyc.render_passes(scene, out, "", {"diffDir": ("Diffuse Direct", 3)})
    a = np.fromfile(os.path.join(out, planes["diffDir"]["file"]), dtype="<f4").reshape(RES, RES, 3)
    return a.mean(axis=2)


def px_to_world(i):
    return (i + 0.5) / RES * 2 * HALF - HALF


def center(a):
    c = RES // 2
    return float(a[c - 1:c + 2, c - 1:c + 2].mean())


def rect_irradiance(L, w, h, d, n=400):
    xs = (np.arange(n) + 0.5) / n * w - w / 2
    ys = (np.arange(n) + 0.5) / n * h - h / 2
    X, Y = np.meshgrid(xs, ys)
    r2 = X * X + Y * Y + d * d
    return float(L * np.sum(d * d / (r2 * r2)) * (w / n) * (h / n))


def main():
    checks, scale = [], {}
    # point: I = 1 W/sr (white), height D
    scene = reset()
    cyc.add_point({"name": "p", "position": [0, D, 0], "color": [1, 1, 1], "intensity": 1.0, "radius": 0.0, "castsShadow": True})
    a = diff_dir(scene, "point")
    expect = 1.0 / (math.pi * D * D)
    got = center(a)
    scale["point"] = expect / got
    checks.append({"light": "point", "expectedDiffDir": expect, "cyclesDiffDir": got, "scale": scale["point"]})

    # spot: same intensity, aimed down, angle 35 deg, penumbra 0.4 -> centre + falloff profile
    scene = reset()
    angle, pen = math.radians(35), 0.4
    cyc.add_spot({"name": "s", "position": [0, D, 0], "forward": [0, -1, 0], "color": [1, 1, 1], "intensity": 1.0,
                  "angle": angle, "penumbra": pen, "radius": 0.0, "castsShadow": True})
    a = diff_dir(scene, "spot")
    got = center(a)
    scale["spot"] = expect / got
    cone, penc = math.cos(angle), math.cos(angle * (1 - pen))
    prof = []
    row = a[RES // 2]
    for i in range(RES // 2, RES, 4):
        x = px_to_world(i)
        r2 = x * x + D * D
        cosa = D / math.sqrt(r2)
        t = 0.0 if cone == penc else min(1.0, max(0.0, (cosa - cone) / (penc - cone)))
        att = t * t * (3 - 2 * t)
        e = att * cosa / r2 / math.pi
        prof.append({"x": round(x, 3), "angleDeg": round(math.degrees(math.acos(cosa)), 2), "engine": e, "cycles": float(row[i]) * scale["spot"]})
    checks.append({"light": "spot", "expectedDiffDir": expect, "cyclesDiffDir": got, "scale": scale["spot"], "profile": prof})

    # rect: Phi = 10 W, 1 x 0.5 m, facing down, height D -> L = Phi / (pi A)
    scene = reset()
    w, h, phi = 1.0, 0.5, 10.0
    cyc.add_rect({"name": "r", "position": [0, D, 0], "normal": [0, -1, 0], "right": [1, 0, 0], "width": w, "height": h,
                  "twoSided": False, "color": [1, 1, 1], "intensity": phi, "castsShadow": True})
    a = diff_dir(scene, "rect")
    L = phi / (math.pi * w * h)
    expect_r = rect_irradiance(L, w, h, D) / math.pi
    got = center(a)
    scale["rect"] = expect_r / got
    checks.append({"light": "rect", "expectedDiffDir": expect_r, "cyclesDiffDir": got, "scale": scale["rect"]})

    res = {"protocol": "eengine-t1-light-calibration-v1", "blenderVersion": bpy.app.version_string, "samples": ARGS.samples,
           "scale": scale, "checks": checks}
    with open(ARGS.out, "w", encoding="utf-8") as f:
        json.dump(res, f, indent=2)
    print("[calibrate]", json.dumps(scale), flush=True)


ARGS = args()
if __name__ == "__main__":
    main()
