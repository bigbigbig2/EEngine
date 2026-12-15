"""
Component-ledger Cycles stages for an existing T1 render directory (tools/diagnostics/component-ledger.mjs).

Reuses render.py's scene builders verbatim (imported as a module) and renders extra light-source-isolated stages
into <t1-dir>/components/, so the cached main / sun renders (whose cache key hashes render.py) stay valid.

Stage "local": world black, sun hidden, surface emission off, zero bounces -> direct light from local lights only
(point / spot / rect), split by Cycles into Diffuse / Glossy Direct x Color, like the "sun." stage of render.py.

  blender -b --factory-startup --python render_components.py -- --t1 <t1-dir> [--stage local] [--samples 64]
"""
import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import render as t1  # noqa: E402  (render.py guards main() behind __name__)
import bpy  # noqa: E402

LOCAL_PASSES = {
    "combined": ("Image", 3), "diffDir": ("Diffuse Direct", 3), "diffCol": ("Diffuse Color", 3),
    "glossDir": ("Glossy Direct", 3), "glossCol": ("Glossy Color", 3),
}


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--t1", required=True, help="T1 render directory (scene.json, scene.bin, meta.json)")
    p.add_argument("--stage", default="local", choices=["local"])
    p.add_argument("--samples", type=int, default=64)
    p.add_argument("--judge", action="store_true")
    p.add_argument("--calibration", default="")
    p.add_argument("--cpu", action="store_true")
    return p.parse_args(argv)


def main():
    args = parse_args()
    src = os.path.abspath(args.t1)
    with open(os.path.join(src, "meta.json"), "r", encoding="utf-8") as f:
        main_meta = json.load(f)
    with open(os.path.join(src, "scene.json"), "r", encoding="utf-8") as f:
        desc = json.load(f)
    with open(os.path.join(src, "scene.bin"), "rb") as f:
        geom = f.read()
    out = os.path.join(src, "components")
    os.makedirs(out, exist_ok=True)
    scales = t1.load_calibration(args.calibration)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    device = t1.setup_device(scene, args.cpu)
    width, height = desc["camera"]["width"], desc["camera"]["height"]
    glass = tuple(main_meta.get("glassMaterials", []))
    t1.configure(scene, width, height, args.samples, 0, False, False, bool(glass), judge=args.judge)
    imgs = t1.load_textures(desc, src)
    infos = t1.build_meshes(desc, geom, main_meta.get("contactAoDistance", 1.0), imgs, glass)
    bg = t1.set_world_from_desc(scene, desc, src)
    sun_ob, local = t1.add_lights(desc)
    t1.setup_camera(scene, desc["camera"], width, height)

    bg.inputs["Strength"].default_value = 0.0
    if sun_ob is not None:
        sun_ob.hide_render = True
    for info in infos:
        if info["emission"] and info["emission_socket"] is not None:
            info["emission_socket"].default_value = 0.0
    t0 = time.time()
    seconds, planes = t1.render_passes(scene, out, f"{args.stage}.", LOCAL_PASSES)
    meta = {
        "protocol": "eengine-t1-components-v1",
        "stage": args.stage,
        "blenderVersion": bpy.app.version_string,
        "device": device,
        "width": width, "height": height,
        "samples": args.samples,
        "judge": bool(args.judge),
        "localLights": len(local),
        "lightScale": scales,
        "renderSeconds": round(seconds, 2),
        "wallSeconds": round(time.time() - t0, 2),
        "planes": planes,
        "definition": "world 0, sun hidden, emission 0, 0 bounces: direct light from local lights only",
    }
    with open(os.path.join(out, f"{args.stage}.meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(f"[t1-components] {args.stage} {seconds:.1f}s -> {out}", flush=True)


if __name__ == "__main__":
    main()
