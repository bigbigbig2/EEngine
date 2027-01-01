#!/usr/bin/env python3
"""
R0.20 Flagship Independent Cycles Reference Generator (A / T1-source & B / T1-canonical).

Implements docs/design/eengine-universal-rendering-2026-12-22.md §13.3:
  - --mode source    : Opens the frozen source .blend directly in Blender Cycles, preserving original
                       geometry, node trees, materials, lights, world, camera, resolution and OCIO
                       view_settings (only relinking missing external texture paths inside --source-root).
                       Captures pure pre-compositor scene-referred linear HDR across independent seeds
                       (source_s0.f32, source_s1.f32 -> source_linear.f32), uncomposited source OCIO
                       display PNG (source_display.png), and exact source composited PNG when the source
                       .blend has a compositor (source_composited.png).
  - --mode canonical : Starts a clean --factory-startup scene, imports the exact published .source.glb,
                       and independently reconstructs the camera, world, sun and calibrated local lights
                       from scene-info.json + t1-calibration.json (never feeding engine GI back in).
                       Captures independent-seed linear HDR (canonical_s0.f32, canonical_s1.f32 ->
                       canonical_linear.f32) and OCIO display PNG (canonical_display.png).

Usage:
  blender -b <scene.blend> --python-exit-code 1 --python render_flagship_refs.py -- --mode source ...
  blender -b --factory-startup --python-exit-code 1 --python render_flagship_refs.py -- --mode canonical ...
"""
import argparse
import glob
import hashlib
import json
import math
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../../lib")))
from flagship_contract import file_record, read_json, validate_input, validate_seed

import bpy
import numpy as np
import OpenImageIO as oiio
from mathutils import Matrix, Vector

JUDGE_SETTINGS = (
    "samples",
    "seed",
    "use_adaptive_sampling",
    "use_denoising",
    "max_bounces",
    "diffuse_bounces",
    "glossy_bounces",
    "transmission_bounces",
    "transparent_max_bounces",
    "volume_bounces",
    "caustics_reflective",
    "caustics_refractive",
    "sample_clamp_direct",
    "sample_clamp_indirect",
    "blur_glossy",
    "pixel_filter_type",
    "filter_width",
    "light_sampling_threshold",
    "auto_scrambling_distance",
    "scrambling_distance",
)

LIGHT_SCALE = {"point": 1.0, "spot": 1.0, "rect": 1.0, "directional": 1.0}


def e2b(p):
    """EEngine right-handed Y-up (x, y, z) -> Blender right-handed Z-up (x, -z, y)."""
    return (float(p[0]), -float(p[2]), float(p[1]))


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--mode", choices=("source", "canonical"), required=True)
    p.add_argument("--scene-id", required=True)
    p.add_argument("--out-dir", required=True)
    p.add_argument("--source-root", default="")
    p.add_argument("--glb", default="")
    p.add_argument("--scene-info", required=True)
    p.add_argument("--request", required=True, help="CPU-planned dependency-bound linear request")
    p.add_argument("--calibration", default="")
    p.add_argument("--samples", type=int, default=128)
    p.add_argument("--seeds", default="0,1")
    p.add_argument("--single-seed", type=int, default=None)
    p.add_argument("--finalize-only", action="store_true")
    p.add_argument("--max-bounces", type=int, default=8)
    p.add_argument("--backend", choices=("AUTO", "OPTIX", "CUDA", "CPU"), default="AUTO")
    p.add_argument("--cpu", action="store_true")
    return p.parse_args(argv)


def setup_device(scene, cpu, backend="AUTO"):
    if cpu or backend == "CPU":
        scene.cycles.device = "CPU"
        return "CPU"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    order = (backend,) if backend in ("OPTIX", "CUDA") else ("OPTIX", "CUDA")
    for b in order:
        try:
            prefs.compute_device_type = b
            prefs.get_devices()
            gpus = [d for d in prefs.devices if d.type == b]
            if gpus:
                for d in prefs.devices:
                    d.use = d.type == b
                scene.cycles.device = "GPU"
                return f"{b}:{gpus[0].name}"
        except Exception:
            continue
    scene.cycles.device = "CPU"
    return "CPU"


def relink_missing_images(source_root):
    """Match export-blend.py texture relinking without altering any shader or material graph."""
    if not source_root or not os.path.isdir(source_root):
        return [], []
    file_index = {}
    for root, _, files in os.walk(source_root):
        for fn in files:
            low = fn.lower()
            if low.endswith((".png", ".jpg", ".jpeg", ".tga", ".tif", ".tiff", ".exr", ".hdr", ".bmp", ".webp")):
                file_index.setdefault(low, os.path.join(root, fn))
    relinked = []
    external = []
    for img in bpy.data.images:
        if img.packed_file is not None or not img.filepath:
            continue
        abspath = bpy.path.abspath(img.filepath)
        if os.path.isfile(abspath):
            external.append(os.path.relpath(abspath, source_root).replace("\\", "/"))
            continue
        base = os.path.basename(img.filepath.replace("\\", "/")).lower()
        cand = file_index.get(base)
        if cand and os.path.isfile(cand):
            img.filepath = cand
            try:
                img.reload()
            except Exception as error:
                raise ValueError("Failed to relink reference texture: " + cand) from error
            relinked.append(os.path.relpath(cand, source_root).replace("\\", "/"))
            external.append(os.path.relpath(cand, source_root).replace("\\", "/"))
    external.sort()
    return sorted(set(external)), relinked


def mute_scene_seed_animation(scene):
    """Only the judge's random-seed controls may override authored animation.

    Blender can keep an authored cycles.seed FCurve active after assigning
    the RNA value. Mute just these sampling controls in the active action
    slot, leaving every physical scene/camera/material curve untouched. The
    source .blend is never saved. Unsupported competing animation is caught
    by the evaluated settings check rather than silently accepted.
    """
    data = scene.animation_data
    if not data:
        return []
    paths = {"cycles.seed", "cycles.use_animated_seed"}
    found = []
    def mute(curves):
        for curve in curves:
            if curve.data_path in paths:
                curve.mute = True
                found.append(curve.data_path)
    mute(data.drivers)
    action = data.action
    if action is not None:
        for layer in getattr(action, "layers", ()):
            for strip in layer.strips:
                for bag in getattr(strip, "channelbags", ()):
                    if bag.slot_handle == data.action_slot_handle:
                        mute(bag.fcurves)
        if hasattr(action, "fcurves"):
            mute(action.fcurves)
    return sorted(set(found))


def evaluated_judge_settings(scene):
    if bpy.context.scene != scene:
        raise RuntimeError("Reference renderer scene is not the active scene")
    evaluated = bpy.context.evaluated_depsgraph_get().scene_eval
    if evaluated.original != scene:
        raise RuntimeError("Reference evaluated scene identity mismatch")
    actual = {k: getattr(evaluated.cycles, k) for k in JUDGE_SETTINGS
              if hasattr(evaluated.cycles, k)}
    if hasattr(evaluated.cycles, "use_animated_seed") and evaluated.cycles.use_animated_seed:
        raise RuntimeError("Reference evaluated scene still uses animated seed")
    return actual


def configure_cycles_unbiased(scene, samples, seed, max_bounces):
    muted_seed_paths = mute_scene_seed_animation(scene)
    scene.render.engine = "CYCLES"
    scene.cycles.samples = int(samples)
    if hasattr(scene.cycles, "use_animated_seed"):
        scene.cycles.use_animated_seed = False
    scene.cycles.seed = int(seed)
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.cycles.max_bounces = int(max_bounces)
    scene.cycles.diffuse_bounces = min(int(max_bounces), 6)
    scene.cycles.glossy_bounces = min(int(max_bounces), 6)
    scene.cycles.transmission_bounces = min(int(max_bounces), 8)
    scene.cycles.transparent_max_bounces = 16
    scene.cycles.caustics_reflective = True
    scene.cycles.caustics_refractive = True
    scene.cycles.sample_clamp_direct = 0.0
    scene.cycles.sample_clamp_indirect = 0.0
    scene.cycles.pixel_filter_type = "GAUSSIAN"
    scene.cycles.filter_width = 1.0
    scene.cycles.blur_glossy = 0.0
    if hasattr(scene.cycles, "light_sampling_threshold"):
        scene.cycles.light_sampling_threshold = 0.0
    if hasattr(scene.cycles, "auto_scrambling_distance"):
        scene.cycles.auto_scrambling_distance = False
    if hasattr(scene.cycles, "scrambling_distance"):
        scene.cycles.scrambling_distance = 1.0
    if hasattr(scene.cycles, "use_auto_tile"):
        scene.cycles.use_auto_tile = True
    if hasattr(scene.cycles, "tile_size"):
        scene.cycles.tile_size = 512
    if hasattr(scene.render, "use_persistent_data"):
        scene.render.use_persistent_data = False
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    # Re-evaluate at the exact same authored frame/subframe. Reading only
    # scene.cycles.seed cannot establish the value actually consumed by Cycles.
    requested = {k: getattr(scene.cycles, k) for k in JUDGE_SETTINGS if hasattr(scene.cycles, k)}
    frame, subframe = scene.frame_current, scene.frame_subframe
    scene.update_tag()
    scene.frame_set(frame, subframe=subframe)
    settings = evaluated_judge_settings(scene)
    for k, v in requested.items():
        if settings.get(k) != v:
            raise RuntimeError(f"Cycles evaluated setting differs from judge input: {k}={settings.get(k)!r}, expected={v!r}")
    if scene.frame_current != frame or scene.frame_subframe != subframe:
        raise RuntimeError("Reference scene time changed while evaluating judge settings")
    expect = {
        "samples": int(samples),
        "seed": int(seed),
        "use_adaptive_sampling": False,
        "use_denoising": False,
        "sample_clamp_direct": 0.0,
        "sample_clamp_indirect": 0.0,
        "blur_glossy": 0.0,
        "pixel_filter_type": "GAUSSIAN",
        "filter_width": 1.0,
    }
    for k, v in expect.items():
        got = settings.get(k)
        ok = abs(got - v) <= 1e-6 if isinstance(v, float) and isinstance(got, (int, float)) else got == v
        if not ok:
            raise RuntimeError(f"Cycles post-condition failed for {k}: got={got!r}, want={v!r}")
    settings["evaluatedSeedVerified"] = True
    settings["mutedSeedAnimationCurves"] = muted_seed_paths
    return settings


def render_linear_rgb(scene, out_dir, tag, save_composited_png=None):
    """
    Capture pre-compositor scene-referred linear RGB via a 32-bit OPEN_EXR File Output node tapped
    directly on CompositorNodeRLayers -> Image, while optionally preserving the scene's original
    compositor output into save_composited_png on the same render pass.
    """
    requested_seed = int(scene.cycles.seed)
    rendered_frame = (scene.frame_current, scene.frame_subframe)
    if evaluated_judge_settings(scene).get("seed") != requested_seed:
        raise RuntimeError("Reference pre-render evaluated seed differs")
    # Unique directory: a failed/cancelled earlier seed may not provide a
    # stale file to the next successful render.
    tmp = tempfile.mkdtemp(prefix=f"_tmp_{tag}_", dir=out_dir)
    orig_ng = getattr(scene, "compositing_node_group", None)
    orig_use_nodes = bool(getattr(scene, "use_nodes", False))
    orig_use_comp = bool(scene.render.use_compositing)
    created_ng = None
    added_nodes = []
    added_links = []

    scene.render.use_compositing = True
    if save_composited_png and orig_ng is not None:
        ng = orig_ng
    else:
        created_ng = bpy.data.node_groups.new(f"ref-{tag}", "CompositorNodeTree")
        scene.compositing_node_group = created_ng
        ng = created_ng

    # Always attach a fresh Render Layers node bound explicitly to the active scene & primary view layer
    # so artist multi-layer/muted nodes (e.g., classroom Dust Particles) can never suppress linear EXR output.
    rl = ng.nodes.new("CompositorNodeRLayers")
    rl.scene = scene
    if len(scene.view_layers) > 0:
        rl.layer = scene.view_layers[0].name
    added_nodes.append(rl)

    fo = ng.nodes.new("CompositorNodeOutputFile")
    added_nodes.append(fo)
    fo.format.media_type = "IMAGE"
    fo.format.file_format = "OPEN_EXR"
    fo.format.color_depth = "32"
    fo.format.color_mode = "RGB"
    fo.directory = tmp
    fo.file_name = "linear"
    fo.file_output_items.new("RGBA", "_")
    img_sock = rl.outputs.get("Image") or rl.outputs[0]
    lnk = ng.links.new(img_sock, fo.inputs[0])
    added_links.append(lnk)

    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.color_depth = "8"
    scene.render.filepath = save_composited_png if save_composited_png else os.path.join(tmp, "unused.png")

    verified_pre = False
    def verify_render_seed(render_scene):
        nonlocal verified_pre
        if (render_scene != scene or int(render_scene.cycles.seed) != requested_seed
                or (render_scene.frame_current, render_scene.frame_subframe) != rendered_frame):
            raise RuntimeError("Reference render-pre scene/seed/time identity mismatch")
        verified_pre = True
    bpy.app.handlers.render_pre.append(verify_render_seed)
    t0 = time.time()
    try:
        try:
            bpy.ops.render.render(write_still=bool(save_composited_png), scene=scene.name)
        finally:
            bpy.app.handlers.render_pre.remove(verify_render_seed)
        seconds = time.time() - t0
        if (not verified_pre or int(scene.cycles.seed) != requested_seed
                or evaluated_judge_settings(scene).get("seed") != requested_seed
                or (scene.frame_current, scene.frame_subframe) != rendered_frame):
            raise RuntimeError("Reference completed render does not identify requested seed/time")

        files = sorted(glob.glob(os.path.join(tmp, "linear*.exr")))
        if len(files) != 1:
            raise RuntimeError(f"Expected exactly one fresh 32-bit linear EXR output in {tmp}, got {len(files)}")
        inp = oiio.ImageInput.open(files[0])
        if inp is None:
            raise RuntimeError("Cannot open reference EXR output")
        try:
            spec = inp.spec()
            pix = np.asarray(inp.read_image(0, 0, 0, spec.nchannels, oiio.FLOAT), dtype=np.float32).reshape(
                spec.height, spec.width, spec.nchannels
            )
        finally:
            inp.close()
        return seconds, np.ascontiguousarray(pix[:, :, :3], dtype=np.float32)
    finally:
        # Cleanup exact temporary compositor nodes and only this fresh
        # directory, even when a seed/time guard or render/read fails.
        try:
            if created_ng is not None:
                scene.compositing_node_group = orig_ng
                bpy.data.node_groups.remove(created_ng)
            else:
                for lnk in added_links:
                    try:
                        ng.links.remove(lnk)
                    except Exception:
                        pass
                for node in added_nodes:
                    try:
                        ng.nodes.remove(node)
                    except Exception:
                        pass
            try:
                scene.use_nodes = orig_use_nodes
            except Exception:
                pass
            scene.render.use_compositing = orig_use_comp
        finally:
            for f in glob.glob(os.path.join(tmp, "*")):
                try:
                    os.remove(f)
                except OSError:
                    pass
            try:
                os.rmdir(tmp)
            except OSError:
                pass


def save_ocio_display_png(scene, rgb_linear, png_path):
    """Apply Blender's exact OCIO display/view/look/exposure/gamma transform to scene-referred linear RGB."""
    h, w, _ = rgb_linear.shape
    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[:, :, :3] = rgb_linear
    # Blender bpy.data.images pixel buffer is bottom-to-top; rgb_linear is top-to-bottom.
    flipped = np.ascontiguousarray(rgba[::-1, :, :]).ravel()
    img = bpy.data.images.new("_tmp_ocio_display", width=w, height=h, alpha=False, float_buffer=True)
    try:
        img.colorspace_settings.name = "Linear Rec.709"
        img.pixels.foreach_set(flipped)
        scene.render.image_settings.file_format = "PNG"
        scene.render.image_settings.color_mode = "RGB"
        scene.render.image_settings.color_depth = "8"
        img.save_render(filepath=png_path, scene=scene)
    finally:
        bpy.data.images.remove(img)


def seed_pair_noise_stats(rgb0, rgb1):
    """Exact Monte Carlo seed-pair self-noise floor on scene-referred linear RGB."""
    l0 = 0.2126 * rgb0[:, :, 0] + 0.7152 * rgb0[:, :, 1] + 0.0722 * rgb0[:, :, 2]
    l1 = 0.2126 * rgb1[:, :, 0] + 0.7152 * rgb1[:, :, 1] + 0.0722 * rgb1[:, :, 2]
    diff = np.abs(l0 - l1)
    mean_l = float(np.mean(0.5 * (l0 + l1)))
    rmse_l = float(np.sqrt(np.mean((l0 - l1) ** 2)))
    mean_abs_l = float(np.mean(diff))
    p95_abs_l = float(np.percentile(diff, 95))
    ratio = float((np.mean(l1) + 1e-12) / (np.mean(l0) + 1e-12))
    return {
        "meanLuminance": round(mean_l, 6),
        "lumRatioS1OverS0": round(ratio, 6),
        "meanAbsLumDiff": round(mean_abs_l, 6),
        "rmseLum": round(rmse_l, 6),
        "p95AbsLumDiff": round(p95_abs_l, 6),
        "relRmsePct": round(100.0 * rmse_l / max(mean_l, 1e-6), 3),
    }


def load_calibration(path):
    if path and os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as f:
            cal = json.load(f)
        for k in LIGHT_SCALE:
            if k in cal.get("scale", {}):
                LIGHT_SCALE[k] = float(cal["scale"][k])
    return dict(LIGHT_SCALE)


def input_dependencies():
    paths = set()
    users = None
    for image in bpy.data.images:
        if image.packed_file is not None or not image.filepath:
            continue
        path = bpy.path.abspath(image.filepath, library=image.library)
        if not os.path.isfile(path):
            # Old Blender Internal image textures can survive as orphan ID blocks.
            # Keep this exception narrow: a missing image used by any material,
            # world, node tree, or non-orphan texture still blocks the reference.
            if users is None:
                users = bpy.data.user_map()
            owners = users.get(image, ())
            if (owners and not image.use_fake_user and not image.use_extra_user
                    and all(isinstance(owner, bpy.types.ImageTexture)
                            and owner.users == 0 and owner.library is None for owner in owners)):
                print(f"[flagship-cycles] Ignoring missing image of orphan legacy texture: {path}", flush=True)
                continue
            raise FileNotFoundError("Unresolved reference image: " + path)
        paths.add(os.path.abspath(path))
    for library in bpy.data.libraries:
        paths.add(os.path.abspath(bpy.path.abspath(library.filepath)))
    return [file_record(path) for path in sorted(paths)]


def apply_canonical_light_falloff(light, profile):
    """Reconstruct the authored distance-dependent emission law; no range,
    radius, strength or scene-level correction may substitute for it."""
    if profile is None:
        return
    if (set(profile) != {"kind", "smooth"} or profile["kind"] != "quadratic-smooth"
            or not isinstance(profile["smooth"], (float, int)) or isinstance(profile["smooth"], bool)
            or not math.isfinite(profile["smooth"]) or profile["smooth"] <= 0
            or light.type not in ("POINT", "SPOT", "AREA")):
        raise ValueError("Unsupported canonical radiometric falloff: " + str(profile))
    light.use_nodes = True
    nt = light.node_tree
    nt.nodes.clear()
    emission = nt.nodes.new("ShaderNodeEmission")
    emission.inputs["Color"].default_value = (1, 1, 1, 1)
    falloff = nt.nodes.new("ShaderNodeLightFalloff")
    falloff.inputs["Strength"].default_value = 1
    falloff.inputs["Smooth"].default_value = float(profile["smooth"])
    output = nt.nodes.new("ShaderNodeOutputLight")
    nt.links.new(falloff.outputs["Quadratic"], emission.inputs["Strength"])
    nt.links.new(emission.outputs["Emission"], output.inputs["Surface"])


def restore_canonical_directional_portals(profiles):
    """Restore the exact source graph on the actual normalized geometry nodes.
    Private scene-info data is an independent input, not a constant radiance
    correction or replacement sky. Reject incomplete geometry/identity."""
    expected = {"visible_camera", "visible_shadow", "visible_diffuse", "visible_glossy",
                "visible_transmission", "visible_volume_scatter"}
    for profile in profiles:
        if profile.get("kind") != "backface-reflection-hosek-sky-v1":
            raise ValueError("Unsupported directional portal profile " + str(profile.get("kind")))
        if not profile["instances"]:
            raise ValueError("Missing actual normalized directional portal material/node")
        mat = bpy.data.materials.get(profile["instances"][0].get("exportMaterial", profile["material"]))
        if mat is None:
            raise ValueError("Missing actual normalized directional portal material")
        for instance in profile["instances"]:
            ob = bpy.data.objects.get(instance["nodeName"])
            flags = instance["rayVisibility"]
            actual = bpy.data.materials.get(instance.get("exportMaterial", profile["material"]))
            if actual is None or ob is None or ob.type != "MESH" or len(ob.material_slots) != 1 or ob.material_slots[0].material != actual:
                raise ValueError("Missing exact directional portal node " + instance["nodeName"])
            # Restore original authored graph; cooked C separates real visibility roles.
            if ob.data.users > 1:
                ob.data = ob.data.copy()
            ob.material_slots[0].material = mat
            if set(flags) != expected or any(type(v) is not bool for v in flags.values()):
                raise ValueError("Invalid directional portal ray visibility")
            for key, val in flags.items():
                setattr(ob, key, val)
        if mat.name != profile["material"]:
            if bpy.data.materials.get(profile["material"]) is not None:
                raise ValueError("Unexpected duplicate authored source material")
            mat.name = profile["material"]
        mat.use_nodes = True
        mat.use_backface_culling = False
        nt = mat.node_tree
        nt.nodes.clear()
        tex = nt.nodes.new("ShaderNodeTexCoord")
        sky = nt.nodes.new("ShaderNodeTexSky")
        sky.sky_type = profile["sky"]["type"]
        sky.sun_direction = profile["sky"]["sunDirectionBlender"]
        sky.turbidity = float(profile["sky"]["turbidity"])
        sky.ground_albedo = float(profile["sky"]["groundAlbedo"])
        rgb = nt.nodes.new("ShaderNodeRGBCurve")
        rgb.inputs["Fac"].default_value = float(profile["rgbCurve"]["factor"])
        cp = profile["rgbCurve"]
        mapping = rgb.mapping
        mapping.initialize()
        mapping.use_clip = cp["useClip"]
        mapping.clip_min_x, mapping.clip_max_x, mapping.clip_min_y, mapping.clip_max_y = cp["clip"]
        mapping.tone = cp["tone"]
        mapping.extend = cp["extend"]
        mapping.black_level = cp["blackLevel"]
        mapping.white_level = cp["whiteLevel"]
        if len(cp["channels"]) != len(mapping.curves):
            raise ValueError("Invalid directional portal RGB curve channel count")
        for curve, points in zip(mapping.curves, cp["channels"]):
            if len(points) < 2:
                raise ValueError("Invalid directional portal RGB curve")
            curve.points[0].location = points[0]["xy"]
            curve.points[0].handle_type = points[0]["handle"]
            curve.points[-1].location = points[-1]["xy"]
            curve.points[-1].handle_type = points[-1]["handle"]
            for p in points[1:-1]:
                q = curve.points.new(*p["xy"])
                q.handle_type = p["handle"]
        mapping.update()
        hsv = nt.nodes.new("ShaderNodeHueSaturation")
        for key, val in profile["hsv"].items():
            hsv.inputs[key].default_value = float(val)
        emit = nt.nodes.new("ShaderNodeEmission")
        emit.inputs["Strength"].default_value = float(profile["strength"])
        transparent = nt.nodes.new("ShaderNodeBsdfTransparent")
        transparent.inputs["Color"].default_value = profile["transparentColor"]
        geo = nt.nodes.new("ShaderNodeNewGeometry")
        mix = nt.nodes.new("ShaderNodeMixShader")
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        for source, target in ((tex.outputs["Reflection"], sky.inputs["Vector"]),
                               (sky.outputs["Color"], rgb.inputs["Color"]),
                               (rgb.outputs["Color"], hsv.inputs["Color"]),
                               (hsv.outputs["Color"], emit.inputs["Color"]),
                               (geo.outputs["Backfacing"], mix.inputs[0]),
                               (transparent.outputs[0], mix.inputs[1]),
                               (emit.outputs[0], mix.inputs[2]),
                               (mix.outputs[0], out.inputs["Surface"])):
            nt.links.new(source, target)


def build_canonical_scene(scene_info, glb_path, scene_info_path=""):
    """Reconstruct B / T1-canonical independently from the published GLB + scene-info.json."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    bpy.ops.import_scene.gltf(filepath=glb_path)

    # Propagate EEngine glTF node.extras.castShadow = false to Cycles visible_shadow
    shadowless_names = set()
    try:
        import struct
        with open(glb_path, "rb") as gf:
            header = gf.read(20)
            if len(header) == 20 and header[:4] == b"glTF":
                json_len, json_type = struct.unpack_from("<II", header, 12)
                if json_type == 0x4E4F534A:
                    gltf_doc = json.loads(gf.read(json_len).decode("utf-8"))
                    for node in gltf_doc.get("nodes", ()):
                        extras = node.get("extras")
                        if isinstance(extras, dict) and extras.get("castShadow") is False and node.get("name"):
                            shadowless_names.add(str(node["name"]))
    except Exception:
        pass

    # Remove any cameras or lights imported from glTF so scene-info.json is the sole authority.
    for ob in list(bpy.data.objects):
        if ob.type in ("CAMERA", "LIGHT"):
            bpy.data.objects.remove(ob, do_unlink=True)
        elif ob.type == "MESH":
            if ob.name in shadowless_names or ob.get("castShadow") is False:
                ob.visible_shadow = False

    restore_canonical_directional_portals(scene_info.get("directionalPortalProfiles", ()))

    res = scene_info["resolution"]
    scene.render.resolution_x = int(res[0])
    scene.render.resolution_y = int(res[1])
    scene.render.resolution_percentage = 100
    pa = scene_info.get("pixelAspect") or [1.0, 1.0]
    scene.render.pixel_aspect_x = float(pa[0])
    scene.render.pixel_aspect_y = float(pa[1])

    vs = scene_info.get("viewSettings") or {}
    if vs.get("display"):
        try:
            scene.display_settings.display_device = vs["display"]
        except Exception:
            pass
    if vs.get("viewTransform"):
        try:
            scene.view_settings.view_transform = vs["viewTransform"]
        except Exception:
            pass
    if vs.get("look"):
        try:
            scene.view_settings.look = vs["look"]
        except Exception:
            pass
    scene.view_settings.exposure = float(vs.get("exposure", 0.0))
    scene.view_settings.gamma = float(vs.get("gamma", 1.0))

    # Camera: exact active camera published to main.ts (position, target, vertical fovDegrees, lens shift, near, far)
    cam_spec = next(c for c in scene_info["cameras"] if c.get("active"))
    pos = Vector(e2b(cam_spec["position"]))
    tgt = Vector(e2b(cam_spec["target"]))
    cam_data = bpy.data.cameras.new(cam_spec["id"])
    cam_data.type = "PERSP"
    aspect = (float(res[0]) * float(pa[0])) / max(1e-6, float(res[1]) * float(pa[1]))
    sensor_fit = cam_spec.get("sensorFit") or "AUTO"
    cam_data.sensor_fit = sensor_fit
    fov_y = math.radians(float(cam_spec["fovDegrees"]))
    if sensor_fit == "VERTICAL" or (sensor_fit == "AUTO" and aspect < 1.0):
        cam_data.sensor_height = 24.0
        cam_data.sensor_width = 24.0 * aspect
        cam_data.lens = 24.0 / (2.0 * math.tan(fov_y * 0.5))
    else:
        cam_data.sensor_width = 36.0
        cam_data.sensor_height = 36.0 / aspect
        cam_data.lens = (36.0 / aspect) / (2.0 * math.tan(fov_y * 0.5))
    shift = cam_spec.get("shift") or [0.0, 0.0]
    cam_data.shift_x = float(shift[0])
    cam_data.shift_y = float(shift[1])
    cam_data.clip_start = float(cam_spec["near"])
    cam_data.clip_end = float(cam_spec["far"])
    cam_ob = bpy.data.objects.new(cam_spec["id"], cam_data)
    cam_ob.location = pos
    look_dir = (tgt - pos).normalized()
    # Blender camera looks along local -Z with +Y up.
    cam_ob.rotation_mode = "QUATERNION"
    cam_ob.rotation_quaternion = look_dir.to_track_quat("-Z", "Y")
    bpy.context.collection.objects.link(cam_ob)
    scene.camera = cam_ob

    # World from scene-info.json
    w = bpy.data.worlds.new("CanonicalWorld")
    scene.world = w
    w.use_nodes = True
    nt = w.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])

    wspec = scene_info.get("world") or {"kind": "background", "color": [0, 0, 0], "strength": 0}
    if wspec["kind"] == "background":
        col = wspec.get("color", [0, 0, 0])
        bg.inputs["Color"].default_value = (float(col[0]), float(col[1]), float(col[2]), 1.0)
        bg.inputs["Strength"].default_value = float(wspec.get("strength", 0.0))
    elif wspec["kind"] == "physical-sky":
        sky = nt.nodes.new("ShaderNodeTexSky")
        sky_type = wspec.get("skyType", "NISHITA")
        try:
            sky.sky_type = sky_type
        except Exception as error:
            raise ValueError("Unsupported canonical sky model: " + sky_type) from error
        if hasattr(sky, "sun_elevation") and "sunElevationDeg" in wspec:
            sky.sun_elevation = math.radians(float(wspec["sunElevationDeg"]))
        if hasattr(sky, "sun_rotation") and "sunRotationDeg" in wspec:
            sky.sun_rotation = math.radians(float(wspec["sunRotationDeg"]))
        if hasattr(sky, "sun_direction") and "directionToSun" in wspec:
            try:
                sky.sun_direction = Vector(e2b(wspec["directionToSun"])).normalized()
            except Exception:
                pass
        if hasattr(sky, "sun_intensity") and "sunIntensity" in wspec:
            sky.sun_intensity = float(wspec["sunIntensity"])
        nt.links.new(sky.outputs["Color"], bg.inputs["Color"])
        bg.inputs["Strength"].default_value = float(wspec.get("bgStrength", 1.0))
    elif wspec.get("authoredSky"):
        source = wspec["authoredSky"]
        if source.get("protocol") != "eengine-authored-world-sky-v1":
            raise ValueError("Unknown authored World source representation")
        sky = nt.nodes.new("ShaderNodeTexSky")
        params = source["parameters"]
        sky.sky_type = params["sky_type"]
        for key, value in params.items():
            if key == "sky_type":
                continue
            if not hasattr(sky,key):
                raise ValueError("Canonical authored sky parameter unsupported: "+key)
            setattr(sky,key,value)
        nt.links.new(sky.outputs["Color"],bg.inputs["Color"])
        bg.inputs["Strength"].default_value = float(source["backgroundStrength"])
    elif wspec["kind"] == "environment-map":
        env_file = wspec.get("file") or ""
        env_path = os.path.join(os.path.dirname(os.path.abspath(scene_info_path)), env_file) if scene_info_path else env_file
        if not os.path.isfile(env_path):
            raise FileNotFoundError(f"Canonical environment map not found: {env_path}")
        env = nt.nodes.new("ShaderNodeTexEnvironment")
        env.image = bpy.data.images.load(env_path, check_existing=True)
        try:
            env.image.colorspace_settings.name = "Linear Rec.709"
        except Exception as error:
            raise ValueError("Unsupported canonical environment color space") from error
        nt.links.new(env.outputs["Color"], bg.inputs["Color"])
        bg.inputs["Strength"].default_value = float(wspec.get("strength", 1.0))
    else:
        raise ValueError(f"Unsupported canonical world kind: {wspec['kind']}")

    # Sun from scene-info.json
    sun_spec = scene_info.get("sun")
    if sun_spec and float(sun_spec.get("energy", 0.0)) > 0.0:
        d = Vector(e2b(sun_spec["directionToSun"])).normalized()
        ld = bpy.data.lights.new(sun_spec.get("name", "CanonicalSun"), "SUN")
        col = sun_spec.get("color", [1, 1, 1])
        ld.color = (float(col[0]), float(col[1]), float(col[2]))
        ld.energy = float(sun_spec["energy"]) * LIGHT_SCALE["directional"]
        ld.angle = float(sun_spec.get("angularDiameter", math.radians(0.53)))
        lo = bpy.data.objects.new(ld.name, ld)
        lo.rotation_mode = "QUATERNION"
        lo.rotation_quaternion = d.to_track_quat("Z", "Y")
        bpy.context.collection.objects.link(lo)

    # Local lights from scene-info.json (same radiometric conventions as render.py & main.ts)
    for l in scene_info.get("lights", []):
        ltype = l["type"]
        col = l.get("color", [1, 1, 1])
        rgb = (float(col[0]), float(col[1]), float(col[2]))
        if ltype == "point":
            ld = bpy.data.lights.new(l.get("name", "point"), "POINT")
            ld.color = rgb
            ld.energy = float(l["intensity"]) * 4.0 * math.pi * LIGHT_SCALE["point"]
            ld.shadow_soft_size = max(float(l.get("radius", 0.0) or 0.0), 0.01)
            ld.use_shadow = bool(l.get("castsShadow", True))
            apply_canonical_light_falloff(ld, l.get("radiometricFalloff"))
            lo = bpy.data.objects.new(ld.name, ld)
            lo.location = e2b(l["position"])
            bpy.context.collection.objects.link(lo)
        elif ltype == "spot":
            ld = bpy.data.lights.new(l.get("name", "spot"), "SPOT")
            ld.color = rgb
            ld.energy = float(l["intensity"]) * 4.0 * math.pi * LIGHT_SCALE["spot"]
            angle = max(float(l.get("angle", 0.6)), 1e-3)
            ld.spot_size = min(2.0 * angle, math.pi)
            pen = max(0.0, min(1.0, float(l.get("penumbra", 0.3))))
            cone, inner = math.cos(angle), math.cos(angle * (1.0 - pen))
            ld.spot_blend = max(0.0, min(1.0, (inner - cone) / max(1.0 - cone, 1e-6)))
            ld.shadow_soft_size = max(float(l.get("radius", 0.0) or 0.0), 0.01)
            ld.use_shadow = bool(l.get("castsShadow", True))
            apply_canonical_light_falloff(ld, l.get("radiometricFalloff"))
            lo = bpy.data.objects.new(ld.name, ld)
            lo.location = e2b(l["position"])
            d = Vector(e2b(l["direction"])).normalized()
            lo.rotation_mode = "QUATERNION"
            lo.rotation_quaternion = (-d).to_track_quat("Z", "Y")
            bpy.context.collection.objects.link(lo)
        elif ltype == "rect":
            n = Vector(e2b(l["direction"])).normalized()
            right = Vector(e2b(l["right"]))
            right = (right - n * right.dot(n)).normalized()
            z = -n
            y = z.cross(right).normalized()
            ld = bpy.data.lights.new(l.get("name", "rect"), "AREA")
            ld.shape = "RECTANGLE"
            ld.size = float(l["width"])
            ld.size_y = float(l["height"])
            ld.color = rgb
            ld.energy = float(l["intensity"]) * LIGHT_SCALE["rect"]
            if hasattr(ld, "spread"):
                ld.spread = math.pi
            ld.use_shadow = bool(l.get("castsShadow", True))
            apply_canonical_light_falloff(ld, l.get("radiometricFalloff"))
            lo = bpy.data.objects.new(ld.name, ld)
            lo.matrix_world = Matrix(
                (
                    (right.x, y.x, z.x, 0.0),
                    (right.y, y.y, z.y, 0.0),
                    (right.z, y.z, z.z, 0.0),
                    (0.0, 0.0, 0.0, 1.0),
                )
            )
            lo.location = e2b(l["position"])
            bpy.context.collection.objects.link(lo)
    return scene


def main():
    args = parse_args()
    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(out_dir, exist_ok=True)
    with open(args.scene_info, "r", encoding="utf-8") as f:
        scene_info = json.load(f)
    scales = load_calibration(args.calibration)
    seeds = [int(x.strip()) for x in args.seeds.split(",") if x.strip()]
    if len(seeds) < 2 or len(set(seeds)) != len(seeds):
        raise ValueError("Need at least 2 seeds for unbiased seed-pair noise floor")

    request = read_json(args.request)
    validate_input({"request": request, "dependencies": []})
    if (request["mode"] != args.mode or request["sceneId"] != args.scene_id
            or request["blender"] != bpy.app.version_string.split()[0]
            or (not args.finalize_only and request["backend"] != ("CPU" if args.cpu else args.backend))
            or request["quality"]["samplesPerSeed"] != args.samples
            or request["quality"]["maxBounces"] != args.max_bounces):
        raise ValueError("Reference request does not match actual renderer/quality")
    if args.mode == "canonical" and not args.finalize_only and (os.path.normcase(os.path.abspath(args.glb)) != os.path.normcase(os.path.abspath(request["files"][0]["path"]))
            or os.path.normcase(os.path.abspath(args.scene_info)) != os.path.normcase(os.path.abspath(request["sceneInfo"]["path"]))):
        raise ValueError("Canonical files differ from planned inputs")

    prefix = "source" if args.mode == "source" else "canonical"

    if args.finalize_only:
        scene = bpy.context.scene
        if args.mode == "canonical":
            vs = scene_info.get("viewSettings") or {}
            if vs.get("display"):
                try:
                    scene.display_settings.display_device = vs["display"]
                except Exception:
                    pass
            if vs.get("viewTransform"):
                try:
                    scene.view_settings.view_transform = vs["viewTransform"]
                except Exception:
                    pass
            if vs.get("look"):
                try:
                    scene.view_settings.look = vs["look"]
                except Exception:
                    pass
            scene.view_settings.exposure = float(vs.get("exposure", 0.0))
            scene.view_settings.gamma = float(vs.get("gamma", 1.0))

        seed_metas = []
        seed_rgbs = []
        outputs = {}
        for seed in seeds:
            sm_path = os.path.join(out_dir, f"{prefix}_s{seed}_meta.json")
            sm = validate_seed(out_dir, prefix, seed, request)
            if seed_metas and sm["input"]["dependencies"] != seed_metas[0]["input"]["dependencies"]:
                raise ValueError("Seed ensemble has different dependency sets")
            seed_metas.append(sm)
            w, h = int(sm["width"]), int(sm["height"])
            fn = f"{prefix}_s{seed}.f32"
            fp = os.path.join(out_dir, fn)
            rgb = np.fromfile(fp, dtype="<f4").reshape(h, w, 3)
            seed_rgbs.append(rgb)
            outputs.update(sm["outputs"])

        ensemble = np.mean(np.stack(seed_rgbs, axis=0), axis=0).astype(np.float32)
        ens_fn = f"{prefix}_linear.f32"
        ens_fp = os.path.join(out_dir, ens_fn)
        ensemble.astype("<f4").tofile(ens_fp)
        outputs[ens_fn] = {"bytes": os.path.getsize(ens_fp), "sha256": sha256_file(ens_fp)}

        disp_fn = f"{prefix}_display.png"
        disp_fp = os.path.join(out_dir, disp_fn)
        save_ocio_display_png(scene, ensemble, disp_fp)
        outputs[disp_fn] = {"bytes": os.path.getsize(disp_fp), "sha256": sha256_file(disp_fp)}

        noise = seed_pair_noise_stats(seed_rgbs[0], seed_rgbs[1])
        sm0 = seed_metas[0]
        render_secs = [sm["renderSeconds"] for sm in seed_metas]
        meta = {
            "protocol": "eengine-flagship-cycles-v1",
            "mode": args.mode,
            "sceneId": args.scene_id,
            "blenderVersion": sm0["blenderVersion"],
            "device": sm0["device"],
            "width": sm0["width"],
            "height": sm0["height"],
            "camera": sm0["camera"],
            "viewSettings": sm0["viewSettings"],
            "hasSourceCompositor": sm0["hasSourceCompositor"],
            "samplesPerSeed": int(args.samples),
            "seeds": seeds,
            "totalEnsembleSamples": int(args.samples) * len(seeds),
            "maxBounces": int(args.max_bounces),
            "settings": sm0["settings"],
            "calibrationScale": scales,
            "externalFiles": sm0["externalFiles"],
            "relinkedTextures": sm0["relinkedTextures"],
            "renderSeconds": render_secs,
            "totalRenderSeconds": round(sum(render_secs), 3),
            "noiseFloor": noise,
            "outputs": outputs,
            "input": {"request": request, "dependencies": sm0["input"]["dependencies"]},
            "sceneTime": sm0.get("sceneTime"),
        }
        meta_fp = os.path.join(out_dir, f"{prefix}_meta.json")
        with open(meta_fp, "w", encoding="utf-8") as f:
            json.dump(meta, f, indent=2)
            f.write("\n")
        print(f"[flagship-cycles] DONE {args.scene_id} {prefix} total={meta['totalRenderSeconds']}s noise={noise}", flush=True)
        return

    external_files = []
    relinked = []
    has_source_compositor = False

    if args.mode == "source":
        scene = bpy.context.scene
        external_files, relinked = relink_missing_images(args.source_root)
        has_source_compositor = getattr(scene, "compositing_node_group", None) is not None
    else:
        if not args.glb or not os.path.isfile(args.glb):
            raise FileNotFoundError(f"Canonical GLB not found: {args.glb}")
        scene = build_canonical_scene(scene_info, os.path.abspath(args.glb), args.scene_info)

    if args.mode == "source" and os.path.normcase(os.path.abspath(bpy.data.filepath)) != os.path.normcase(os.path.abspath(request["files"][0]["path"])):
        raise ValueError("Source blend differs from planned primary input")
    expected_grid = [int(scene.render.resolution_x * scene.render.resolution_percentage / 100),
                     int(scene.render.resolution_y * scene.render.resolution_percentage / 100)]
    if expected_grid != request["resolution"]:
        raise ValueError("Reference camera resolution differs from request")
    dependencies = input_dependencies()
    device = setup_device(scene, args.cpu, args.backend)
    run_seeds = [args.single_seed] if args.single_seed is not None else seeds
    seed_rgbs = []
    seed_seconds = []
    last_settings = None
    outputs = {}

    for seed in run_seeds:
        need_comp = args.mode == "source" and seed == seeds[0] and has_source_compositor
        if not need_comp and len(scene.view_layers) > 0:
            vl = scene.view_layers[0]
            for attr in dir(vl):
                if attr.startswith("use_pass_") and attr != "use_pass_combined":
                    try:
                        setattr(vl, attr, False)
                    except Exception:
                        pass
        last_settings = configure_cycles_unbiased(scene, args.samples, seed, args.max_bounces)
        comp_path = os.path.join(out_dir, "source_composited.png") if need_comp else None
        sec, rgb = render_linear_rgb(scene, out_dir, f"{prefix}_s{seed}", save_composited_png=comp_path)
        seed_rgbs.append(rgb)
        seed_seconds.append(round(sec, 3))
        fn = f"{prefix}_s{seed}.f32"
        fp = os.path.join(out_dir, fn)
        rgb.astype("<f4").tofile(fp)
        seed_outputs = {fn: {"bytes": os.path.getsize(fp), "sha256": sha256_file(fp)}}
        if comp_path and os.path.isfile(comp_path):
            seed_outputs["source_composited.png"] = {
                "bytes": os.path.getsize(comp_path),
                "sha256": sha256_file(comp_path),
            }
        outputs.update(seed_outputs)
        h, w, _ = rgb.shape
        seed_meta = {
            "protocol": "eengine-flagship-cycles-seed-v1",
            "mode": args.mode,
            "sceneId": args.scene_id,
            "seed": int(seed),
            "samplesPerSeed": int(args.samples),
            "maxBounces": int(args.max_bounces),
            "blenderVersion": bpy.app.version_string.split()[0],
            "device": device,
            "width": int(w),
            "height": int(h),
            "camera": scene.camera.name if scene.camera else None,
            "canonicalGlbSha256": sha256_file(args.glb) if args.mode == "canonical" and args.glb and os.path.isfile(args.glb) else None,
            "sceneInfoSha256": sha256_file(args.scene_info) if args.scene_info and os.path.isfile(args.scene_info) else None,
            "viewSettings": {
                "display": scene.display_settings.display_device,
                "viewTransform": scene.view_settings.view_transform,
                "look": scene.view_settings.look,
                "exposure": float(scene.view_settings.exposure),
                "gamma": float(scene.view_settings.gamma),
            },
            "hasSourceCompositor": has_source_compositor,
            "settings": last_settings,
            "externalFiles": external_files,
            "relinkedTextures": relinked,
            "renderSeconds": round(sec, 3),
            "outputs": seed_outputs,
            "input": {"request": dict(request, seed=int(seed)), "dependencies": dependencies},
            "sceneTime": {"frame": scene.frame_current, "subframe": float(scene.frame_subframe)},
        }
        validate_input(seed_meta["input"])
        with open(os.path.join(out_dir, f"{prefix}_s{seed}_meta.json"), "w", encoding="utf-8") as f:
            json.dump(seed_meta, f, indent=2)
            f.write("\n")
        print(
            f"[flagship-cycles] {args.scene_id} {prefix} seed={seed} {w}x{h} "
            f"samples={args.samples} device={device} sec={sec:.2f}",
            flush=True,
        )

    if args.single_seed is not None:
        return

    ensemble = np.mean(np.stack(seed_rgbs, axis=0), axis=0).astype(np.float32)
    ens_fn = f"{prefix}_linear.f32"
    ens_fp = os.path.join(out_dir, ens_fn)
    ensemble.astype("<f4").tofile(ens_fp)
    outputs[ens_fn] = {"bytes": os.path.getsize(ens_fp), "sha256": sha256_file(ens_fp)}

    disp_fn = f"{prefix}_display.png"
    disp_fp = os.path.join(out_dir, disp_fn)
    save_ocio_display_png(scene, ensemble, disp_fp)
    outputs[disp_fn] = {"bytes": os.path.getsize(disp_fp), "sha256": sha256_file(disp_fp)}

    noise = seed_pair_noise_stats(seed_rgbs[0], seed_rgbs[1])
    h, w, _ = ensemble.shape
    meta = {
        "protocol": "eengine-flagship-cycles-v1",
        "mode": args.mode,
        "sceneId": args.scene_id,
        "blenderVersion": bpy.app.version_string.split()[0],
        "device": device,
        "width": int(w),
        "height": int(h),
        "camera": scene.camera.name if scene.camera else None,
        "viewSettings": {
            "display": scene.display_settings.display_device,
            "viewTransform": scene.view_settings.view_transform,
            "look": scene.view_settings.look,
            "exposure": float(scene.view_settings.exposure),
            "gamma": float(scene.view_settings.gamma),
        },
        "hasSourceCompositor": has_source_compositor,
        "samplesPerSeed": int(args.samples),
        "seeds": seeds,
        "totalEnsembleSamples": int(args.samples) * len(seeds),
        "maxBounces": int(args.max_bounces),
        "settings": last_settings,
        "calibrationScale": scales,
        "externalFiles": external_files,
        "relinkedTextures": relinked,
        "renderSeconds": seed_seconds,
        "totalRenderSeconds": round(sum(seed_seconds), 3),
        "noiseFloor": noise,
        "outputs": outputs,
        "input": {"request": request, "dependencies": dependencies},
        "sceneTime": {"frame": scene.frame_current, "subframe": float(scene.frame_subframe)},
    }
    meta_fp = os.path.join(out_dir, f"{prefix}_meta.json")
    with open(meta_fp, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
        f.write("\n")
    print(f"[flagship-cycles] DONE {args.scene_id} {prefix} total={meta['totalRenderSeconds']}s noise={noise}", flush=True)


if __name__ == "__main__":
    main()
