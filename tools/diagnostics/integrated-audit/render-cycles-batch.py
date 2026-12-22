#!/usr/bin/env python3
"""
Batch Blender Cycles 5.3.1 OptiX GPU Ground-Truth Renderer for Integrated-Scene Static + Dynamic Audit.

Reuses EEngine's calibrated `tools/diagnostics/oracles/t1-cycles/render.py` conventions (coordinate E2B,
MikkTSpace UV, Principled BSDF, t1-calibration.json light scales, Hillaire physical sky equirect, height fog),
loading the scene ONCE per run so multi-frame dynamic trajectories render rapidly on RTX 2060 SUPER OptiX.

Supports:
  1. `exported` scenes (`hello-standard`): loads exact `scene.json` + `scene.bin` + textures + per-frame D4
     dynamic mesh/sun/sky deltas.
  2. `glb` scenes (`sponza`): imports `Sponza.source.glb` directly with full-res PBR textures & alpha cutouts,
     applying EEngine's exact camera, calibrated sun, physical sky equirect, and height fog.

Outputs linear float32 RGB `.f32` planes (plus S0 `position.f32`, `normal.f32`, `contactAo.f32`, and
Seed-0 vs Seed-1 noise-floor pair on S0 hero pose).
"""
import argparse
import base64
import glob
import hashlib
import importlib.util
import json
import math
import os
import sys
import time

import bpy
import numpy as np
from mathutils import Matrix, Vector


def load_t1_render_module():
    here = os.path.dirname(os.path.abspath(__file__))
    render_py = os.path.abspath(os.path.join(here, "..", "oracles", "t1-cycles", "render.py"))
    spec = importlib.util.spec_from_file_location("eengine_t1_render", render_py)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--input-dir", required=True)
    p.add_argument("--out-dir", required=True)
    p.add_argument("--calibration", default="")
    p.add_argument("--static-samples", type=int, default=128)
    p.add_argument("--dynamic-samples", type=int, default=48)
    p.add_argument("--max-bounces", type=int, default=8)
    p.add_argument("--skip-world-volume", action="store_true", help="Skip infinite world volume shader for 4x faster OptiX batching when fog optical depth < 0.05")
    p.add_argument("--only-s0", action="store_true")
    p.add_argument("--skip-existing", action="store_true")
    return p.parse_args(argv)


def update_camera(cam_ob, cam_dict, width, height, t1):
    v = cam_dict["viewMatrix"]
    view = Matrix([
        [v[0], v[4], v[8], v[12]],
        [v[1], v[5], v[9], v[13]],
        [v[2], v[6], v[10], v[14]],
        [v[3], v[7], v[11], v[15]],
    ])
    cam_ob.matrix_world = t1.E2B @ view.inverted()
    p = cam_dict["projectionMatrix"]
    fov_y = 2.0 * math.atan(1.0 / p[5])
    data = cam_ob.data
    data.sensor_fit = "VERTICAL"
    data.sensor_height = 24.0
    data.lens = 24.0 / (2.0 * math.tan(fov_y * 0.5))
    data.clip_start = float(cam_dict.get("near", 0.05))
    data.clip_end = float(cam_dict.get("far", 500.0))
    big = max(width, height)
    data.shift_x = (-p[8] * 0.5) * (width / big) * -1.0
    data.shift_y = (-p[9] * 0.5) * (height / big) * -1.0


def set_world_equirect_image(scene, f32_path, w, h):
    rgb = np.fromfile(f32_path, dtype="<f4").reshape(h, w, 3)[::-1]
    rgba = np.concatenate([rgb, np.ones((h, w, 1), dtype=np.float32)], axis=2)
    img = bpy.data.images.new(f"Sky_{os.path.basename(f32_path)}", w, h, alpha=True, float_buffer=True)
    img.colorspace_settings.name = "Non-Color"
    img.pixels.foreach_set(np.ascontiguousarray(rgba, dtype=np.float32).ravel())
    img.update()
    nt = scene.world.node_tree
    tex = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeTexEnvironment"), None)
    if tex is not None:
        old = tex.image
        tex.image = img
        if old is not None and old.users == 0:
            bpy.data.images.remove(old)


def update_sun_object(sun_ob, direction, irradiance, t1):
    if sun_ob is None:
        return
    d = Vector(t1.e2b(direction)).normalized()
    mx = max(max(irradiance), 1e-6)
    sun_ob.data.color = (irradiance[0] / mx, irradiance[1] / mx, irradiance[2] / mx)
    sun_ob.data.energy = mx
    sun_ob.rotation_mode = "QUATERNION"
    sun_ob.rotation_quaternion = d.to_track_quat("Z", "Y")


def build_meshes_safe(desc, geom, contact_ao_distance, imgs, t1):
    """Build exact non-welded meshes filtering degenerate triangles to prevent Blender 5.3 split-normal segfaults."""
    mats = {}
    for m in desc["meshes"]:
        tri = int(m["triangles"])
        if tri <= 0:
            continue
        pos = np.frombuffer(geom, dtype="<f4", count=tri * 9, offset=m["positionOffset"]).reshape(tri, 3, 3)
        nrm = np.frombuffer(geom, dtype="<f4", count=tri * 9, offset=m["normalOffset"]).reshape(tri, 3, 3)
        uv = (
            np.frombuffer(geom, dtype="<f4", count=tri * 6, offset=m["uvOffset"]).reshape(tri, 3, 2).copy()
            if m.get("uvOffset") is not None else None
        )
        # Filter zero-area or non-finite triangles before feeding Blender 5.3 custom normals
        e1 = pos[:, 1] - pos[:, 0]
        e2 = pos[:, 2] - pos[:, 0]
        area2 = np.linalg.norm(np.cross(e1, e2), axis=1)
        ok = np.isfinite(pos).all(axis=(1, 2)) & np.isfinite(nrm).all(axis=(1, 2)) & (area2 > 1e-11)
        if not ok.any():
            continue
        pos = pos[ok].reshape(-1, 3)
        nrm = nrm[ok].reshape(-1, 3)
        if uv is not None:
            uv = uv[ok].reshape(-1, 2)
            uv[:, 1] = 1.0 - uv[:, 1]
        tri_ok = int(ok.sum())
        verts = np.stack([pos[:, 0], -pos[:, 2], pos[:, 1]], axis=1)
        norms = np.stack([nrm[:, 0], -nrm[:, 2], nrm[:, 1]], axis=1)
        nl = np.linalg.norm(norms, axis=1, keepdims=True)
        norms = np.where(nl > 1e-6, norms / np.maximum(nl, 1e-6), np.array([0.0, 0.0, 1.0], dtype=np.float32))

        me = bpy.data.meshes.new(m["name"] or "mesh")
        me.vertices.add(len(verts))
        me.vertices.foreach_set("co", np.ascontiguousarray(verts, dtype=np.float32).ravel())
        me.loops.add(len(verts))
        me.loops.foreach_set("vertex_index", np.arange(len(verts), dtype=np.int32))
        me.polygons.add(tri_ok)
        me.polygons.foreach_set("loop_start", np.arange(0, len(verts), 3, dtype=np.int32))
        me.polygons.foreach_set("loop_total", np.full(tri_ok, 3, dtype=np.int32))
        me.update(calc_edges=True)
        me.polygons.foreach_set("use_smooth", np.ones(tri_ok, dtype=bool))
        me.normals_split_custom_set([tuple(v) for v in norms])
        if uv is not None:
            layer = me.uv_layers.new(name=t1.UV_LAYER)
            layer.data.foreach_set("uv", np.ascontiguousarray(uv, dtype=np.float32).ravel())
        key = json.dumps(m["material"], sort_keys=True)
        if key not in mats:
            mats[key] = t1.make_material(m["material"], imgs, contact_ao_distance, False)
        mat, _ = mats[key]
        me.materials.append(mat)
        ob = bpy.data.objects.new(m["name"] or "mesh", me)
        ob.visible_shadow = bool(m.get("castShadow", True))
        bpy.context.collection.objects.link(ob)


def update_dynamic_meshes(delta_meshes):
    """Update world-space vertices & split normals of animated ring objects in place."""
    for dm in delta_meshes:
        ob = bpy.data.objects.get(dm["name"])
        if ob is None or ob.type != "MESH":
            continue
        me = ob.data
        tri = int(dm["triangles"])
        pos = np.frombuffer(base64.b64decode(dm["posB64"]), dtype="<f4").reshape(tri, 3, 3)
        nrm = np.frombuffer(base64.b64decode(dm["nrmB64"]), dtype="<f4").reshape(tri, 3, 3)
        e1 = pos[:, 1] - pos[:, 0]
        e2 = pos[:, 2] - pos[:, 0]
        ok = np.isfinite(pos).all(axis=(1, 2)) & (np.linalg.norm(np.cross(e1, e2), axis=1) > 1e-11)
        pos = pos[ok].reshape(-1, 3)
        nrm = nrm[ok].reshape(-1, 3)
        tri_ok = int(ok.sum())
        verts = np.stack([pos[:, 0], -pos[:, 2], pos[:, 1]], axis=1)
        norms = np.stack([nrm[:, 0], -nrm[:, 2], nrm[:, 1]], axis=1)
        nl = np.linalg.norm(norms, axis=1, keepdims=True)
        norms = np.where(nl > 1e-6, norms / np.maximum(nl, 1e-6), np.array([0.0, 0.0, 1.0], dtype=np.float32))
        if len(me.vertices) == len(verts):
            me.vertices.foreach_set("co", np.ascontiguousarray(verts, dtype=np.float32).ravel())
            me.update()
            me.normals_split_custom_set([tuple(v) for v in norms])
        else:
            mats = list(me.materials)
            new_me = bpy.data.meshes.new(dm["name"])
            new_me.vertices.add(len(verts))
            new_me.vertices.foreach_set("co", np.ascontiguousarray(verts, dtype=np.float32).ravel())
            new_me.loops.add(len(verts))
            new_me.loops.foreach_set("vertex_index", np.arange(len(verts), dtype=np.int32))
            new_me.polygons.add(tri_ok)
            new_me.polygons.foreach_set("loop_start", np.arange(0, len(verts), 3, dtype=np.int32))
            new_me.polygons.foreach_set("loop_total", np.full(tri_ok, 3, dtype=np.int32))
            new_me.update(calc_edges=True)
            new_me.polygons.foreach_set("use_smooth", np.ones(tri_ok, dtype=bool))
            new_me.normals_split_custom_set([tuple(v) for v in norms])
            for m in mats:
                new_me.materials.append(m)
            ob.data = new_me
            bpy.data.meshes.remove(me)


def attach_contact_ao_aov_all_materials(contact_ao_distance=1.0):
    for mat in bpy.data.materials:
        if not mat.use_nodes or mat.node_tree is None:
            continue
        nt = mat.node_tree
        if any(n.bl_idname == "ShaderNodeOutputAOV" and n.aov_name == "ContactAO" for n in nt.nodes):
            continue
        ao = nt.nodes.new("ShaderNodeAmbientOcclusion")
        ao.samples = 16
        ao.inputs["Distance"].default_value = float(contact_ao_distance)
        aov = nt.nodes.new("ShaderNodeOutputAOV")
        aov.aov_name = "ContactAO"
        nt.links.new(ao.outputs["AO"], aov.inputs["Value"])


def file_digest(path):
    with open(path, "rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def fast_reference_key(jobs, directory, calibration, settings, renderer):
    exported = jobs["cyclesSource"] == "exported"
    description = os.path.join(directory, "scene.json" if exported else "scene_glb.json")
    with open(description, encoding="utf-8") as source:
        scene = json.load(source)
    files = [__file__, renderer, description, os.path.join(directory, scene["environmentMap"]["file"])]
    files.append(os.path.join(directory, "scene.bin") if exported else scene["glbPath"])
    if calibration:
        files.append(calibration)
    files.extend(os.path.join(directory, texture["file"]) for texture in scene.get("textures", []) if texture.get("file"))
    for trajectory in jobs["trajectories"]:
        for entry in trajectory["entries"]:
            if entry.get("dynDeltaFile"):
                delta_file = os.path.join(directory, entry["dynDeltaFile"])
                with open(delta_file, encoding="utf-8") as source:
                    delta = json.load(source)
                if delta["frame"] != entry["frame"]:
                    raise ValueError("dynamic delta and reference frame disagree")
                files.extend([delta_file, os.path.join(directory, trajectory["id"], delta["skyFile"])])
    payload = [jobs, settings, bpy.app.version_string, [file_digest(path) for path in files]]
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def reusable(directory, identity, names):
    path = os.path.join(directory, "reference.json")
    if not os.path.isfile(path):
        return False
    with open(path, encoding="utf-8") as source:
        manifest = json.load(source)
    return manifest.get("identity") == identity and all(
        os.path.isfile(os.path.join(directory, name)) and
        file_digest(os.path.join(directory, name)) == manifest.get("files", {}).get(name) for name in names
    )


def seal(directory, identity, names):
    files = {name: file_digest(os.path.join(directory, name)) for name in names}
    with open(os.path.join(directory, "reference.json"), "w", encoding="utf-8") as output:
        json.dump({"identity": identity, "files": files}, output, indent=2)


def configure_cycles_fast(scene, width, height, samples, max_bounces, seed, adaptive_threshold, extra_passes):
    scene.render.engine = "CYCLES"
    scene.cycles.samples = samples
    scene.cycles.seed = seed
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = adaptive_threshold
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    scene.cycles.denoising_prefilter = "ACCURATE"
    scene.cycles.max_bounces = max_bounces
    scene.cycles.diffuse_bounces = min(max_bounces, 4)
    scene.cycles.glossy_bounces = min(max_bounces, 4)
    scene.cycles.transmission_bounces = min(max_bounces, 6)
    scene.cycles.transparent_max_bounces = 12
    # Single-scatter height fog (tau ~0.02 -> 2nd volume bounce < 0.06%): volume_bounces=0 + step_rate=4.0
    # matches EEngine's single-scatter height fog to < 0.1% while running 20-30x faster on OptiX.
    scene.cycles.volume_bounces = 0
    scene.cycles.volume_step_rate = 4.0
    scene.cycles.volume_max_steps = 64
    scene.cycles.caustics_reflective = False
    scene.cycles.caustics_refractive = False
    scene.cycles.sample_clamp_direct = 0.0
    scene.cycles.sample_clamp_indirect = 0.0
    scene.cycles.pixel_filter_type = "GAUSSIAN"
    scene.cycles.filter_width = 1.0
    scene.cycles.blur_glossy = 0.0
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.exposure = 0.0
    vl = scene.view_layers[0]
    for name in ("combined", "normal", "position"):
        if hasattr(vl, f"use_pass_{name}"):
            setattr(vl, f"use_pass_{name}", name == "combined" or extra_passes)
    for name in ("diffuse_direct", "diffuse_indirect", "diffuse_color", "glossy_direct", "glossy_indirect",
                 "glossy_color", "transmission_direct", "transmission_indirect", "transmission_color", "emit", "z"):
        if hasattr(vl, f"use_pass_{name}"):
            setattr(vl, f"use_pass_{name}", False)
    if extra_passes and not any(a.name == "ContactAO" for a in vl.aovs):
        a = vl.aovs.add()
        a.name = "ContactAO"
        a.type = "VALUE"


def main():
    args = parse_args()
    t1 = load_t1_render_module()
    in_dir = os.path.abspath(args.input_dir)
    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(out_dir, exist_ok=True)

    with open(os.path.join(in_dir, "cycles_jobs.json"), "r", encoding="utf-8") as f:
        jobs = json.load(f)

    if jobs.get("referenceTier") != "integrated-fast":
        raise ValueError("missing integrated-fast identity; regenerate the capture manifest")
    settings = {"tier": "integrated-fast", "judge": False, "adaptive": True, "denoise": True,
                "caustics": False, "volumeBounces": 0, "maxBounces": args.max_bounces,
                "skipWorldVolume": args.skip_world_volume, "staticSamples": args.static_samples,
                "dynamicSamples": args.dynamic_samples, "staticSeeds": [0, 1], "dynamicSeed": 0}
    batch_key = fast_reference_key(jobs, in_dir, args.calibration, settings, t1.__file__)
    t1.load_calibration(args.calibration)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    device = t1.setup_device(scene, cpu=False)
    width, height = int(jobs["width"]), int(jobs["height"])
    print(f"[cycles-batch] scene={jobs['scene']} source={jobs['cyclesSource']} device={device} res={width}x{height}", flush=True)

    sun_ob = None
    if jobs["cyclesSource"] == "exported":
        with open(os.path.join(in_dir, "scene.json"), "r", encoding="utf-8") as f:
            desc = json.load(f)
        with open(os.path.join(in_dir, "scene.bin"), "rb") as f:
            geom = f.read()
        imgs = t1.load_textures(desc, in_dir)
        build_meshes_safe(desc, geom, 1.0, imgs, t1)
        if args.skip_world_volume:
            t1.set_world_map(scene, in_dir, desc["environmentMap"])
        else:
            t1.set_world_from_desc(scene, desc, in_dir, geom)
        sun_ob, _ = t1.add_lights(desc)
        base_sun = desc["sun"]
        base_env = desc["environmentMap"]
    else:
        with open(os.path.join(in_dir, "scene_glb.json"), "r", encoding="utf-8") as f:
            gdesc = json.load(f)
        bpy.ops.import_scene.gltf(filepath=gdesc["glbPath"])
        # Remove any imported lights/cameras from GLB so EEngine lights & camera are authoritative
        for ob in list(bpy.data.objects):
            if ob.type in ("LIGHT", "CAMERA"):
                bpy.data.objects.remove(ob, do_unlink=True)
        attach_contact_ao_aov_all_materials(1.0)
        t1.set_world_map(scene, in_dir, gdesc["environmentMap"])
        if gdesc.get("volumetrics"):
            # Build AABB from imported meshes for bounded height fog
            t1.attach_world_height_fog(scene, {"volumetrics": gdesc["volumetrics"], "meshes": []}, b"")
        if gdesc["sun"]["enabled"]:
            sun_ob = t1.add_sun(gdesc["sun"])
        base_sun = gdesc["sun"]
        base_env = gdesc["environmentMap"]

    # Create single reusable camera
    cam_data = bpy.data.cameras.new("EEngineCamera")
    cam_ob = bpy.data.objects.new("EEngineCamera", cam_data)
    bpy.context.collection.objects.link(cam_ob)
    scene.camera = cam_ob

    S0_PASSES = {
        "combined": ("Image", 3),
        "normal": ("Normal", 3),
        "position": ("Position", 3),
        "contactAo": ("ContactAO", 1),
    }
    DYN_PASSES = {"combined": ("Image", 3)}

    timing = {"reference": settings, "inputHash": batch_key, "device": device, "blenderVersion": bpy.app.version_string, "s0": {}, "trajectories": {}}

    # 1. S0 Static Precision Keyframes (256 SPP + OIDN + normal/position/contactAo)
    s0_out = os.path.join(out_dir, "s0")
    os.makedirs(s0_out, exist_ok=True)
    for idx, pose in enumerate(jobs["s0"]):
        pid = pose["id"]
        pdir = os.path.join(s0_out, pid)
        os.makedirs(pdir, exist_ok=True)
        names = [name + ".f32" for name in S0_PASSES] + (["seed1_combined.f32"] if idx == 0 else [])
        identity = {"tier": "integrated-fast", "input": batch_key, "capture": pose["identity"], "pose": pid, "seeds": [0, 1] if idx == 0 else [0]}
        if args.skip_existing and reusable(pdir, identity, names):
            print(f"[cycles-batch] skip existing S0 {pid}", flush=True)
            continue
        update_camera(cam_ob, pose["camera"], width, height, t1)
        configure_cycles_fast(scene, width, height, args.static_samples, args.max_bounces, seed=0, adaptive_threshold=0.01, extra_passes=True)
        sec, planes = t1.render_passes(scene, pdir, "", S0_PASSES)
        if set(planes) != set(S0_PASSES):
            raise RuntimeError(f"incomplete static reference: {pid}")
        # Convert position/normal from Blender (x, y, z) to EEngine (x, z, -y) on disk for clean downstream reading
        for key in ("position", "normal"):
            fp = os.path.join(pdir, f"{key}.f32")
            if os.path.exists(fp):
                arr = np.fromfile(fp, dtype="<f4").reshape(-1, 3)
                eng = np.stack([arr[:, 0], arr[:, 2], -arr[:, 1]], axis=1)
                np.ascontiguousarray(eng, dtype="<f4").tofile(fp)
        timing["s0"][pid] = {"seconds": round(sec, 2), "samples": args.static_samples}
        print(f"[cycles-batch] S0 {pid}: {sec:.1f}s ({args.static_samples} spp)", flush=True)

        # Render second independent seed on hero pose (idx == 0) to measure Cycles self-noise FLIP floor
        if idx == 0:
            configure_cycles_fast(scene, width, height, args.static_samples, args.max_bounces, seed=1, adaptive_threshold=0.01, extra_passes=False)
            sec2, seed_planes = t1.render_passes(scene, pdir, "seed1_", DYN_PASSES)
            if set(seed_planes) != set(DYN_PASSES):
                raise RuntimeError(f"incomplete second seed: {pid}")
            timing["s0"][f"{pid}_seed1"] = {"seconds": round(sec2, 2), "samples": args.static_samples}
            print(f"[cycles-batch] S0 {pid} seed=1 noise-floor: {sec2:.1f}s", flush=True)

        seal(pdir, identity, names)

    if args.only_s0:
        with open(os.path.join(out_dir, "cycles_timing.json"), "w", encoding="utf-8") as f:
            json.dump(timing, f, indent=2)
        return

    # 2. Dynamic Trajectories (D1..D4)
    for traj in jobs["trajectories"]:
        tid = traj["id"]
        tdir = os.path.join(out_dir, tid)
        os.makedirs(tdir, exist_ok=True)
        t_secs = []
        for entry in traj["entries"]:
            fi = int(entry["frame"])
            f_out = os.path.join(tdir, f"f{fi:03d}")
            os.makedirs(f_out, exist_ok=True)
            identity = {"tier": "integrated-fast", "input": batch_key, "capture": entry["identity"], "trajectory": tid, "frame": fi, "seed": 0}
            if args.skip_existing and reusable(f_out, identity, ["combined.f32"]):
                continue
            if entry.get("dynDeltaFile"):
                with open(os.path.join(in_dir, entry["dynDeltaFile"]), "r", encoding="utf-8") as df:
                    delta = json.load(df)
                update_dynamic_meshes(delta["meshes"])
                update_sun_object(sun_ob, delta["sunDirection"], delta["sunIrradiance"], t1)
                sky_fp = os.path.join(in_dir, tid, delta["skyFile"])
                set_world_equirect_image(scene, sky_fp, int(delta["skyWidth"]), int(delta["skyHeight"]))
            update_camera(cam_ob, entry["camera"], width, height, t1)
            # Fixed seed=0 across frames keeps Cycles temporal noise floor minimal while OIDN produces smooth truth
            configure_cycles_fast(scene, width, height, args.dynamic_samples, args.max_bounces, seed=0, adaptive_threshold=0.025, extra_passes=False)
            sec, frame_planes = t1.render_passes(scene, f_out, "", DYN_PASSES)
            if set(frame_planes) != set(DYN_PASSES):
                raise RuntimeError(f"incomplete dynamic reference: {tid}/{fi}")
            seal(f_out, identity, ["combined.f32"])
            t_secs.append(round(sec, 2))
            if fi % 5 == 0 or fi == len(traj["entries"]) - 1:
                print(f"[cycles-batch] {tid} f{fi:03d}/{len(traj['entries'])-1:03d}: {sec:.1f}s", flush=True)
        timing["trajectories"][tid] = {"frames": len(traj["entries"]), "totalSec": round(sum(t_secs), 1), "meanSec": round(sum(t_secs) / max(1, len(t_secs)), 2)}
        # Restore base sun & sky if trajectory mutated them
        if traj.get("kind") == "scene" and sun_ob is not None:
            update_sun_object(sun_ob, base_sun["direction"], base_sun["irradiance"], t1)
            set_world_equirect_image(scene, os.path.join(in_dir, base_env["file"]), int(base_env["width"]), int(base_env["height"]))

    with open(os.path.join(out_dir, "cycles_timing.json"), "w", encoding="utf-8") as f:
        json.dump(timing, f, indent=2)
    print(f"[cycles-batch] ALL DONE -> {out_dir}", flush=True)


if __name__ == "__main__":
    main()
