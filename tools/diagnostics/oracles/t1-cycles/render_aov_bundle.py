"""
Headless Blender 5.3 Cycles Full-AOV & Synchronized Dynamic Reference Exporter.

Strictly verified against Blender 5.3 Cycles render pass equations:
  Combined == (DiffDir + DiffInd) * DiffCol
            + (GlossDir + GlossInd) * GlossCol
            + (TransDir + TransInd) * TransCol
            + VolDir + VolInd
            + Emit + Env

Coordinate & unit alignment with EEngine:
  - Color space: linear Rec.709, exposure = 1.0 (pre-exposure = 1.0, Standard view transform).
  - World coordinates: Blender right-handed Z-up (bx, by, bz) converted via exact
    orthogonal inverse `b2e(bx, by, bz) = (bx, bz, -by)` to EEngine right-handed Y-up.
  - Depth: exports BOTH Cycles view-space Z (`depth_view_z`) AND exact Euclidean ray
    distance `length(Position - CamPos)` (`depth_euclidean`, matching EEngine `depth_linear.x`).
  - Direct/Indirect split (`--split-direct`): runs a fast 0-bounce world-black Cycles pass
    so `direct_diffuse` / `direct_specular` contain ONLY Sun + Local direct lighting, and
    `indirect_diffuse = diffuse_total - direct_diffuse` / `indirect_specular = specular_total - direct_specular`
    match EEngine's exact Sky + MultiBounce `term_diff_ind` / `term_spec_ind` semantics.
"""
import argparse
import glob
import hashlib
import importlib.util
import json
import math
import os
import sys
import tempfile
import time

import bpy
from mathutils import Matrix, Vector
import numpy as np


def _load_flagship_module():
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import render_flagship_refs as base
    return base


def _build_canonical_with_extensions(base, scene_info, glb_path, scene_info_path):
    """Compose the authoritative T1-canonical scene builder with authoredSky & sourceMaterialContracts."""
    builder = base.build_canonical_scene
    if scene_info.get("sourceMaterialContracts") and scene_info.get("sourceMaterialBinding"):
        import render_flagship_source_contract_refs as src_ext
        # src_ext wraps base.build_canonical_scene on import; use its build function
        builder = src_ext.build
    if scene_info.get("world", {}).get("authoredSky"):
        import render_flagship_authored_sky_refs as sky_ext
        builder = sky_ext.build_with_authored_sky(builder)
    return builder(scene_info, glb_path, scene_info_path)


def b2e_array(arr_hw3):
    """Exact orthogonal inverse of e2b: Blender Z-up (bx, by, bz) -> EEngine Y-up (bx, bz, -by)."""
    out = np.empty_like(arr_hw3, dtype=np.float32)
    out[..., 0] = arr_hw3[..., 0]
    out[..., 1] = arr_hw3[..., 2]
    out[..., 2] = -arr_hw3[..., 1]
    return out


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Blender 5.3 Cycles Full-AOV & Dynamic Reference Exporter")
    p.add_argument("--scene-id", required=True)
    p.add_argument("--glb", required=True)
    p.add_argument("--scene-info", required=True)
    p.add_argument("--out-dir", required=True)
    p.add_argument("--samples", type=int, default=64)
    p.add_argument("--direct-samples", type=int, default=32)
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--max-bounces", type=int, default=8)
    p.add_argument("--width", type=int, default=0, help="Optional width override (0 = use scene-info)")
    p.add_argument("--height", type=int, default=0, help="Optional height override (0 = use scene-info)")
    p.add_argument("--split-direct", action="store_true", help="Run 0-bounce world-off pass for exact Direct vs Indirect split")
    p.add_argument("--timeline", default="", help="Optional deterministic dynamic timeline JSON for synchronized multi-frame reference")
    p.add_argument("--backend", choices=("AUTO", "OPTIX", "CUDA", "CPU"), default="AUTO")
    p.add_argument("--cpu", action="store_true")
    return p.parse_args(argv)


def _enable_all_cycles_passes(scene):
    vl = scene.view_layers[0]
    for p in (
        "combined",
        "diffuse_direct",
        "diffuse_indirect",
        "diffuse_color",
        "glossy_direct",
        "glossy_indirect",
        "glossy_color",
        "transmission_direct",
        "transmission_indirect",
        "transmission_color",
        "emit",
        "environment",
        "normal",
        "position",
        "z",
    ):
        attr = f"use_pass_{p}"
        if hasattr(vl, attr):
            setattr(vl, attr, True)
    if hasattr(vl, "cycles"):
        for p in ("use_pass_volume_direct", "use_pass_volume_indirect"):
            if hasattr(vl.cycles, p):
                setattr(vl.cycles, p, True)


def _render_pass_dict(scene, wanted, tag):
    """Render all requested Cycles passes via single-layer 32-bit float EXR File Output nodes."""
    import OpenImageIO as oiio

    orig_ng = getattr(scene, "compositing_node_group", None)
    orig_use_comp = scene.render.use_compositing
    scene.render.use_compositing = True
    ng = bpy.data.node_groups.new(f"ee-aov-{tag}", "CompositorNodeTree")
    scene.compositing_node_group = ng
    rl = ng.nodes.new("CompositorNodeRLayers")
    outs = {o.name: o for o in rl.outputs if o.enabled}
    tmp = tempfile.mkdtemp(prefix=f"ee_cyc_{tag}_")
    plan = {}
    for key, (sock_name, comps) in wanted.items():
        sock = outs.get(sock_name)
        if sock is None:
            continue
        fo = ng.nodes.new("CompositorNodeOutputFile")
        fo.format.media_type = "IMAGE"
        fo.format.file_format = "OPEN_EXR"
        fo.format.color_depth = "32"
        fo.format.color_mode = "BW" if comps == 1 else "RGB"
        fo.directory = tmp
        fo.file_name = key
        item_type = "FLOAT" if comps == 1 else ("VECTOR" if sock.type == "VECTOR" else "RGBA")
        fo.file_output_items.new(item_type, "_")
        ng.links.new(sock, fo.inputs[0])
        plan[key] = comps

    scene.render.filepath = os.path.join(tmp, "unused")
    t0 = time.time()
    try:
        bpy.ops.render.render(write_still=False, scene=scene.name)
        elapsed = time.time() - t0
        result = {}
        for key, comps in plan.items():
            files = sorted(glob.glob(os.path.join(tmp, f"{key}*.exr")))
            if not files:
                continue
            inp = oiio.ImageInput.open(files[0])
            spec = inp.spec()
            pix = np.asarray(
                inp.read_image(0, 0, 0, spec.nchannels, oiio.FLOAT),
                dtype=np.float32,
            ).reshape(spec.height, spec.width, spec.nchannels)
            inp.close()
            result[key] = np.ascontiguousarray(pix[:, :, :comps], dtype=np.float32)
        return elapsed, result
    finally:
        scene.compositing_node_group = orig_ng
        bpy.data.node_groups.remove(ng)
        scene.render.use_compositing = orig_use_comp
        for f in glob.glob(os.path.join(tmp, "*")):
            try:
                os.remove(f)
            except OSError:
                pass
        try:
            os.rmdir(tmp)
        except OSError:
            pass


def _apply_camera_pose(scene, cam_spec, e2b):
    cam_ob = scene.camera
    cam_data = cam_ob.data
    pos = Vector(e2b(cam_spec["position"]))
    tgt = Vector(e2b(cam_spec["target"]))
    up_e = cam_spec.get("up") or [0.0, 1.0, 0.0]
    up = Vector(e2b(up_e)).normalized()
    look = (tgt - pos).normalized()
    right = look.cross(up)
    if right.length < 1e-6:
        right = look.cross(Vector((0.0, 0.0, 1.0)))
    right.normalize()
    true_up = right.cross(look).normalized()
    rot = Matrix((
        (right.x, true_up.x, -look.x, pos.x),
        (right.y, true_up.y, -look.y, pos.y),
        (right.z, true_up.z, -look.z, pos.z),
        (0.0, 0.0, 0.0, 1.0),
    ))
    cam_ob.matrix_world = rot
    if "fovDegrees" in cam_spec:
        res_x = float(scene.render.resolution_x)
        res_y = float(scene.render.resolution_y)
        aspect = res_x / max(1.0, res_y)
        fov_y = math.radians(float(cam_spec["fovDegrees"]))
        if cam_data.sensor_fit == "VERTICAL" or (cam_data.sensor_fit == "AUTO" and aspect < 1.0):
            cam_data.sensor_height = 24.0
            cam_data.sensor_width = 24.0 * aspect
            cam_data.lens = 24.0 / (2.0 * math.tan(fov_y * 0.5))
        else:
            cam_data.sensor_width = 36.0
            cam_data.sensor_height = 36.0 / aspect
            cam_data.lens = (36.0 / aspect) / (2.0 * math.tan(fov_y * 0.5))
    if "near" in cam_spec:
        cam_data.clip_start = float(cam_spec["near"])
    if "far" in cam_spec:
        cam_data.clip_end = float(cam_spec["far"])


def _apply_sun_direction(scene, sun_dir_e, e2b):
    """Rotate SUN lamp in Blender so its light arrives from `sun_dir_e` (direction TO sun, EEngine Y-up)."""
    dir_to_sun = Vector(e2b(sun_dir_e)).normalized()
    # Blender SUN illuminates along local -Z, so local +Z points TOWARD the sun.
    q = dir_to_sun.to_track_quat("Z", "Y")
    for ob in bpy.data.objects:
        if ob.type == "LIGHT" and ob.data.type == "SUN":
            ob.rotation_mode = "QUATERNION"
            ob.rotation_quaternion = q


def _save_f32(out_dir, name, arr):
    fn = f"{name}.f32"
    fp = os.path.join(out_dir, fn)
    arr = np.ascontiguousarray(arr, dtype=np.float32)
    arr.astype("<f4").tofile(fp)
    return {"file": fn, "shape": list(arr.shape), "dtype": "float32", "bytes": os.path.getsize(fp)}


def _render_single_aov_bundle(scene, fmod, args, out_dir, frame_index, frame_meta_extra, scene_info=None):
    os.makedirs(out_dir, exist_ok=True)
    _enable_all_cycles_passes(scene)
    settings = fmod.configure_cycles_unbiased(scene, args.samples, args.seed, args.max_bounces)

    wanted_full = {
        "combined": ("Image", 3),
        "diffDir": ("Diffuse Direct", 3),
        "diffInd": ("Diffuse Indirect", 3),
        "diffCol": ("Diffuse Color", 3),
        "glossDir": ("Glossy Direct", 3),
        "glossInd": ("Glossy Indirect", 3),
        "glossCol": ("Glossy Color", 3),
        "transDir": ("Transmission Direct", 3),
        "transInd": ("Transmission Indirect", 3),
        "transCol": ("Transmission Color", 3),
        "volDir": ("Volume Direct", 3),
        "volInd": ("Volume Indirect", 3),
        "emit": ("Emission", 3),
        "env": ("Environment", 3),
        "normal_b": ("Normal", 3),
        "position_b": ("Position", 3),
        "depth_view_z": ("Depth", 1),
    }
    full_sec, raw = _render_pass_dict(scene, wanted_full, f"f{frame_index}_full")
    h, w, _ = raw["combined"].shape

    z3 = lambda k: raw[k] if k in raw else np.zeros((h, w, 3), dtype=np.float32)
    diff_total = (z3("diffDir") + z3("diffInd")) * z3("diffCol")
    spec_total = (z3("glossDir") + z3("glossInd")) * z3("glossCol")
    trans_total = (z3("transDir") + z3("transInd")) * z3("transCol")
    vol_total = z3("volDir") + z3("volInd")
    emit = z3("emit")
    env = z3("env")
    combined = raw["combined"]

    reconstructed = diff_total + spec_total + trans_total + vol_total + emit + env
    closure_abs = np.abs(reconstructed - combined)
    closure_max_abs = float(closure_abs.max())
    closure_mean_abs = float(closure_abs.mean())
    closure_max_rel = float((closure_abs / np.maximum(np.abs(combined), 1.0)).max())
    if closure_max_rel > 1e-3 or closure_mean_abs > 1e-3:
        raise RuntimeError(
            f"Cycles AOV self-closure violation: maxRel={closure_max_rel:.6g}, maxAbs={closure_max_abs:.6g}, meanAbs={closure_mean_abs:.6g}"
        )

    # Coordinate conversion Blender Z-up -> EEngine Y-up
    normal_e = b2e_array(z3("normal_b"))
    n_len = np.linalg.norm(normal_e, axis=-1, keepdims=True)
    normal_e = np.where(n_len > 1e-4, normal_e / np.maximum(n_len, 1e-8), 0.0).astype(np.float32)
    pos_b = z3("position_b")
    pos_e = b2e_array(pos_b)
    depth_vz = raw["depth_view_z"][..., 0] if "depth_view_z" in raw else np.full((h, w), 1e10, dtype=np.float32)
    valid_geo = np.isfinite(depth_vz) & (depth_vz > 0.0) & (depth_vz < 1e6)
    cam_pos_b = np.array(scene.camera.matrix_world.translation, dtype=np.float32)
    depth_eucl = np.where(valid_geo, np.linalg.norm(pos_b - cam_pos_b[None, None, :], axis=-1), 0.0).astype(np.float32)
    depth_vz_clean = np.where(valid_geo, depth_vz, 0.0).astype(np.float32)

    channels = {}
    def record(key, arr, kind, units, equation):
        entry = _save_f32(out_dir, f"ref.{key}", arr)
        entry.update({
            "kind": kind,
            "units": units,
            "equation": equation,
            "provenance": "independent_replay",
            "frameIndex": int(frame_index),
            "colorSpace": "linear Rec.709 (exposure=1.0)" if kind in ("radiance", "albedo") else "metric/vector",
            "coordinateSpace": "EEngine right-handed Y-up",
        })
        channels[key] = entry

    record("combined", combined, "radiance", "W/(sr*m^2) linear Rec.709", "Cycles Image (Combined)")
    record("albedo_diffuse", z3("diffCol"), "albedo", "linear reflectance [0,1]", "Cycles Diffuse Color")
    record("glossy_color", z3("glossCol"), "albedo", "linear reflectance [0,1]", "Cycles Glossy Color")
    record("shading_normal", normal_e, "normal", "unit world vector", "b2e(Cycles Normal)")
    record("world_position", pos_e, "position", "meters world", "b2e(Cycles Position)")
    record("depth_euclidean", depth_eucl[..., None], "depth", "meters ray distance", "length(Position - CamPos) where Depth<1e6")
    record("depth_view_z", depth_vz_clean[..., None], "depth", "meters view Z", "Cycles Depth pass where Depth<1e6")
    record("diffuse_total", diff_total, "radiance", "linear Rec.709", "(DiffuseDirect + DiffuseIndirect) * DiffuseColor")
    record("specular_total", spec_total, "radiance", "linear Rec.709", "(GlossyDirect + GlossyIndirect) * GlossyColor")
    record("transmission_total", trans_total, "radiance", "linear Rec.709", "(TransmissionDirect + TransmissionIndirect) * TransmissionColor")
    record("volume_total", vol_total, "radiance", "linear Rec.709", "VolumeDirect + VolumeIndirect")
    record("emissive", emit, "radiance", "linear Rec.709", "Cycles Emission")
    record("environment", env, "radiance", "linear Rec.709", "Cycles Environment")

    direct_sec = 0.0
    if args.split_direct:
        # Exact 0-bounce world-black direct pass so direct_diffuse / direct_specular
        # exclude world sky & multi-bounce, matching EEngine term_sun + term_local vs term_diff_ind + term_spec_ind.
        orig_world = scene.world
        orig_bounces = {
            "max_bounces": scene.cycles.max_bounces,
            "diffuse_bounces": scene.cycles.diffuse_bounces,
            "glossy_bounces": scene.cycles.glossy_bounces,
            "transmission_bounces": scene.cycles.transmission_bounces,
            "volume_bounces": scene.cycles.volume_bounces,
            "samples": scene.cycles.samples,
        }
        black_world = bpy.data.worlds.new("ee_black_world_direct_only")
        black_world.use_nodes = True
        bg = black_world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.0, 0.0, 0.0, 1.0)
            bg.inputs[1].default_value = 0.0
        # If the scene puts the sun inside an authored world sky (`world.solarDisc`) without a separate SUN lamp,
        # spawn a matched temporary SUN lamp during the 0-bounce black-world direct pass so direct_diffuse /
        # direct_specular capture exact solar direct lighting (matching EEngine term_sun + term_local).
        temp_sun_ob = None
        temp_sun_data = None
        has_sun_lamp = any(ob.type == "LIGHT" and ob.data.type == "SUN" for ob in bpy.data.objects)
        solar_disc = (scene_info or {}).get("world", {}).get("solarDisc")
        if not has_sun_lamp and solar_disc and solar_disc.get("direction") and solar_disc.get("irradiance"):
            irr = [max(0.0, float(v)) for v in solar_disc["irradiance"]]
            max_irr = max(irr)
            if max_irr > 0.0:
                temp_sun_data = bpy.data.lights.new("ee_temp_solar_disc_direct", "SUN")
                temp_sun_data.color = (irr[0] / max_irr, irr[1] / max_irr, irr[2] / max_irr)
                temp_sun_data.energy = max_irr
                temp_sun_data.angle = float(solar_disc.get("angularDiameter", math.radians(0.53)))
                temp_sun_ob = bpy.data.objects.new(temp_sun_data.name, temp_sun_data)
                d = Vector(fmod.e2b(solar_disc["direction"])).normalized()
                temp_sun_ob.rotation_mode = "QUATERNION"
                temp_sun_ob.rotation_quaternion = d.to_track_quat("Z", "Y")
                bpy.context.collection.objects.link(temp_sun_ob)
        try:
            scene.world = black_world
            scene.cycles.max_bounces = 0
            scene.cycles.diffuse_bounces = 0
            scene.cycles.glossy_bounces = 0
            scene.cycles.transmission_bounces = 0
            scene.cycles.volume_bounces = 0
            scene.cycles.samples = int(args.direct_samples)
            wanted_dir = {
                "diffDir": ("Diffuse Direct", 3),
                "diffCol": ("Diffuse Color", 3),
                "glossDir": ("Glossy Direct", 3),
                "glossCol": ("Glossy Color", 3),
            }
            direct_sec, raw_dir = _render_pass_dict(scene, wanted_dir, f"f{frame_index}_dir")
        finally:
            if temp_sun_ob is not None:
                bpy.data.objects.remove(temp_sun_ob, do_unlink=True)
            if temp_sun_data is not None:
                bpy.data.lights.remove(temp_sun_data)
            scene.world = orig_world
            bpy.data.worlds.remove(black_world)
            for k, v in orig_bounces.items():
                setattr(scene.cycles, k, v)

        dir_diff = raw_dir["diffDir"] * raw_dir["diffCol"]
        dir_spec = raw_dir["glossDir"] * raw_dir["glossCol"]
        ind_diff = diff_total - dir_diff
        ind_spec = spec_total - dir_spec
        record("direct_diffuse", dir_diff, "radiance", "linear Rec.709", "Cycles(0-bounce, world=0) DiffuseDirect * DiffuseColor")
        record("direct_specular", dir_spec, "radiance", "linear Rec.709", "Cycles(0-bounce, world=0) GlossyDirect * GlossyColor")
        record("indirect_diffuse", ind_diff, "radiance", "linear Rec.709", "diffuse_total - direct_diffuse (exact Sky + MultiBounce)")
        record("indirect_specular", ind_spec, "radiance", "linear Rec.709", "specular_total - direct_specular (exact Sky + MultiBounce)")

    cam_pos_e = [float(cam_pos_b[0]), float(cam_pos_b[2]), -float(cam_pos_b[1])]
    meta = {
        "protocol": "eengine-cycles-aov-bundle-v1",
        "provenance": "independent_replay",
        "sceneId": args.scene_id,
        "blenderVersion": bpy.app.version_string.split()[0],
        "width": int(w),
        "height": int(h),
        "frameIndex": int(frame_index),
        "samples": int(args.samples),
        "directSamples": int(args.direct_samples) if args.split_direct else 0,
        "splitDirect": bool(args.split_direct),
        "seed": int(args.seed),
        "maxBounces": int(args.max_bounces),
        "colorSpace": "linear Rec.709",
        "exposure": 1.0,
        "cameraPositionEEngine": [round(v, 5) for v in cam_pos_e],
        "coordinateSpace": "EEngine right-handed Y-up (converted via b2e(bx,by,bz)=(bx,bz,-by))",
        "closureVerification": {
            "equation": "(DiffDir+DiffInd)*DiffCol + (GlossDir+GlossInd)*GlossCol + (TransDir+TransInd)*TransCol + VolDir+VolInd + Emit + Env == Combined",
            "maxAbsError": closure_max_abs,
            "maxRelError": closure_max_rel,
            "meanAbsError": closure_mean_abs,
            "passed": closure_max_rel <= 1e-3 and closure_mean_abs <= 1e-3,
        },
        "renderSeconds": {"full": round(full_sec, 3), "directSplit": round(direct_sec, 3)},
        "settings": settings,
        "channels": channels,
        **frame_meta_extra,
    }
    with open(os.path.join(out_dir, "cycles_aov_meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
        f.write("\n")
    return meta


def main():
    args = parse_args()
    fmod = _load_flagship_module()
    with open(args.scene_info, "r", encoding="utf-8") as f:
        scene_info = json.load(f)
    scene = _build_canonical_with_extensions(fmod, scene_info, os.path.abspath(args.glb), args.scene_info)
    if args.width > 0 and args.height > 0:
        scene.render.resolution_x = int(args.width)
        scene.render.resolution_y = int(args.height)
    device = fmod.setup_device(scene, args.cpu, args.backend)

    os.makedirs(args.out_dir, exist_ok=True)
    if args.timeline:
        with open(args.timeline, "r", encoding="utf-8") as f:
            tl = json.load(f)
        frames_out = []
        for entry in tl["frames"]:
            idx = int(entry["frameIndex"])
            if entry.get("camera"):
                _apply_camera_pose(scene, entry["camera"], fmod.e2b)
            if entry.get("sunDirectionWorld"):
                _apply_sun_direction(scene, entry["sunDirectionWorld"], fmod.e2b)
            fdir = os.path.join(args.out_dir, f"frame_{idx:04d}")
            fmeta = _render_single_aov_bundle(
                scene, fmod, args, fdir, idx,
                {"device": device, "timeSec": entry.get("timeSec"), "cameraPose": entry.get("camera"), "sunDirectionWorld": entry.get("sunDirectionWorld")},
                scene_info=scene_info,
            )
            frames_out.append({"frameIndex": idx, "dir": f"frame_{idx:04d}", "closureMaxAbs": fmeta["closureVerification"]["maxAbsError"]})
            print(f"[cycles-aov] dynamic frame {idx} done closure={fmeta['closureVerification']['maxAbsError']:.2e}", flush=True)
        with open(os.path.join(args.out_dir, "cycles_timeline_meta.json"), "w", encoding="utf-8") as f:
            json.dump({"protocol": "eengine-cycles-timeline-v1", "sceneId": args.scene_id, "device": device, "frames": frames_out}, f, indent=2)
    else:
        glb_abs = os.path.abspath(args.glb)
        si_abs = os.path.abspath(args.scene_info)
        def _sha256_file(fp):
            h_obj = hashlib.sha256()
            with open(fp, "rb") as fh:
                for chunk in iter(lambda: fh.read(1 << 20), b""):
                    h_obj.update(chunk)
            return h_obj.hexdigest()
        glb_sha = _sha256_file(glb_abs)
        si_sha = _sha256_file(si_abs)
        cams = scene_info.get("cameras") if isinstance(scene_info.get("cameras"), list) else []
        active_cam = next((c for c in cams if isinstance(c, dict) and c.get("active") is True), None)
        if active_cam is None and cams and isinstance(cams[0], dict):
            active_cam = cams[0]
        cam_view = str(
            (active_cam.get("id") if active_cam else None)
            or (scene_info.get("camera") or {}).get("name")
            or (scene.camera.name if scene.camera else "")
            or "default"
        )
        id_payload = json.dumps({
            "cameraView": cam_view,
            "directSamples": int(args.direct_samples) if args.split_direct else 0,
            "exposure": "1.000",
            "glbSha256": glb_sha,
            "height": int(scene.render.resolution_y),
            "maxBounces": int(args.max_bounces),
            "samples": int(args.samples),
            "sceneId": str(args.scene_id),
            "sceneInfoSha256": si_sha,
            "seed": int(args.seed),
            "splitDirect": bool(args.split_direct),
            "width": int(scene.render.resolution_x),
        }, sort_keys=True, separators=(",", ":"))
        ref_id_hash = hashlib.sha256(id_payload.encode("utf-8")).hexdigest()
        meta = _render_single_aov_bundle(
            scene,
            fmod,
            args,
            args.out_dir,
            0,
            {
                "device": device,
                "cameraView": cam_view,
                "glbSha256": glb_sha,
                "sceneInfoSha256": si_sha,
                "referenceIdentityHash": ref_id_hash,
            },
            scene_info=scene_info,
        )
        print(
            f"[cycles-aov] DONE {args.scene_id} {meta['width']}x{meta['height']} "
            f"closureMaxAbs={meta['closureVerification']['maxAbsError']:.2e} "
            f"sec={meta['renderSeconds']['full']}+{meta['renderSeconds']['directSplit']}",
            flush=True,
        )


if __name__ == "__main__":
    main()
