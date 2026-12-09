#!/usr/bin/env python3
"""
EEVEE comparison render (reference line, NOT a truth).

Builds the scene with the SAME functions as the T1 Cycles generator (render.py): identical meshes, materials,
sun, point lights, constant environment and camera, from the scene description exported from the live page.
Only the light transport differs: EEVEE (rasterisation + screen-space ray tracing + light probes).
Output: eevee.combined.f32 (linear radiance, rows top-to-bottom, RGB) + meta.json in --out.

Usage: blender -b --factory-startup --python render_eevee.py -- --desc scene.json --geom scene.bin --out DIR
       [--samples 64] [--no-probe]
"""
import argparse
import json
import os
import sys
import time

import bpy

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import render as cyc  # noqa: E402  (same scene builders as the Cycles truth)


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--desc", required=True)
    p.add_argument("--geom", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--samples", type=int, default=64)
    p.add_argument("--no-probe", action="store_true")
    return p.parse_args(argv)


def try_set(obj, name, value, applied):
    try:
        if hasattr(obj, name):
            setattr(obj, name, value)
            applied[name] = value if not hasattr(value, "__len__") or isinstance(value, str) else list(value)
    except Exception as e:  # property shapes differ between Blender versions; record, do not fail
        applied[name] = f"rejected: {e}"


def configure_eevee(scene, width, height, samples):
    engine = None
    for candidate in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        try:
            scene.render.engine = candidate
            engine = candidate
            break
        except Exception:
            continue
    if engine is None:
        raise RuntimeError("no EEVEE render engine available")
    ee = scene.eevee
    applied = {}
    # High-quality settings: this is EEVEE at its best, so the comparison is fair to it.
    try_set(ee, "taa_render_samples", samples, applied)
    try_set(ee, "use_raytracing", True, applied)
    try_set(ee, "ray_tracing_method", "SCREEN", applied)
    rto = getattr(ee, "ray_tracing_options", None)
    if rto is not None:
        try_set(rto, "resolution_scale", "1", applied)
        try_set(rto, "trace_max_roughness", 0.5, applied)
        try_set(rto, "use_denoise", True, applied)
    try_set(ee, "use_fast_gi", True, applied)
    try_set(ee, "fast_gi_method", "GLOBAL_ILLUMINATION", applied)
    try_set(ee, "fast_gi_resolution", "1", applied)
    try_set(ee, "fast_gi_step_count", 16, applied)
    try_set(ee, "use_shadows", True, applied)
    try_set(ee, "shadow_ray_count", 4, applied)
    try_set(ee, "shadow_step_count", 16, applied)
    try_set(ee, "shadow_resolution_scale", 1.0, applied)
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.exposure = 0.0
    return engine, applied


def add_volume_probe(desc, geom):
    """Irradiance volume over the scene bounds, baked so EEVEE gets indirect light beyond screen space."""
    import numpy as np
    lo = [1e9, 1e9, 1e9]
    hi = [-1e9, -1e9, -1e9]
    for m in desc["meshes"]:
        pos = np.frombuffer(geom, dtype="<f4", count=m["triangles"] * 9, offset=m["positionOffset"]).reshape(-1, 3)
        b = np.stack([pos[:, 0], -pos[:, 2], pos[:, 1]], axis=1)
        lo = np.minimum(lo, b.min(axis=0))
        hi = np.maximum(hi, b.max(axis=0))
    center = (np.asarray(lo) + np.asarray(hi)) * 0.5
    half = np.maximum((np.asarray(hi) - np.asarray(lo)) * 0.5, 0.5)
    probe_type = None
    for t in ("VOLUME", "GRID"):
        try:
            data = bpy.data.lightprobes.new("EEngineVolume", t)
            probe_type = t
            break
        except Exception:
            continue
    if probe_type is None:
        return {"status": "unavailable"}
    for name, value in (("resolution_x", 16), ("resolution_y", 16), ("resolution_z", 8)):
        if hasattr(data, name):
            setattr(data, name, value)
    for name, value in (("grid_resolution_x", 16), ("grid_resolution_y", 16), ("grid_resolution_z", 8)):
        if hasattr(data, name):
            setattr(data, name, value)
    ob = bpy.data.objects.new("EEngineVolume", data)
    ob.location = tuple(float(c) for c in center)
    ob.scale = tuple(float(h) for h in half)
    bpy.context.collection.objects.link(ob)
    t0 = time.time()
    try:
        for o in bpy.context.view_layer.objects:
            o.select_set(o is ob)
        bpy.context.view_layer.objects.active = ob
        bpy.ops.object.lightprobe_cache_bake(subset="ALL")
        return {"status": "baked", "type": probe_type, "seconds": round(time.time() - t0, 2)}
    except Exception as e:
        return {"status": f"bake failed: {e}", "type": probe_type}


def main():
    args = parse_args()
    out = os.path.abspath(args.out)
    os.makedirs(out, exist_ok=True)
    with open(args.desc, "r", encoding="utf-8") as f:
        desc = json.load(f)
    with open(args.geom, "rb") as f:
        geom = f.read()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    width, height = desc["camera"]["width"], desc["camera"]["height"]
    engine, applied = configure_eevee(scene, width, height, args.samples)
    scene_dir = os.path.dirname(os.path.abspath(args.desc))
    imgs = cyc.load_textures(desc, scene_dir)
    cyc.build_meshes(desc, geom, 1.0, imgs)
    cyc.set_world_from_desc(scene, desc, scene_dir)
    sun_ob, local = cyc.add_lights(desc)
    for ob in ([sun_ob] if sun_ob is not None else []) + list(local):
        if hasattr(ob.data, "use_shadow_jitter"):
            ob.data.use_shadow_jitter = True  # soft shadows from light size, like Cycles
    cam_info = cyc.setup_camera(scene, desc["camera"], width, height)
    probe = {"status": "skipped"} if args.no_probe else add_volume_probe(desc, geom)
    seconds, planes = cyc.render_passes(scene, out, "eevee.", {"combined": ("Image", 3)})
    if "combined" not in planes:
        raise RuntimeError("EEVEE render produced no combined plane")
    meta = {
        "protocol": "eengine-eevee-compare-v1",
        "blenderVersion": bpy.app.version_string,
        "engine": engine,
        "width": width, "height": height,
        "samples": args.samples,
        "settings": applied,
        "probe": probe,
        "renderSeconds": round(seconds, 2),
        "camera": cam_info,
        "planes": planes,
    }
    with open(os.path.join(out, "eevee.meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(f"[eevee] done engine={engine} probe={probe.get('status')} {seconds:.1f}s -> {out}", flush=True)


if __name__ == "__main__":
    main()
