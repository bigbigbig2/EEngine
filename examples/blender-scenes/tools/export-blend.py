#!/usr/bin/env python3
"""
Headless CPU-only Blender 5.3+ exporter for EEngine offline cooking:
1. Resolves linked libraries and missing relative textures across `--source-root`.
2. Extracts `scene-meta.json` (cameras, lights with physical Blender->EEngine unit conversion,
   world/sky metadata, original view_settings) in EEngine +Y-up coordinates.
3. Normalizes legacy Cycles node graphs (MixShader/Diffuse/Anisotropic/Glossy/Glass/Emission)
   and wrapped Principled graphs (HueSaturation/RGBCurve/Bump) into clean glTF-exportable
   Principled BSDF materials (including fast NumPy Sobel Bump->NormalMap conversion).
4. Materializes depsgraph instances (linked collections + particle systems) into a clean
   deduplicated scene with shared Mesh data blocks, then exports binary `.glb` (+Y up).

Zero Cycles render passes are executed.
"""
import argparse
import hashlib
import json
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector


def safe_name(obj, fallback="item"):
    if obj is None:
        return fallback
    try:
        n = obj.name
        return n if isinstance(n, str) and n else fallback
    except Exception:
        return f"{fallback}_{id(obj) & 0xffff:x}"


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--scene-id", required=True)
    p.add_argument("--source-root", required=True)
    p.add_argument("--out-glb", required=True)
    p.add_argument("--out-meta", required=True)
    p.add_argument("--max-per-emitter", type=int, default=0)
    return p.parse_args(argv)


def b2e_vec(v):
    """Blender Z-up right-handed -> EEngine / glTF Y-up right-handed: (x, y, z) -> (x, z, -y)."""
    return [float(v[0]), float(v[2]), float(-v[1])]


def blackbody_to_rgb(kelvin):
    """Approximate Planckian locus RGB normalized to max=1 (Tanner Helland / CIE approximation)."""
    t = max(1000.0, min(40000.0, float(kelvin))) / 100.0
    if t <= 66.0:
        r = 1.0
        g = max(0.0, min(1.0, (99.4708025861 * math.log(max(t, 1.0)) - 161.1195681661) / 255.0))
        if t <= 19.0:
            b = 0.0
        else:
            b = max(0.0, min(1.0, (138.5177312231 * math.log(t - 10.0) - 305.0447927307) / 255.0))
    else:
        r = max(0.0, min(1.0, (329.698727446 * ((t - 60.0) ** -0.1332047592)) / 255.0))
        g = max(0.0, min(1.0, (288.1221695283 * ((t - 60.0) ** -0.0755148492)) / 255.0))
        b = 1.0
    # Convert approx sRGB to linear
    lin = [pow(c, 2.2) for c in (r, g, b)]
    mx = max(max(lin), 1e-6)
    return [c / mx for c in lin]


# Cycles 5.3 scene-linear Rec.709 Blackbody node approximation.
# Numerical coefficients: Blender Foundation (2011–2022), Apache-2.0,
# kernel/tables.h and kernel/svm/math_util.h in the bundled Cycles source.
# The authored node radiance is NOT normalized to max=1; the existing
# light color×energy ABI must keep both its chromaticity and magnitude.
_CYCLES_BLACKBODY_R = (
    (1.61919106e3, -2.05010916e-3, 5.02995757),
    (2.48845471e3, -1.11330907e-3, 3.22621544),
    (3.34143193e3, -4.86551192e-4, 1.76486769),
    (4.09461742e3, -1.27446582e-4, 7.25731635e-1),
    (4.67028036e3, 2.91258199e-5, 1.26703442e-1),
    (4.59509185e3, 2.87495649e-5, 1.50345020e-1),
    (3.78717450e3, 9.35907826e-6, 3.99075871e-1),
)
_CYCLES_BLACKBODY_G = (
    (-4.88999748e2, 6.04330754e-4, -7.55807526e-2),
    (-7.55994277e2, 3.16730098e-4, 4.78306139e-1),
    (-1.02363977e3, 1.20223470e-4, 9.36662319e-1),
    (-1.26571316e3, 4.87340896e-6, 1.27054498),
    (-1.42529332e3, -4.01150431e-5, 1.43972784),
    (-1.17554822e3, -2.16378048e-5, 1.30408023),
    (-5.00799571e2, -4.59832026e-6, 1.09098763),
)
_CYCLES_BLACKBODY_B = (
    (5.96945309e-11, -4.85742887e-8, -9.70622247e-5, -4.07936148e-3),
    (2.40430366e-11, 5.55021075e-8, -1.98503712e-4, 2.89312858e-2),
    (-1.40949732e-11, 1.89878968e-7, -3.56632824e-4, 9.10767778e-2),
    (-3.61460868e-11, 2.84822009e-7, -4.93211319e-4, 1.56723440e-1),
    (-1.97075738e-11, 1.75359352e-7, -2.50542825e-4, -2.22783266e-2),
    (-1.61997957e-13, -1.64216008e-8, 3.86216271e-4, -7.38077418e-1),
    (6.72650283e-13, -2.73078809e-8, 4.24098264e-4, -7.52335691e-1),
)


def cycles_light_blackbody_rgb(kelvin):
    t = float(kelvin)
    if not math.isfinite(t):
        raise ValueError("Non-finite authored Blackbody temperature")
    if t < 800:
        return [5.413294490189271, 0.0, 0.0]
    if t >= 12000:
        return [0.8262954810464208, 0.9945080501520986, 1.566307710274283]
    i = sum(t >= limit for limit in (965, 1167, 1449, 1902, 3315, 6365))
    r, g, b = _CYCLES_BLACKBODY_R[i], _CYCLES_BLACKBODY_G[i], _CYCLES_BLACKBODY_B[i]
    return [
        max(0.0, r[0] / t + r[1] * t + r[2]),
        max(0.0, g[0] / t + g[1] * t + g[2]),
        max(0.0, ((b[0] * t + b[1]) * t + b[2]) * t + b[3]),
    ]


def relink_images(source_root):
    """Index all image files under source_root and relink missing or relative linked-library images."""
    exts = {".png", ".jpg", ".jpeg", ".tga", ".bmp", ".tif", ".tiff", ".webp", ".hdr", ".exr"}
    file_index = {}
    for dirpath, _dirnames, filenames in os.walk(source_root):
        for fn in filenames:
            ext = os.path.splitext(fn)[1].lower()
            if ext in exts:
                key = fn.lower()
                if key not in file_index:
                    file_index[key] = os.path.join(dirpath, fn)

    fixed = 0
    still_missing = []
    for img in bpy.data.images:
        if img.name in ("Render Result", "Viewer Node") or img.source == "GENERATED":
            continue
        if img.packed_file is not None:
            continue
        # Resolve relative to linked library first if present
        abs_path = ""
        if img.filepath:
            abs_path = bpy.path.abspath(img.filepath, library=img.library)
        if abs_path and os.path.exists(abs_path):
            if img.filepath != abs_path:
                img.filepath = abs_path
            try:
                img.reload()
            except Exception:
                pass
            continue
        # Search by basename in source_root
        candidates = []
        if img.filepath:
            candidates.append(os.path.basename(img.filepath.replace("\\", "/")))
        candidates.append(img.name)
        # Strip Blender .001 suffix
        base_no_num = img.name.rsplit(".", 1)[0] if len(img.name.rsplit(".", 1)) == 2 and img.name.rsplit(".", 1)[1].isdigit() else img.name
        candidates.append(base_no_num)
        found = None
        for cand in candidates:
            if cand and cand.lower() in file_index:
                found = file_index[cand.lower()]
                break
        if found:
            img.filepath = found
            try:
                img.reload()
                fixed += 1
            except Exception:
                still_missing.append(img.name)
        else:
            still_missing.append(img.name)
    return fixed, still_missing


def camera_vertical_fov_deg(cam_data, aspect=16.0 / 9.0):
    lens = float(cam_data.lens)
    sw = float(cam_data.sensor_width)
    sh = float(cam_data.sensor_height)
    fit = cam_data.sensor_fit
    sensor = sh if fit == "VERTICAL" else sw
    if fit == "HORIZONTAL" or (fit == "AUTO" and aspect >= 1.0):
        sensor /= aspect
    return math.degrees(2.0 * math.atan(sensor / (2.0 * lens)))


def extract_light_node_modulation(ld):
    """Extract extra Emission strength and color (incl. Blackbody) from Cycles light node trees."""
    strength = 1.0
    color = [1.0, 1.0, 1.0]
    falloff = None
    issue = None
    if not getattr(ld, "use_nodes", False) or ld.node_tree is None:
        return strength, color, falloff, issue
    nt = ld.node_tree
    em = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeEmission"), None)
    if em is None:
        return strength, color, falloff, issue
    # Strength (follow simple LightFalloff if linked)
    st_in = em.inputs["Strength"]
    if st_in.is_linked:
        src = st_in.links[0].from_node
        if src.bl_idname == "ShaderNodeLightFalloff":
            strength = float(src.inputs["Strength"].default_value)
            smooth = float(src.inputs["Smooth"].default_value)
            socket = st_in.links[0].from_socket
            if (socket.name != "Quadratic" or src.inputs["Strength"].is_linked
                    or src.inputs["Smooth"].is_linked or not math.isfinite(smooth) or smooth < 0):
                issue = "unsupported-falloff-" + socket.name
            elif smooth > 0:
                if ld.type in ("POINT", "SPOT", "AREA"):
                    falloff = {"kind": "quadratic-smooth", "smooth": smooth}
                else:
                    issue = "quadratic-smooth-nonfinite-emitter"
        elif src.bl_idname == "ShaderNodeValue":
            strength = float(src.outputs[0].default_value)
        else:
            strength = float(st_in.default_value)
    else:
        strength = float(st_in.default_value)
    # Color
    col_in = em.inputs["Color"]
    if col_in.is_linked:
        src = col_in.links[0].from_node
        if src.bl_idname == "ShaderNodeBlackbody":
            color = cycles_light_blackbody_rgb(src.inputs["Temperature"].default_value)
        elif src.bl_idname == "ShaderNodeRGB":
            c = src.outputs[0].default_value
            color = [float(c[0]), float(c[1]), float(c[2])]
    else:
        c = col_in.default_value
        color = [float(c[0]), float(c[1]), float(c[2])]
    return strength, color, falloff, issue


def bake_world_equirect_hdr(orig_scene, out_hdr_path, width=1024, height=512):
    """Bake Blender's exact World shader (e.g., mixed Sky + Sunset ImageTexture) into a Radiance .hdr
    with orientation matching Blender's ShaderNodeTexEnvironment (PANO +X forward, +Z up)."""
    bs = bpy.data.scenes.new("__EEngineBakeWorld")
    bs.world = orig_scene.world
    cd = bpy.data.cameras.new("__EEnginePanoCam")
    cd.type = "PANO"
    cd.panorama_type = "EQUIRECTANGULAR"
    cd.latitude_min = -math.pi * 0.5
    cd.latitude_max = math.pi * 0.5
    cd.longitude_min = -math.pi
    cd.longitude_max = math.pi
    co = bpy.data.objects.new("__EEnginePanoCam", cd)
    co.rotation_euler = (math.pi * 0.5, 0.0, -math.pi * 0.5)
    bs.collection.objects.link(co)
    bs.camera = co
    bs.render.engine = "CYCLES"
    bs.cycles.device = "CPU"
    bs.cycles.samples = 1
    bs.cycles.use_denoising = False
    bs.cycles.use_adaptive_sampling = False
    bs.render.resolution_x = int(width)
    bs.render.resolution_y = int(height)
    bs.render.resolution_percentage = 100
    bs.render.use_compositing = False
    bs.render.image_settings.file_format = "HDR"
    os.makedirs(os.path.dirname(os.path.abspath(out_hdr_path)), exist_ok=True)
    bs.render.filepath = os.path.abspath(out_hdr_path)
    try:
        bpy.ops.render.render(write_still=True, scene=bs.name)
    finally:
        bpy.data.scenes.remove(bs)
        bpy.data.objects.remove(co, do_unlink=True)
        bpy.data.cameras.remove(cd, do_unlink=True)


def extract_scene_meta(scene, scene_id, out_meta_path=None):
    res_x = max(1, int(scene.render.resolution_x))
    res_y = max(1, int(scene.render.resolution_y))
    pixel_aspect = [float(scene.render.pixel_aspect_x), float(scene.render.pixel_aspect_y)]
    aspect = res_x * pixel_aspect[0] / (res_y * pixel_aspect[1])
    issues = []
    if scene.use_nodes:
        issues.append("source-compositor-unverified")

    cameras = []
    for obj in scene.objects:
        if obj.type != "CAMERA":
            continue
        cd = obj.data
        mw = obj.matrix_world
        pos_b = mw.translation
        fwd_b = (mw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
        tgt_b = pos_b + fwd_b * 5.0
        fit = str(cd.sensor_fit)
        sx, sy = float(cd.shift_x), float(cd.shift_y)
        vertical_fit = fit == "VERTICAL" or (fit == "AUTO" and aspect < 1.0)
        shift_ndc = (
            [round(2.0 * sx / aspect, 8), round(2.0 * sy, 8)]
            if vertical_fit
            else [round(2.0 * sx, 8), round(2.0 * sy * aspect, 8)]
        )
        cameras.append({
            "id": obj.name,
            "label": obj.name,
            "active": scene.camera == obj,
            "position": b2e_vec(pos_b),
            "target": b2e_vec(tgt_b),
            "up": b2e_vec((mw.to_3x3() @ Vector((0.0, 1.0, 0.0))).normalized()),
            "projection": cd.type,
            "sensorFit": fit,
            "shift": [sx, sy],
            "shiftNdc": shift_ndc,
            "dof": bool(cd.dof.use_dof),
            "fovDegrees": camera_vertical_fov_deg(cd, aspect),
            "near": float(cd.clip_start),
            "far": float(cd.clip_end),
        })
    # Ensure active camera comes first
    cameras.sort(key=lambda c: (0 if c["active"] else 1, c["id"]))

    lights = []
    sun_info = None
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for inst in depsgraph.object_instances:
        obj = inst.object
        if obj is None or obj.type != "LIGHT" or obj.hide_render:
            continue
        ld = obj.data
        if bool(getattr(ld, "is_portal", False)):
            continue
        light_name = (
            f"{safe_name(inst.parent, 'inst')}__{obj.name}"
            if inst.is_instance and inst.parent is not None
            else obj.name
        )
        if getattr(ld, "use_nodes", False):
            issues.append("light-node-modulation-unverified:" + light_name)
        if not getattr(ld, "normalize", True):
            issues.append("unnormalized-emitter:" + light_name)
        node_strength, node_color, falloff, falloff_issue = extract_light_node_modulation(ld)
        if falloff_issue:
            issues.append("light-falloff-unverified:" + light_name + ":" + falloff_issue)
        col = [float(ld.color[i]) * node_color[i] for i in range(3)]
        eff_energy = float(ld.energy) * node_strength
        # Blender light datablock RGB is bounded; move any HDR factor into
        # the existing energy scalar instead of clamping/normalizing radiance.
        color_scale = max(1.0, *col)
        if color_scale > 1.0:
            col = [c / color_scale for c in col]
            eff_energy *= color_scale
        if eff_energy <= 0:
            continue
        mw = inst.matrix_world
        rot = mw.to_3x3().normalized()
        emit_dir_b = (rot @ Vector((0.0, 0.0, -1.0))).normalized()
        right_b = (rot @ Vector((1.0, 0.0, 0.0))).normalized()
        up_b = (rot @ Vector((0.0, 1.0, 0.0))).normalized()
        pos_e = b2e_vec(mw.translation)
        scale_vec = mw.to_scale()

        if ld.type == "SUN":
            dir_to_sun_e = b2e_vec(-emit_dir_b)
            nlen = math.hypot(*dir_to_sun_e) or 1.0
            dir_to_sun_e = [x / nlen for x in dir_to_sun_e]
            if sun_info is not None:
                issues.append("multiple-suns")
            if not ld.use_shadow:
                issues.append("unshadowed-sun")
            sun_rec = {
                "angularDiameter": float(ld.angle),
                "name": light_name,
                "directionToSun": [round(x, 6) for x in dir_to_sun_e],
                "color": col,
                "energy": eff_energy,
            }
            if sun_info is None or eff_energy > sun_info["energy"]:
                sun_info = sun_rec
        elif ld.type == "POINT":
            lights.append({
                "name": light_name,
                "type": "point",
                **({"radiometricFalloff": falloff} if falloff else {}),
                "position": pos_e,
                "castsShadow": bool(ld.use_shadow),
                "color": col,
                "intensity": eff_energy / (4.0 * math.pi),
                "radius": float(ld.shadow_soft_size),
            })
        elif ld.type == "SPOT":
            half_angle = float(ld.spot_size) * 0.5
            cone = math.cos(half_angle)
            penumbra = 1.0 - math.acos(cone + float(ld.spot_blend) * (1.0 - cone)) / half_angle
            lights.append({
                "name": light_name,
                "type": "spot",
                **({"radiometricFalloff": falloff} if falloff else {}),
                "position": pos_e,
                "castsShadow": bool(ld.use_shadow),
                "direction": [round(x, 6) for x in b2e_vec(emit_dir_b)],
                "color": col,
                "intensity": eff_energy / (4.0 * math.pi),
                "angle": half_angle,
                "penumbra": penumbra,
                "radius": float(ld.shadow_soft_size),
            })
        elif ld.type == "AREA":
            shape = getattr(ld, "shape", "SQUARE")
            if shape not in ("SQUARE", "RECTANGLE"):
                issues.append("area-shape:" + shape)
            w = float(getattr(ld, "size", 1.0)) * abs(float(scale_vec.x))
            h = float(getattr(ld, "size_y", w) if shape in ("RECTANGLE", "ELLIPSE") else getattr(ld, "size", 1.0)) * abs(float(scale_vec.y))
            lights.append({
                "name": light_name,
                "type": "rect",
                **({"radiometricFalloff": falloff} if falloff else {}),
                "position": pos_e,
                "castsShadow": bool(ld.use_shadow),
                "direction": [round(x, 6) for x in b2e_vec(emit_dir_b)],
                "right": [round(x, 6) for x in b2e_vec(right_b)],
                "up": [round(x, 6) for x in b2e_vec(up_b)],
                "width": w,
                "height": h,
                "color": col,
                "intensity": eff_energy,
            })

    world_meta = {"kind": "background", "color": list(scene.world.color) if scene.world else [0.0] * 3, "strength": 1.0}
    if scene.world and scene.world.use_nodes and scene.world.node_tree:
        wnt = scene.world.node_tree
        output = next((node for node in wnt.nodes if node.bl_idname == "ShaderNodeOutputWorld" and node.is_active_output), None)
        def linked_input(node, key):
            socket = node.inputs[key] if node and key in node.inputs else None
            return socket.links[0].from_node if socket and socket.is_linked else None
        def collect_world_backgrounds(node, weight=1.0, visited=None, out=None):
            if out is None:
                out = []
            if visited is None:
                visited = set()
            if node is None or node in visited:
                return out
            visited.add(node)
            if node.bl_idname == "NodeReroute":
                return collect_world_backgrounds(linked_input(node, 0), weight, visited, out)
            if node.bl_idname == "ShaderNodeMixShader":
                fac_sock = node.inputs[0]
                fac = max(0.0, min(1.0, float(fac_sock.default_value))) if not fac_sock.is_linked else 0.5
                s1 = node.inputs[1].links[0].from_node if len(node.inputs) > 1 and node.inputs[1].is_linked else None
                s2 = node.inputs[2].links[0].from_node if len(node.inputs) > 2 and node.inputs[2].is_linked else None
                if s1 is not None:
                    collect_world_backgrounds(s1, weight * (1.0 - fac), visited, out)
                if s2 is not None:
                    collect_world_backgrounds(s2, weight * fac, visited, out)
                return out
            if node.bl_idname == "ShaderNodeAddShader":
                for idx in (0, 1):
                    if len(node.inputs) > idx and node.inputs[idx].is_linked:
                        collect_world_backgrounds(node.inputs[idx].links[0].from_node, weight, visited, out)
                return out
            if node.bl_idname == "ShaderNodeBackground":
                out.append((node, weight))
            return out

        surf_node = linked_input(output, "Surface")
        if linked_input(output, "Volume"):
            issues.append("world-volume")
        world_meta = {"kind": "unsupported"}
        bg_branches = collect_world_backgrounds(surf_node)
        sky_branch = None
        img_branch = None
        solid_branch = None
        for bn, bw in bg_branches:
            if linked_input(bn, "Strength"):
                issues.append("world-strength-node:" + safe_name(bn, "bg"))
                continue
            col_node = linked_input(bn, "Color")
            if col_node and col_node.bl_idname == "ShaderNodeTexSky":
                sky_branch = (bn, col_node, bw)
            elif col_node and col_node.bl_idname in ("ShaderNodeTexImage", "ShaderNodeTexEnvironment"):
                img_branch = (bn, col_node, bw)
            elif col_node is None:
                solid_branch = (bn, bw)
        if img_branch is not None and out_meta_path:
            env_filename = "world-env.hdr"
            env_path = os.path.join(os.path.dirname(os.path.abspath(out_meta_path)), env_filename)
            bake_world_equirect_hdr(scene, env_path, width=1024, height=512)
            print(f"[export] Baked mixed World shader to {env_path}", flush=True)
            world_meta = {
                "kind": "environment-map",
                "file": env_filename,
                "strength": 1.0,
            }
            if sky_branch is not None:
                _, sky_node, _ = sky_branch
                elev = float(getattr(sky_node, "sun_elevation", math.radians(45.0)))
                rot = float(getattr(sky_node, "sun_rotation", 0.0))
                cos_e = math.cos(elev)
                # Blender Nishita/Single-Scattering azimuth: 0° = +Y (North), 90° = +X (East), 180° = -Y (South).
                sb = Vector((math.sin(rot) * cos_e, math.cos(rot) * cos_e, math.sin(elev))).normalized()
                if sky_node.sky_type in ("PREETHAM", "HOSEK_WILKIE"):
                    sb = Vector(sky_node.sun_direction).normalized()
                    elev = math.asin(max(-1.0, min(1.0, float(sb.z))))
                world_meta["skyType"] = str(getattr(sky_node, "sky_type", "NISHITA"))
                world_meta["sunElevationDeg"] = round(math.degrees(elev), 2)
                world_meta["directionToSun"] = [round(x, 6) for x in b2e_vec(sb)]
        elif sky_branch is not None:
            bg_node, sky_node, branch_w = sky_branch
            elev = float(getattr(sky_node, "sun_elevation", math.radians(45.0)))
            rot = float(getattr(sky_node, "sun_rotation", 0.0))
            cos_e = math.cos(elev)
            # Blender Nishita/Single-Scattering azimuth: 0° = +Y (North), 90° = +X (East), 180° = -Y (South).
            sb = Vector((math.sin(rot) * cos_e, math.cos(rot) * cos_e, math.sin(elev))).normalized()
            if sky_node.sky_type in ("PREETHAM", "HOSEK_WILKIE"):
                sb = Vector(sky_node.sun_direction).normalized()
                elev = math.asin(max(-1.0, min(1.0, float(sb.z))))
                rot = math.atan2(float(sb.x), float(sb.y))
            dir_e = b2e_vec(sb)
            eff_strength = float(bg_node.inputs["Strength"].default_value) * branch_w
            if img_branch is not None:
                _, img_node, img_w = img_branch
                issues.append(f"world-mix-image-sky:{safe_name(img_node.image, 'image')}@{round(img_w, 3)}")
            world_meta = {
                "kind": "physical-sky",
                "skyType": str(getattr(sky_node, "sky_type", "NISHITA")),
                "sunElevationDeg": round(math.degrees(elev), 2),
                "sunRotationDeg": round(math.degrees(rot), 2),
                "directionToSun": [round(x, 6) for x in dir_e],
                "sunIntensity": round(float(getattr(sky_node, "sun_intensity", 1.0)), 4),
                "bgStrength": round(eff_strength, 6),
            }
        elif solid_branch is not None and len(bg_branches) == 1:
            bg_node, branch_w = solid_branch
            c = bg_node.inputs["Color"].default_value
            world_meta = {
                "kind": "background",
                "color": list(c[:3]),
                "strength": float(bg_node.inputs["Strength"].default_value) * branch_w,
            }

    directional_portals = extract_directional_portal_profiles(scene)
    if directional_portals:
        issues.extend("directional-portal-integral-unresolved:" + p["material"] for p in directional_portals)

    return {
        "schema": "eengine-blender-scene-meta-v1",
        "sceneId": scene_id,
        "blendFile": os.path.basename(bpy.data.filepath),
        "blenderVersion": bpy.app.version_string,
        "resolution": [res_x, res_y],
        "pixelAspect": pixel_aspect,
        "unitScale": float(scene.unit_settings.scale_length),
        "sourceIssues": issues,
        "viewSettings": {
            "display": scene.display_settings.display_device,
            "viewTransform": scene.view_settings.view_transform,
            "look": scene.view_settings.look,
            "exposure": float(scene.view_settings.exposure),
            "gamma": float(scene.view_settings.gamma),
        },
        "sun": sun_info,
        "world": world_meta,
        "lights": lights,
        **({"directionalPortalProfiles": directional_portals} if directional_portals else {}),
        "cameras": cameras,
    }


# ---------------------------------------------------------------------------
# Fast CPU-only Material Normalizer (Legacy/Procedural -> glTF Principled BSDF)
# ---------------------------------------------------------------------------

BUMP_NORMAL_CACHE = {}


def is_valid_image(img):
    if img is None:
        return False
    try:
        return int(img.size[0]) > 0 and int(img.size[1]) > 0
    except Exception:
        return False


IMAGE_ALPHA_CACHE = {}


def image_has_meaningful_alpha(img, use_alpha_channel=True):
    """Return True only if the image actually contains translucent/cutout pixels (< 0.98)."""
    if not is_valid_image(img):
        return False
    key = (img.name, bool(use_alpha_channel))
    if key in IMAGE_ALPHA_CACHE:
        return IMAGE_ALPHA_CACHE[key]
    try:
        w, h = int(img.size[0]), int(img.size[1])
        pixels = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(pixels)
        rgba = pixels.reshape(h, w, 4)
        ch = rgba[:, :, 3] if use_alpha_channel else (0.2126 * rgba[:, :, 0] + 0.7152 * rgba[:, :, 1] + 0.0722 * rgba[:, :, 2])
        has_cutout = bool(float(ch.min()) < 0.95)
    except Exception:
        has_cutout = False
    IMAGE_ALPHA_CACHE[key] = has_cutout
    return has_cutout


def bump_image_to_normal_map(src_img, strength=0.6):
    """Convert a height/grayscale Blender Image into a packed tangent-space normal map via NumPy Sobel."""
    if not is_valid_image(src_img):
        return None
    key = (src_img.name, round(float(strength), 2))
    if key in BUMP_NORMAL_CACHE:
        return BUMP_NORMAL_CACHE[key]
    w, h = int(src_img.size[0]), int(src_img.size[1])
    # Downsample huge bump maps to <= 1024 for crisp + fast tangent normals
    pixels = np.empty(w * h * 4, dtype=np.float32)
    src_img.pixels.foreach_get(pixels)
    rgba = pixels.reshape(h, w, 4)
    if max(w, h) > 1024:
        step = max(2, int(math.ceil(max(w, h) / 1024.0)))
        rgba = rgba[::step, ::step, :]
        h, w = rgba.shape[0], rgba.shape[1]
    gray = 0.2126 * rgba[:, :, 0] + 0.7152 * rgba[:, :, 1] + 0.0722 * rgba[:, :, 2]
    # Periodic central differences (wrap for tiled textures)
    dx = (np.roll(gray, -1, axis=1) - np.roll(gray, 1, axis=1)) * 0.5
    dy = (np.roll(gray, -1, axis=0) - np.roll(gray, 1, axis=0)) * 0.5
    scale = float(max(0.05, min(3.0, strength))) * 3.0
    nx = -dx * scale
    ny = -dy * scale
    nz = np.ones_like(gray)
    inv_len = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-12)
    out = np.empty((h, w, 4), dtype=np.float32)
    out[:, :, 0] = np.clip(nx * inv_len * 0.5 + 0.5, 0.0, 1.0)
    out[:, :, 1] = np.clip(ny * inv_len * 0.5 + 0.5, 0.0, 1.0)
    out[:, :, 2] = np.clip(nz * inv_len * 0.5 + 0.5, 0.0, 1.0)
    out[:, :, 3] = 1.0

    nm_name = f"__ee_nrm_{src_img.name}_{int(round(strength * 100))}"
    nm_img = bpy.data.images.new(nm_name, width=w, height=h, alpha=False, float_buffer=False)
    nm_img.colorspace_settings.name = "Non-Color"
    nm_img.pixels.foreach_set(np.ascontiguousarray(out, dtype=np.float32).ravel())
    nm_img.pack()
    BUMP_NORMAL_CACHE[key] = nm_img
    return nm_img


def resolve_group_input_socket(sock, group_bindings=None):
    """If `sock` is linked to a NodeGroupInput, resolve it to the outer ShaderNodeGroup input socket."""
    if sock is None or not sock.is_linked or not group_bindings:
        return sock, group_bindings
    link = sock.links[0]
    if link.from_node.bl_idname == "NodeGroupInput":
        outer_sock, parent_bindings = group_bindings
        key = link.from_socket.name
        mapped = outer_sock.get(key)
        if mapped is not None:
            return resolve_group_input_socket(mapped, parent_bindings)
    return sock, group_bindings


def find_upstream_tex_image(sock, visited=None, group_bindings=None):
    """Walk upstream from a socket to locate the primary valid ShaderNodeTexImage + optional Mapping."""
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None or not sock.is_linked:
        return None
    if visited is None:
        visited = set()
    node = sock.links[0].from_node
    if node in visited:
        return None
    visited.add(node)
    if node.bl_idname == "ShaderNodeTexImage":
        return node if is_valid_image(node.image) else None
    if node.bl_idname in ("ShaderNodeBsdfDiffuse", "ShaderNodeBsdfGlossy", "ShaderNodeBsdfAnisotropic"):
        return find_upstream_tex_image(node.inputs.get("Color"), visited, group_bindings)
    # Prefer Color/A/B/Height/Image sockets in deterministic priority
    for name in ("Color", "Color1", "A", "Height", "Vector", "Fac", "Color2", "B"):
        inp = node.inputs.get(name)
        if inp and inp.is_linked:
            hit = find_upstream_tex_image(inp, visited, group_bindings)
            if hit is not None:
                return hit
    for inp in node.inputs:
        if inp.is_linked:
            hit = find_upstream_tex_image(inp, visited, group_bindings)
            if hit is not None:
                return hit
    return None


def find_upstream_mapping(tex_node):
    """If tex_node.inputs['Vector'] comes from ShaderNodeMapping, return (loc, rot, scale)."""
    vec_in = tex_node.inputs.get("Vector")
    if not vec_in or not vec_in.is_linked:
        return None
    cur = vec_in.links[0].from_node
    for _ in range(4):
        if cur.bl_idname == "ShaderNodeMapping":
            loc = tuple(float(x) for x in cur.inputs["Location"].default_value)
            rot = tuple(float(x) for x in cur.inputs["Rotation"].default_value)
            scl = tuple(float(x) for x in cur.inputs["Scale"].default_value)
            return (loc, rot, scl)
        if cur.bl_idname == "NodeReroute" and cur.inputs[0].is_linked:
            cur = cur.inputs[0].links[0].from_node
        else:
            break
    return None


def mix_rgba_inputs(node):
    """Return (fac_sock, a_sock, b_sock) for both Blender 4/5 ShaderNodeMix(RGBA) and legacy ShaderNodeMixRGB."""
    if node.bl_idname == "ShaderNodeMixRGB":
        return node.inputs.get("Fac"), node.inputs.get("Color1"), node.inputs.get("Color2")
    if node.bl_idname == "ShaderNodeMix":
        if getattr(node, "data_type", "RGBA") == "RGBA" and len(node.inputs) >= 8:
            return node.inputs[0], node.inputs[6], node.inputs[7]
        if getattr(node, "data_type", "") == "FLOAT" and len(node.inputs) >= 4:
            return node.inputs[0], node.inputs[2], node.inputs[3]
    return None, None, None


def srgb_to_linear_np(x):
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4))


def linear_to_srgb_np(x):
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(np.maximum(x, 1e-12), 1.0 / 2.4) - 0.055)


def apply_hsv_np(rgb, hue, sat, val, fac):
    """Exact Cycles svm_hsv in linear RGB (matches intern/cycles/kernel/svm/hsv.h)."""
    if abs(fac) < 1e-6 or (abs(hue - 0.5) < 1e-5 and abs(sat - 1.0) < 1e-5 and abs(val - 1.0) < 1e-5):
        return rgb
    orig = rgb
    c = np.maximum(rgb, 0.0)
    r, g, b = c[..., 0], c[..., 1], c[..., 2]
    cmax = np.maximum(np.maximum(r, g), b)
    cmin = np.minimum(np.minimum(r, g), b)
    delta = cmax - cmin
    s = np.where(cmax > 1e-8, delta / np.maximum(cmax, 1e-8), 0.0)
    h = np.zeros_like(cmax)
    nz = delta > 1e-8
    inv_d = np.where(nz, 1.0 / np.maximum(delta, 1e-8), 0.0)
    h = np.where(nz & (cmax == r), ((g - b) * inv_d) % 6.0, h)
    h = np.where(nz & (cmax == g) & (cmax != r), (b - r) * inv_d + 2.0, h)
    h = np.where(nz & (cmax == b) & (cmax != r) & (cmax != g), (r - g) * inv_d + 4.0, h)
    h = (h / 6.0 + hue + 0.5) % 1.0
    s = np.clip(s * sat, 0.0, 1.0)
    v = np.maximum(cmax * val, 0.0)
    h6 = h * 6.0
    hi = np.floor(h6).astype(np.int32) % 6
    f = h6 - np.floor(h6)
    p = v * (1.0 - s)
    q = v * (1.0 - f * s)
    t = v * (1.0 - (1.0 - f) * s)
    out = np.empty_like(rgb)
    out[..., 0] = np.select([hi == 0, hi == 1, hi == 2, hi == 3, hi == 4, hi == 5], [v, q, p, p, t, v])
    out[..., 1] = np.select([hi == 0, hi == 1, hi == 2, hi == 3, hi == 4, hi == 5], [t, v, v, q, p, p])
    out[..., 2] = np.select([hi == 0, hi == 1, hi == 2, hi == 3, hi == 4, hi == 5], [p, p, t, v, v, q])
    f_clamped = max(0.0, min(1.0, float(fac)))
    return orig * (1.0 - f_clamped) + np.maximum(out, 0.0) * f_clamped


def apply_mix_np(a, b, fac, blend_type, clamp_result=False):
    f = max(0.0, min(1.0, float(fac)))
    bt = str(blend_type or "MIX")
    if bt == "MIX":
        out = a * (1.0 - f) + b * f
    elif bt == "MULTIPLY":
        out = a * (1.0 - f) + (a * b) * f
    elif bt == "ADD":
        out = a + b * f
    elif bt == "SUBTRACT":
        out = a - b * f
    elif bt == "SCREEN":
        out = a * (1.0 - f) + (1.0 - (1.0 - a) * (1.0 - b)) * f
    elif bt == "DARKEN":
        out = a * (1.0 - f) + np.minimum(a, b) * f
    elif bt == "LIGHTEN":
        out = a * (1.0 - f) + np.maximum(a, b) * f
    elif bt == "OVERLAY":
        ov = np.where(a < 0.5, 2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b))
        out = a * (1.0 - f) + ov * f
    elif bt == "SOFT_LIGHT":
        sc = 1.0 - (1.0 - a) * (1.0 - b)
        sl = a * ((1.0 - a) * b + sc)
        out = a * (1.0 - f) + sl * f
    else:
        out = a * (1.0 - f) + b * f
    if clamp_result:
        out = np.clip(out, 0.0, 1.0)
    return out


def eval_rgb_curve_np(node, rgb, fac):
    """Evaluate Blender ShaderNodeRGBCurve via 256-entry LUT per channel."""
    try:
        node.mapping.initialize()
        curves = node.mapping.curves
        if len(curves) < 4:
            return rgb
        xs = np.linspace(0.0, 1.0, 256, dtype=np.float32)
        c_lut = np.array([node.mapping.evaluate(curves[3], float(x)) for x in xs], dtype=np.float32)
        out = np.empty_like(rgb)
        for ch in range(3):
            ch_lut = np.array([node.mapping.evaluate(curves[ch], float(x)) for x in xs], dtype=np.float32)
            v = np.interp(np.clip(rgb[..., ch], 0.0, 1.0), xs, c_lut)
            out[..., ch] = np.interp(np.clip(v, 0.0, 1.0), xs, ch_lut)
        f = max(0.0, min(1.0, float(fac)))
        return rgb * (1.0 - f) + out * f
    except Exception:
        return rgb


def eval_color_default(sock, fallback=(0.55, 0.55, 0.55), group_bindings=None, visited=None):
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None:
        return list(fallback)
    if not sock.is_linked:
        v = sock.default_value
        if hasattr(v, "__len__") and len(v) >= 3:
            return [float(v[0]), float(v[1]), float(v[2])]
        if isinstance(v, (int, float)):
            fv = float(v)
            return [fv, fv, fv]
        return list(fallback)
    if visited is None:
        visited = set()
    node = sock.links[0].from_node
    if node in visited:
        return list(fallback)
    visited = visited | {node}
    if node.bl_idname == "NodeReroute":
        return eval_color_default(node.inputs[0], fallback, group_bindings, visited)
    if node.bl_idname == "ShaderNodeRGB":
        v = node.outputs[0].default_value
        return [float(v[0]), float(v[1]), float(v[2])]
    if node.bl_idname == "ShaderNodeValue":
        fv = float(node.outputs[0].default_value)
        return [fv, fv, fv]
    if node.bl_idname == "ShaderNodeBlackbody":
        temp = eval_scalar_default(node.inputs.get("Temperature"), 5000.0, group_bindings)
        return blackbody_to_rgb(temp)
    if node.bl_idname == "ShaderNodeValToRGB":
        cr = node.color_ramp
        if cr.elements:
            samples = [cr.evaluate(t) for t in (0.1, 0.3, 0.5, 0.7, 0.9)]
            return [sum(float(s[ch]) for s in samples) / len(samples) for ch in range(3)]
    if node.bl_idname in ("ShaderNodeMix", "ShaderNodeMixRGB"):
        fac_s, a_s, b_s = mix_rgba_inputs(node)
        if a_s is not None and b_s is not None:
            fac = eval_scalar_default(fac_s, 0.5, group_bindings)
            ca = np.array(eval_color_default(a_s, fallback, group_bindings, visited), dtype=np.float32)
            cb = np.array(eval_color_default(b_s, fallback, group_bindings, visited), dtype=np.float32)
            out = apply_mix_np(ca, cb, fac, getattr(node, "blend_type", "MIX"), getattr(node, "clamp_result", False))
            return [float(out[0]), float(out[1]), float(out[2])]
    if node.bl_idname == "ShaderNodeHueSaturation":
        c = np.array(eval_color_default(node.inputs.get("Color"), fallback, group_bindings, visited), dtype=np.float32)
        h = eval_scalar_default(node.inputs.get("Hue"), 0.5, group_bindings)
        s = eval_scalar_default(node.inputs.get("Saturation"), 1.0, group_bindings)
        v = eval_scalar_default(node.inputs.get("Value"), 1.0, group_bindings)
        f = eval_scalar_default(node.inputs.get("Fac"), 1.0, group_bindings)
        out = apply_hsv_np(c, h, s, v, f)
        return [float(out[0]), float(out[1]), float(out[2])]
    if node.bl_idname == "ShaderNodeBrightContrast":
        c = np.array(eval_color_default(node.inputs.get("Color"), fallback, group_bindings, visited), dtype=np.float32)
        br = eval_scalar_default(node.inputs.get("Bright"), 0.0, group_bindings)
        ct = eval_scalar_default(node.inputs.get("Contrast"), 0.0, group_bindings)
        a = 1.0 + ct
        b = br - ct * 0.5
        out = np.maximum(c * a + b, 0.0)
        return [float(out[0]), float(out[1]), float(out[2])]
    if node.bl_idname == "ShaderNodeGamma":
        c = np.array(eval_color_default(node.inputs.get("Color"), fallback, group_bindings, visited), dtype=np.float32)
        gm = max(1e-4, eval_scalar_default(node.inputs.get("Gamma"), 1.0, group_bindings))
        out = np.power(np.maximum(c, 0.0), gm)
        return [float(out[0]), float(out[1]), float(out[2])]
    if node.bl_idname == "ShaderNodeInvert":
        c = np.array(eval_color_default(node.inputs.get("Color"), fallback, group_bindings, visited), dtype=np.float32)
        f = max(0.0, min(1.0, eval_scalar_default(node.inputs.get("Fac"), 1.0, group_bindings)))
        out = c * (1.0 - f) + (1.0 - c) * f
        return [float(out[0]), float(out[1]), float(out[2])]
    if node.bl_idname == "ShaderNodeRGBCurve":
        c = np.array(eval_color_default(node.inputs.get("Color"), fallback, group_bindings, visited), dtype=np.float32)
        f = eval_scalar_default(node.inputs.get("Fac"), 1.0, group_bindings)
        out = eval_rgb_curve_np(node, c, f)
        return [float(out[0]), float(out[1]), float(out[2])]
    if node.bl_idname == "ShaderNodeTexSky":
        return [0.82, 0.90, 1.0]
    return list(fallback)


MODULATED_TEX_CACHE = {}


def socket_reaches_node(sock, target_node, group_bindings=None, visited=None):
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None or not sock.is_linked:
        return False
    if visited is None:
        visited = set()
    node = sock.links[0].from_node
    if node == target_node:
        return True
    if node in visited:
        return False
    visited = visited | {node}
    for inp in node.inputs:
        if inp.is_linked and socket_reaches_node(inp, target_node, group_bindings, visited):
            return True
    return False


def socket_reaches_type(sock, target_type, group_bindings=None, visited=None):
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None or not sock.is_linked:
        return False
    if visited is None:
        visited = set()
    node = sock.links[0].from_node
    if node.bl_idname == target_type:
        return True
    if node in visited:
        return False
    visited = visited | {node}
    for inp in node.inputs:
        if inp.is_linked and socket_reaches_type(inp, target_type, group_bindings, visited):
            return True
    return False


def collect_color_ops(sock, target_node, group_bindings=None, visited=None):
    """Collect ordered linear-space color transform ops from target_node up to sock."""
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None or not sock.is_linked:
        return []
    if visited is None:
        visited = set()
    node = sock.links[0].from_node
    if node == target_node or node in visited:
        return []
    visited = visited | {node}
    bt = node.bl_idname
    if bt == "NodeReroute":
        return collect_color_ops(node.inputs[0], target_node, group_bindings, visited)
    if bt == "ShaderNodeHueSaturation":
        inner = collect_color_ops(node.inputs.get("Color"), target_node, group_bindings, visited)
        h = eval_scalar_default(node.inputs.get("Hue"), 0.5, group_bindings)
        s = eval_scalar_default(node.inputs.get("Saturation"), 1.0, group_bindings)
        v = eval_scalar_default(node.inputs.get("Value"), 1.0, group_bindings)
        f = eval_scalar_default(node.inputs.get("Fac"), 1.0, group_bindings)
        if abs(f) > 1e-5 and (abs(h - 0.5) > 1e-4 or abs(s - 1.0) > 1e-4 or abs(v - 1.0) > 1e-4):
            inner.append(("hsv", round(h, 4), round(s, 4), round(v, 4), round(f, 4)))
        return inner
    if bt == "ShaderNodeBrightContrast":
        inner = collect_color_ops(node.inputs.get("Color"), target_node, group_bindings, visited)
        br = eval_scalar_default(node.inputs.get("Bright"), 0.0, group_bindings)
        ct = eval_scalar_default(node.inputs.get("Contrast"), 0.0, group_bindings)
        if abs(br) > 1e-4 or abs(ct) > 1e-4:
            inner.append(("bc", round(br, 4), round(ct, 4)))
        return inner
    if bt == "ShaderNodeGamma":
        inner = collect_color_ops(node.inputs.get("Color"), target_node, group_bindings, visited)
        gm = eval_scalar_default(node.inputs.get("Gamma"), 1.0, group_bindings)
        if abs(gm - 1.0) > 1e-4:
            inner.append(("gamma", round(gm, 4)))
        return inner
    if bt == "ShaderNodeInvert":
        inner = collect_color_ops(node.inputs.get("Color"), target_node, group_bindings, visited)
        f = eval_scalar_default(node.inputs.get("Fac"), 1.0, group_bindings)
        if f > 1e-4:
            inner.append(("invert", round(f, 4)))
        return inner
    if bt == "ShaderNodeRGBCurve":
        inner = collect_color_ops(node.inputs.get("Color"), target_node, group_bindings, visited)
        f = eval_scalar_default(node.inputs.get("Fac"), 1.0, group_bindings)
        if f > 1e-4:
            sig = tuple((round(p.location[0], 3), round(p.location[1], 3)) for c in node.mapping.curves for p in c.points)
            inner.append(("curve", round(f, 4), sig, node))
        return inner
    if bt in ("ShaderNodeMix", "ShaderNodeMixRGB"):
        fac_s, a_s, b_s = mix_rgba_inputs(node)
        if a_s is not None and b_s is not None:
            a_hits = socket_reaches_node(a_s, target_node, group_bindings)
            b_hits = socket_reaches_node(b_s, target_node, group_bindings)
            fac = eval_scalar_default(fac_s, 0.5, group_bindings)
            blend = str(getattr(node, "blend_type", "MIX"))
            clamp = bool(getattr(node, "clamp_result", False))
            if a_hits and not b_hits:
                inner = collect_color_ops(a_s, target_node, group_bindings, visited)
                # Do not wash out a texture with fallback 0.5 grey when mixed with another TexImage or vertex Attribute
                if find_upstream_tex_image(b_s, group_bindings=group_bindings) is not None or socket_reaches_type(b_s, "ShaderNodeAttribute", group_bindings):
                    return inner
                other = eval_color_default(b_s, (0.5, 0.5, 0.5), group_bindings)
                inner.append(("mix_a", blend, round(fac, 4), tuple(round(x, 4) for x in other), clamp))
                return inner
            if b_hits and not a_hits:
                inner = collect_color_ops(b_s, target_node, group_bindings, visited)
                if find_upstream_tex_image(a_s, group_bindings=group_bindings) is not None or socket_reaches_type(a_s, "ShaderNodeAttribute", group_bindings):
                    return inner
                other = eval_color_default(a_s, (0.5, 0.5, 0.5), group_bindings)
                inner.append(("mix_b", blend, round(fac, 4), tuple(round(x, 4) for x in other), clamp))
                return inner
            if a_hits and b_hits:
                return collect_color_ops(a_s, target_node, group_bindings, visited)
    return []


def bake_modulated_texture(sock, tex_node, group_bindings=None, extra_lift=None):
    """Apply upstream Cycles linear color modifiers (HSV/Mix/RGBCurve/BrightContrast/Gamma) onto tex_node.image."""
    if tex_node is None or not is_valid_image(tex_node.image):
        return None
    src_img = tex_node.image
    ops = collect_color_ops(sock, tex_node, group_bindings)
    if extra_lift is not None and any(x > 1e-4 for x in extra_lift):
        ops.append(("lift", tuple(round(float(x), 4) for x in extra_lift)))
    if not ops:
        return src_img
    # Build hashable cache key (drop node object reference from curve op)
    sig = (src_img.name, tuple(op[:3] if op[0] == "curve" else op for op in ops))
    cached = MODULATED_TEX_CACHE.get(sig)
    if cached is not None:
        return cached
    try:
        w, h = int(src_img.size[0]), int(src_img.size[1])
        pixels = np.empty(w * h * 4, dtype=np.float32)
        src_img.pixels.foreach_get(pixels)
        rgba = pixels.reshape(h, w, 4)
        is_srgb = getattr(src_img.colorspace_settings, "name", "sRGB") == "sRGB"
        rgb = srgb_to_linear_np(rgba[:, :, :3]) if is_srgb else rgba[:, :, :3].copy()
        for op in ops:
            kind = op[0]
            if kind == "hsv":
                rgb = apply_hsv_np(rgb, op[1], op[2], op[3], op[4])
            elif kind == "bc":
                a = 1.0 + op[2]
                b = op[1] - op[2] * 0.5
                rgb = np.maximum(rgb * a + b, 0.0)
            elif kind == "gamma":
                rgb = np.power(np.maximum(rgb, 0.0), max(1e-4, op[1]))
            elif kind == "invert":
                f = max(0.0, min(1.0, op[1]))
                rgb = rgb * (1.0 - f) + (1.0 - rgb) * f
            elif kind == "curve":
                rgb = eval_rgb_curve_np(op[3], rgb, op[1])
            elif kind == "mix_a":
                other = np.array(op[3], dtype=np.float32).reshape(1, 1, 3)
                rgb = apply_mix_np(rgb, other, op[2], op[1], op[4])
            elif kind == "mix_b":
                other = np.array(op[3], dtype=np.float32).reshape(1, 1, 3)
                rgb = apply_mix_np(other, rgb, op[2], op[1], op[4])
            elif kind == "lift":
                lift = np.array(op[1], dtype=np.float32).reshape(1, 1, 3)
                rgb = np.clip(rgb + lift, 0.0, 0.92)
        out = np.empty_like(rgba)
        out[:, :, :3] = linear_to_srgb_np(rgb)
        out[:, :, 3] = rgba[:, :, 3]
        new_name = f"__ee_mod_{src_img.name[:24]}_{len(MODULATED_TEX_CACHE)}"
        has_alpha = src_img.channels == 4
        mod_img = bpy.data.images.new(new_name, width=w, height=h, alpha=has_alpha, float_buffer=False)
        mod_img.colorspace_settings.name = "sRGB"
        mod_img.pixels.foreach_set(np.ascontiguousarray(out, dtype=np.float32).ravel())
        mod_img.pack()
        MODULATED_TEX_CACHE[sig] = mod_img
        return mod_img
    except Exception:
        return src_img


def eval_scalar_default(sock, fallback=0.5, group_bindings=None):
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None:
        return float(fallback)
    if not sock.is_linked:
        v = sock.default_value
        return float(v[0]) if hasattr(v, "__len__") else float(v)
    node = sock.links[0].from_node
    if node.bl_idname == "ShaderNodeValue":
        return float(node.outputs[0].default_value)
    if node.bl_idname == "ShaderNodeValToRGB":
        elems = node.color_ramp.elements
        if elems:
            vals = [float(e.color[0]) for e in elems]
            return sum(vals) / len(vals)
    if node.bl_idname == "ShaderNodeMath":
        op = getattr(node, "operation", "")
        a = eval_scalar_default(node.inputs[0], fallback, group_bindings) if len(node.inputs) > 0 else float(fallback)
        b = eval_scalar_default(node.inputs[1], fallback, group_bindings) if len(node.inputs) > 1 else 0.0
        if op == "SQRT":
            val = math.sqrt(max(0.0, a))
        elif op == "POWER":
            val = math.pow(max(0.0, a), b)
        elif op == "MULTIPLY":
            val = a * b
        elif op == "ADD":
            val = a + b
        elif op == "SUBTRACT":
            val = a - b
        elif op == "DIVIDE":
            val = a / b if abs(b) > 1e-12 else float(fallback)
        elif op == "MINIMUM":
            val = min(a, b)
        elif op == "MAXIMUM":
            val = max(a, b)
        else:
            val = float(fallback)
        if getattr(node, "use_clamp", False):
            val = max(0.0, min(1.0, val))
        return float(val)
    return float(fallback)


def wire_tex_with_mapping(nt, img, colorspace, mapping_vals=None, projection="FLAT"):
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    try:
        tex.image.colorspace_settings.name = colorspace
    except Exception:
        pass
    tex.projection = projection
    if mapping_vals is not None:
        tc = nt.nodes.new("ShaderNodeTexCoord")
        mp = nt.nodes.new("ShaderNodeMapping")
        mp.inputs["Location"].default_value = mapping_vals[0]
        mp.inputs["Rotation"].default_value = mapping_vals[1]
        mp.inputs["Scale"].default_value = mapping_vals[2]
        nt.links.new(tc.outputs["UV"], mp.inputs["Vector"])
        nt.links.new(mp.outputs["Vector"], tex.inputs["Vector"])
    return tex


def extract_normal_source(sock, group_bindings=None):
    """Inspect a Normal socket for NormalMap or Bump + height TexImage."""
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None or not sock.is_linked:
        return None
    node = sock.links[0].from_node
    for _ in range(4):
        if node.bl_idname == "NodeReroute" and node.inputs[0].is_linked:
            node = node.inputs[0].links[0].from_node
        else:
            break
    if node.bl_idname == "ShaderNodeNormalMap":
        tex = find_upstream_tex_image(node.inputs.get("Color"), group_bindings=group_bindings)
        if tex is not None:
            return ("normal", tex.image, find_upstream_mapping(tex), float(node.inputs["Strength"].default_value))
    if node.bl_idname == "ShaderNodeBump":
        # Check if Bump wraps a NormalMap
        sub_n = node.inputs.get("Normal")
        if sub_n and sub_n.is_linked:
            inner = extract_normal_source(sub_n, group_bindings)
            if inner is not None:
                return inner
        tex = find_upstream_tex_image(node.inputs.get("Height"), group_bindings=group_bindings)
        if tex is not None:
            st = float(node.inputs["Strength"].default_value)
            dist = float(node.inputs["Distance"].default_value)
            eff = max(0.15, min(1.5, st * (1.0 if dist <= 0 else min(1.5, dist * 10.0 + 0.5))))
            return ("bump", tex.image, find_upstream_mapping(tex), eff)
    return None


def collect_bsdfs(sock, visited=None, out=None, group_bindings=None):
    if out is None:
        out = []
    sock, group_bindings = resolve_group_input_socket(sock, group_bindings)
    if sock is None or not sock.is_linked:
        return out
    if visited is None:
        visited = set()
    node = sock.links[0].from_node
    if node in visited:
        return out
    visited.add(node)
    if node.bl_idname in ("ShaderNodeMixShader", "ShaderNodeAddShader"):
        fac = eval_scalar_default(node.inputs[0], 0.5, group_bindings) if node.bl_idname == "ShaderNodeMixShader" else 0.5
        out.append((node.bl_idname, node, fac, group_bindings))
        for inp in node.inputs:
            if inp.type == "SHADER" and inp.is_linked:
                collect_bsdfs(inp, visited, out, group_bindings)
    elif node.bl_idname == "ShaderNodeGroup" and getattr(node, "node_tree", None) is not None:
        g_out = next((n for n in node.node_tree.nodes if n.bl_idname == "NodeGroupOutput" and n.is_active_output), None)
        if g_out is None:
            g_out = next((n for n in node.node_tree.nodes if n.bl_idname == "NodeGroupOutput"), None)
        if g_out is not None:
            child_bindings = ({inp.name: inp for inp in node.inputs}, group_bindings)
            linked = False
            for inp in g_out.inputs:
                if inp.type == "SHADER" and inp.is_linked:
                    collect_bsdfs(inp, visited, out, child_bindings)
                    linked = True
            if not linked:
                out.append((node.bl_idname, node, 1.0, group_bindings))
        else:
            out.append((node.bl_idname, node, 1.0, group_bindings))
    elif node.bl_idname == "NodeReroute":
        collect_bsdfs(node.inputs[0], visited, out, group_bindings)
    else:
        out.append((node.bl_idname, node, 1.0, group_bindings))
    return out


def has_face_dependent_emission(by_type):
    """A geometry-side transparent/emission mix is not a bounded constant emissive
    material. Retain the existing approximate export only with an explicit
    unresolved source issue until all ray consumers can evaluate that law."""
    if "ShaderNodeEmission" not in by_type or "ShaderNodeBsdfTransparent" not in by_type:
        return False
    for mix_node, _, bindings in by_type.get("ShaderNodeMixShader", ()):
        socket, bindings = resolve_group_input_socket(mix_node.inputs[0], bindings)
        visited = set()
        while socket is not None and socket.is_linked:
            link = socket.links[0]
            node = link.from_node
            if node in visited:
                break
            visited.add(node)
            if node.bl_idname == "ShaderNodeNewGeometry" and link.from_socket.name == "Backfacing":
                return True
            if node.bl_idname != "NodeReroute":
                break
            socket, bindings = resolve_group_input_socket(node.inputs[0], bindings)
    return False


def source_material_contract(mat, asset_dir):
    """Preserve raw authored source semantics before the destructive glTF
    normalization. This is a private source-fidelity receipt, not a promise
    that a legacy closure can already be evaluated by every renderer path.
    Only supported scalar inputs or a verified direct height leaf are admitted.
    """
    if mat is None or not mat.use_nodes or mat.node_tree is None:
        return None
    nt = mat.node_tree
    output = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial" and n.is_active_output), None)
    if output is None or not output.inputs["Surface"].is_linked:
        return None
    surface = output.inputs["Surface"].links[0].from_node
    items = collect_bsdfs(output.inputs["Surface"])
    types = [item[0] for item in items]
    pure = surface.bl_idname == "ShaderNodeBsdfGlass" and types == ["ShaderNodeBsdfGlass"]
    mixed = surface.bl_idname == "ShaderNodeMixShader" and len(types) == 3 and set(types) == {"ShaderNodeMixShader","ShaderNodeBsdfDiffuse","ShaderNodeBsdfAnisotropic"}
    if not pure and not mixed:
        return None
    def val(v):
        if isinstance(v, (str, bool, int, float)):
            return v
        try:
            return [float(x) for x in v]
        except (TypeError, ValueError):
            return None
    def unlinked_value(node, socket):
        s = node.inputs.get(socket)
        if s is None or s.is_linked:
            return None
        return val(getattr(s,"default_value",None))
    def image_record(image):
        path = bpy.path.abspath(image.filepath, library=image.library)
        raw = bytes(image.packed_file.data) if image.packed_file else (open(path,"rb").read() if os.path.isfile(path) else None)
        info = {"name":image.name, "source":image.source,"colorSpace":image.colorspace_settings.name,"size":list(image.size)}
        if raw is None:
            return info
        digest = hashlib.sha256(raw).hexdigest()
        suffix = ".png" if raw.startswith(b"\x89PNG\r\n\x1a\n") else ".jpg" if raw.startswith(b"\xff\xd8") else None
        if suffix is None:
            return {**info,"sha256":digest,"bytes":len(raw),"encoding":"unadmitted"}
        os.makedirs(asset_dir,exist_ok=True)
        filename = digest+suffix
        dest = os.path.join(asset_dir,filename)
        if not os.path.isfile(dest) or hashlib.sha256(open(dest,"rb").read()).hexdigest()!=digest:
            with open(dest,"wb") as f: f.write(raw)
        return {**info,"sha256":digest,"bytes":len(raw),"asset":"source-material-assets/"+filename,"encoding":"image/png" if suffix==".png" else "image/jpeg"}
    image_records = {}
    records=[]
    for node in sorted(nt.nodes,key=lambda n:n.name):
        record={"name":node.name,"type":node.bl_idname,
            "inputs":[{"socket":s.name,"identifier":s.identifier,"value":val(getattr(s,"default_value",None)),
            "links":[[l.from_node.name,l.from_socket.identifier] for l in s.links]} for s in node.inputs]}
        for attr in ("operation","distribution","extension","interpolation","projection","space","invert"):
            if hasattr(node,attr): record[attr]=getattr(node,attr)
        if getattr(node,"color_ramp",None):
            ramp=node.color_ramp
            record["colorRamp"]={"interpolation":ramp.interpolation,"colorMode":ramp.color_mode,"hueInterpolation":ramp.hue_interpolation,
                "elements":[{"position":float(e.position),"color":list(e.color)} for e in ramp.elements]}
        if node.bl_idname=="ShaderNodeTexImage" and node.image:
            if node.image.name not in image_records: image_records[node.image.name]=image_record(node.image)
            record["image"]=image_records[node.image.name]
        records.append(record)
    contract={"schema":"eengine-source-material-contract-v1","material":mat.name,
        "surfaceNode":surface.name,"sourceNodes":records,
        "displacementMethod":getattr(mat,"displacement_method","UNKNOWN")}
    if pure:
        color=unlinked_value(surface,"Color"); rough=unlinked_value(surface,"Roughness"); ior=unlinked_value(surface,"IOR")
        if not isinstance(color,list) or not all(math.isfinite(x) and 0<=x<=1 for x in color[:3]) or not isinstance(rough,(int,float)) or not 0<=rough<=1 or not isinstance(ior,(int,float)) or not 1<=ior<=2.5:
            return {**contract,"kind":"unsupported-glass-source","unresolved":["scalar-source-expression"]}
        contract.update(kind="pure-glass",scalar={"color":color[:3],"roughness":rough,"ior":ior,"transmission":1.0,"distribution":surface.distribution})
        unresolved = ["embedded-world-height-derivative","delta-glass-integral"] if rough==0 and surface.inputs["Normal"].is_linked else []
        if surface.inputs["Normal"].is_linked:
            bump=surface.inputs["Normal"].links[0].from_node
            if bump.bl_idname=="ShaderNodeBump" and not bump.inputs["Normal"].is_linked and bump.inputs["Height"].is_linked:
                tex=bump.inputs["Height"].links[0].from_node
                st=unlinked_value(bump,"Strength"); dist=unlinked_value(bump,"Distance"); width=unlinked_value(bump,"Filter Width")
                if tex.bl_idname=="ShaderNodeTexImage" and tex.image and not tex.inputs["Vector"].is_linked and tex.extension=="REPEAT" and tex.interpolation=="Linear" and tex.projection=="FLAT" and tex.image.colorspace_settings.name=="Non-Color" and isinstance(st,(int,float)) and st>=0 and isinstance(dist,(int,float)) and width==1 and not bump.invert:
                    image=image_records[tex.image.name]
                    if image.get("asset") and image["encoding"]=="image/png":
                        contract["height"]={"image":image,"strength":st,"distance":dist,"filterWidth":width,"uvSet":0}
            if "height" not in contract: unresolved.append("height-source-expression")
        if surface.distribution!="GGX" and rough!=0: unresolved.append("specular-distribution")
        contract["unresolved"]=sorted(set(unresolved))
    else:
        factor=unlinked_value(surface,surface.inputs[0].name)
        # Preserve the actual order; Mix Shader's factor is the weight of input 2.
        contract.update(kind="independent-closure-mix",factor=factor,
            lobes=[{"slot":i,"node":s.links[0].from_node.name} for i,s in enumerate(surface.inputs) if s.type=="SHADER" and s.is_linked],
            unresolved=["independent-closure-transport","height-source-expression"])
    return contract


def normalize_material(mat, source_contract=None):
    """Rewrite mat.node_tree in place into a clean glTF-compatible Principled BSDF graph."""
    if mat is None or not mat.use_nodes or mat.node_tree is None:
        return "skipped", "unsupported"
    nt = mat.node_tree
    out_node = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial" and n.is_active_output), None)
    if out_node is None:
        out_node = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial"), None)
    if out_node is None or not out_node.inputs["Surface"].is_linked:
        return "empty", "unsupported"

    orig_node_count = len(nt.nodes)
    surf_in = out_node.inputs["Surface"]
    items = collect_bsdfs(surf_in)
    by_type = {}
    for btype, node, fac, gbind in items:
        by_type.setdefault(btype, []).append((node, fac, gbind))

    # Gather properties before clearing node tree
    base_tex = None
    base_map = None
    base_col = [0.65, 0.65, 0.65]
    rough_tex = None
    rough_map = None
    rough_val = 0.55
    metal_tex = None
    metal_map = None
    metal_val = 0.0
    trans_val = 0.0
    ior_val = 1.45
    emit_col = [0.0, 0.0, 0.0]
    emit_str = 0.0
    alpha_tex = None
    alpha_map = None
    alpha_val = 1.0
    normal_src = None
    coat_val = 0.0
    coat_rough = 0.1

    pure_glass_source = source_contract is not None and source_contract.get("kind") == "pure-glass"
    if pure_glass_source:
        # A real standalone Glass closure has no dielectric diffuse substrate.
        # Preserve exact unlinked source values, including zero roughness,
        # rather than name heuristics or an invented reflectance/transmission.
        g = by_type["ShaderNodeBsdfGlass"][0][0]
        scalar = source_contract["scalar"]
        base_col = scalar["color"]
        trans_val = scalar["transmission"]
        ior_val = scalar["ior"]
        rough_val = scalar["roughness"]
        normal_src = extract_normal_source(g.inputs.get("Normal"))
        kind = "authored-pure-glass-source"
    elif "ShaderNodeBsdfPrincipled" in by_type:
        p, _, pb = by_type["ShaderNodeBsdfPrincipled"][0]
        bc_in = p.inputs.get("Base Color")
        t = find_upstream_tex_image(bc_in, group_bindings=pb)
        if t is not None:
            base_tex = bake_modulated_texture(bc_in, t, pb)
            base_map = find_upstream_mapping(t)
        else:
            base_col = eval_color_default(bc_in, (0.65, 0.65, 0.65), pb)
        r_in = p.inputs.get("Roughness")
        rt = find_upstream_tex_image(r_in, group_bindings=pb)
        if rt is not None:
            rough_tex, rough_map = rt.image, find_upstream_mapping(rt)
        else:
            rough_val = eval_scalar_default(r_in, 0.5, pb)
        m_in = p.inputs.get("Metallic")
        mt = find_upstream_tex_image(m_in, group_bindings=pb)
        if mt is not None:
            metal_tex, metal_map = mt.image, find_upstream_mapping(mt)
        else:
            metal_val = eval_scalar_default(m_in, 0.0, pb)
        t_in = p.inputs.get("Transmission Weight") or p.inputs.get("Transmission")
        trans_val = eval_scalar_default(t_in, 0.0, pb)
        ior_val = eval_scalar_default(p.inputs.get("IOR"), 1.45, pb)
        e_in = p.inputs.get("Emission Color") or p.inputs.get("Emission")
        es_in = p.inputs.get("Emission Strength")
        emit_col = eval_color_default(e_in, (0.0, 0.0, 0.0), pb)
        emit_str = eval_scalar_default(es_in, 0.0, pb)
        a_in = p.inputs.get("Alpha")
        at = find_upstream_tex_image(a_in, group_bindings=pb)
        if at is not None:
            alpha_tex, alpha_map = at.image, find_upstream_mapping(at)
        else:
            alpha_val = eval_scalar_default(a_in, 1.0, pb)
        if alpha_tex is None and "ShaderNodeBsdfTransparent" in by_type:
            for mn, _, mb in by_type.get("ShaderNodeMixShader", []):
                mt_a = find_upstream_tex_image(mn.inputs[0], group_bindings=mb)
                if mt_a is not None:
                    alpha_tex, alpha_map = mt_a.image, find_upstream_mapping(mt_a)
                    break
        c_in = p.inputs.get("Coat Weight") or p.inputs.get("Clearcoat")
        coat_val = eval_scalar_default(c_in, 0.0, pb)
        cr_in = p.inputs.get("Coat Roughness") or p.inputs.get("Clearcoat Roughness")
        coat_rough = eval_scalar_default(cr_in, 0.1, pb)
        normal_src = extract_normal_source(p.inputs.get("Normal"), pb)
        kind = "principled-cleaned"
    else:
        has_diff = "ShaderNodeBsdfDiffuse" in by_type
        has_gloss = "ShaderNodeBsdfGlossy" in by_type or "ShaderNodeBsdfAnisotropic" in by_type
        has_glass = "ShaderNodeBsdfGlass" in by_type or "ShaderNodeBsdfRefraction" in by_type
        has_transp = "ShaderNodeBsdfTransparent" in by_type
        has_translucent = "ShaderNodeBsdfTranslucent" in by_type
        has_emit = "ShaderNodeEmission" in by_type
        name_l = mat.name.lower()

        gloss_nodes = [(n, b) for n, _, b in by_type.get("ShaderNodeBsdfGlossy", []) + by_type.get("ShaderNodeBsdfAnisotropic", [])]
        diff_nodes = [(n, b) for n, _, b in by_type.get("ShaderNodeBsdfDiffuse", [])]
        glass_nodes = [(n, b) for n, _, b in by_type.get("ShaderNodeBsdfGlass", []) + by_type.get("ShaderNodeBsdfRefraction", [])]
        translucent_nodes = [(n, b) for n, _, b in by_type.get("ShaderNodeBsdfTranslucent", [])]

        if has_glass or (has_transp and has_gloss and not has_diff and not has_translucent) or ("glass" in name_l and (has_glass or has_transp)):
            # Architectural / frosted glass -> Solid Glass Transmission
            g, gb = glass_nodes[0] if glass_nodes else (gloss_nodes[0] if gloss_nodes else (None, None))
            base_col = eval_color_default(g.inputs.get("Color"), (0.94, 0.97, 0.96), gb) if g else [0.94, 0.97, 0.96]
            base_col = [max(0.75, min(0.98, c)) for c in base_col]
            trans_val = 0.95
            ior_val = eval_scalar_default(g.inputs.get("IOR"), 1.5, gb) if g and g.inputs.get("IOR") else 1.5
            rough_val = eval_scalar_default(g.inputs.get("Roughness"), 0.03, gb) if g else 0.03
            if "frost" in name_l:
                rough_val = max(rough_val, 0.16)
            if g:
                normal_src = extract_normal_source(g.inputs.get("Normal"), gb)
            kind = "legacy-glass"
        elif has_emit and not has_diff and not has_gloss and not has_translucent:
            e, _, eb = by_type["ShaderNodeEmission"][0]
            base_col = [0.0, 0.0, 0.0]
            et = find_upstream_tex_image(e.inputs.get("Color"), group_bindings=eb)
            if et is not None:
                base_tex = bake_modulated_texture(e.inputs.get("Color"), et, eb)
                base_map = find_upstream_mapping(et)
                emit_col = [1.0, 1.0, 1.0]
            else:
                emit_col = eval_color_default(e.inputs.get("Color"), (1.0, 0.95, 0.85), eb)
            emit_str = max(1.0, eval_scalar_default(e.inputs.get("Strength"), 5.0, eb))
            if has_transp:
                for mn, _, mb in by_type.get("ShaderNodeMixShader", []):
                    at = find_upstream_tex_image(mn.inputs[0], group_bindings=mb)
                    if at is not None:
                        alpha_tex, alpha_map = at.image, find_upstream_mapping(at)
                        break
                if alpha_tex is None and base_tex is not None and base_tex.channels == 4:
                    alpha_tex, alpha_map = base_tex, base_map
            kind = "legacy-emission"
        elif has_translucent and not has_diff:
            # Pure Translucent (+ optional Glossy), e.g., candle wax
            tr, tb = translucent_nodes[0]
            t = find_upstream_tex_image(tr.inputs.get("Color"), group_bindings=tb)
            if t is not None:
                base_tex = bake_modulated_texture(tr.inputs.get("Color"), t, tb)
                base_map = find_upstream_mapping(t)
            else:
                base_col = eval_color_default(tr.inputs.get("Color"), (0.85, 0.78, 0.65), tb)
            metal_val = 0.0
            trans_val = 0.55
            ior_val = 1.44
            rough_val = 0.35
            if has_gloss:
                g, gb = gloss_nodes[0]
                coat_val = 0.25
                coat_rough = max(0.05, min(0.35, eval_scalar_default(g.inputs.get("Roughness"), 0.1, gb)))
            normal_src = extract_normal_source(tr.inputs.get("Normal"), tb)
            kind = "legacy-translucent"
        elif has_gloss and not has_diff:
            # Pure metal / chrome / mirror / water
            g, gb = gloss_nodes[0]
            t = find_upstream_tex_image(g.inputs.get("Color"), group_bindings=gb)
            if t is not None:
                base_tex = bake_modulated_texture(g.inputs.get("Color"), t, gb)
                base_map = find_upstream_mapping(t)
            else:
                base_col = eval_color_default(g.inputs.get("Color"), (0.82, 0.82, 0.82), gb)
            if "water" in name_l or "pool" in name_l:
                metal_val = 0.0
                trans_val = 0.85
                ior_val = 1.333
                rough_val = min(0.04, eval_scalar_default(g.inputs.get("Roughness"), 0.02, gb))
            elif any(w in name_l for w in ("plastic", "plastique", "rubber", "leather", "wood")):
                metal_val = 0.0
                rough_val = max(0.18, min(0.65, eval_scalar_default(g.inputs.get("Roughness"), 0.3, gb)))
            else:
                metal_val = 1.0
                rough_val = max(0.03, min(0.65, eval_scalar_default(g.inputs.get("Roughness"), 0.15, gb)))
            normal_src = extract_normal_source(g.inputs.get("Normal"), gb)
            kind = "legacy-metal"
        elif has_diff:
            d, db = diff_nodes[0]
            if has_transp:
                for mn, _, mb in by_type.get("ShaderNodeMixShader", []):
                    at = find_upstream_tex_image(mn.inputs[0], group_bindings=mb)
                    if at is not None:
                        alpha_tex, alpha_map = at.image, find_upstream_mapping(at)
                        break
            tr_lift = None
            tr_col = None
            if has_translucent:
                tr, tb = translucent_nodes[0]
                tr_col = eval_color_default(tr.inputs.get("Color"), (0.5, 0.5, 0.5), tb)
                if alpha_tex is not None:
                    # Alpha-masked backlit foliage: preserve mask opacity (no refractive glass), bake conservative backlit tint lift
                    tr_lift = [c * 0.25 for c in tr_col]
            t = find_upstream_tex_image(d.inputs.get("Color"), group_bindings=db)
            if t is not None:
                base_tex = bake_modulated_texture(d.inputs.get("Color"), t, db, extra_lift=tr_lift)
                base_map = find_upstream_mapping(t)
            else:
                base_col = eval_color_default(d.inputs.get("Color"), (0.65, 0.65, 0.65), db)
            normal_src = extract_normal_source(d.inputs.get("Normal"), db)
            if has_gloss:
                g, gb = gloss_nodes[0]
                if normal_src is None:
                    normal_src = extract_normal_source(g.inputs.get("Normal"), gb)
                g_rough = eval_scalar_default(g.inputs.get("Roughness"), 0.25, gb)
                mix_fac = by_type.get("ShaderNodeMixShader", [(None, 0.2, None)])[0][1]
                # Blend matte diffuse & glossy lobe into realistic dielectric roughness
                if any(w in name_l for w in ("metal", "chrome", "steel", "brass", "iron", "gold", "copper", "alu")) and not any(w in name_l for w in ("plastic", "plastique")) and mix_fac >= 0.45:
                    metal_val = 0.9
                    rough_val = max(0.08, min(0.55, g_rough))
                else:
                    metal_val = 0.0
                    rough_val = max(0.06, min(0.92, g_rough * 0.65 + (1.0 - max(0.0, min(1.0, mix_fac))) * 0.35))
                    if any(w in name_l for w in ("varnish", "polish", "porcelain", "marble", "lacquer", "glossy", "plastique", "plastic")):
                        coat_val = 0.45
                        coat_rough = max(0.04, min(0.25, g_rough))
            else:
                rough_val = 0.85
            if has_translucent and alpha_tex is None and "ShaderNodeAddShader" in by_type and tr_col is not None:
                tr_luma = 0.2126 * tr_col[0] + 0.7152 * tr_col[1] + 0.0722 * tr_col[2]
                if tr_luma >= 0.20 and ("lotus" in name_l or "petal" in name_l or "flower" in name_l):
                    # Thin backlit petals (e.g. Barcelona lotus): thin-walled rough transmission preserves sunset backlight
                    trans_val = 0.45
                    ior_val = 1.05
                    rough_val = max(rough_val, 0.55)
            if has_emit:
                e, _, eb = by_type["ShaderNodeEmission"][0]
                emit_col = eval_color_default(e.inputs.get("Color"), (1.0, 0.95, 0.85), eb)
                emit_str = eval_scalar_default(e.inputs.get("Strength"), 2.0, eb)
            kind = "legacy-diffuse-glossy"
        else:
            kind = "legacy-fallback"

    face_dependent_emission = kind == "legacy-emission" and has_face_dependent_emission(by_type)
    if kind == "legacy-fallback" or face_dependent_emission or (source_contract and source_contract.get("unresolved")):
        fidelity = "unsupported"
    elif normal_src is not None and normal_src[0] == "bump":
        fidelity = "baked"
    elif kind == "principled-cleaned" and orig_node_count <= 8:
        fidelity = "exact"
    else:
        fidelity = "bounded"

    # Rebuild clean single-Principled node tree for guaranteed 100% glTF export fidelity
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    out.location = (400, 0)
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (0, 0)
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    t_node = None
    alpha_masked = False
    if base_tex is not None and is_valid_image(base_tex):
        t_node = wire_tex_with_mapping(nt, base_tex, "sRGB", base_map)
        nt.links.new(t_node.outputs["Color"], bsdf.inputs["Base Color"])
        if (
            alpha_tex is None
            and base_tex.channels == 4
            and any(k in mat.name.lower() for k in ("leaf", "leaves", "grass", "bush", "foliage", "ivy", "tree", "wire", "dustbin", "lotus"))
            and image_has_meaningful_alpha(base_tex, use_alpha_channel=True)
        ):
            alpha_tex = base_tex
            alpha_map = base_map
    else:
        bsdf.inputs["Base Color"].default_value = (
            max(0.0, min(1.0, base_col[0])),
            max(0.0, min(1.0, base_col[1])),
            max(0.0, min(1.0, base_col[2])),
            1.0,
        )

    if rough_tex is not None and is_valid_image(rough_tex):
        r_node = wire_tex_with_mapping(nt, rough_tex, "Non-Color", rough_map)
        nt.links.new(r_node.outputs["Color"], bsdf.inputs["Roughness"])
    else:
        bsdf.inputs["Roughness"].default_value = rough_val if pure_glass_source else max(0.02, min(1.0, rough_val))

    if metal_tex is not None and is_valid_image(metal_tex):
        m_node = wire_tex_with_mapping(nt, metal_tex, "Non-Color", metal_map)
        nt.links.new(m_node.outputs["Color"], bsdf.inputs["Metallic"])
    else:
        bsdf.inputs["Metallic"].default_value = max(0.0, min(1.0, metal_val))

    t_sock = bsdf.inputs.get("Transmission Weight") or bsdf.inputs.get("Transmission")
    if t_sock is not None:
        t_sock.default_value = max(0.0, min(1.0, trans_val))
    if bsdf.inputs.get("IOR") is not None:
        bsdf.inputs["IOR"].default_value = max(1.0, min(2.5, ior_val))
    if coat_val > 1e-4:
        c_sock = bsdf.inputs.get("Coat Weight") or bsdf.inputs.get("Clearcoat")
        if c_sock is not None:
            c_sock.default_value = max(0.0, min(1.0, coat_val))
        cr_sock = bsdf.inputs.get("Coat Roughness") or bsdf.inputs.get("Clearcoat Roughness")
        if cr_sock is not None:
            cr_sock.default_value = max(0.02, min(1.0, coat_rough))

    if emit_str > 1e-4:
        ec_sock = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
        es_sock = bsdf.inputs.get("Emission Strength")
        if ec_sock is not None:
            if kind == "legacy-emission" and t_node is not None:
                nt.links.new(t_node.outputs["Color"], ec_sock)
            else:
                ec_sock.default_value = (emit_col[0], emit_col[1], emit_col[2], 1.0)
        if es_sock is not None:
            es_sock.default_value = emit_str

    if alpha_tex is not None and is_valid_image(alpha_tex):
        use_a = alpha_tex.channels == 4
        if image_has_meaningful_alpha(alpha_tex, use_alpha_channel=use_a):
            if alpha_tex == base_tex and t_node is not None:
                a_out = t_node.outputs["Alpha"] if use_a else t_node.outputs["Color"]
            else:
                a_node = wire_tex_with_mapping(nt, alpha_tex, "Non-Color", alpha_map)
                a_out = a_node.outputs["Alpha"] if use_a else a_node.outputs["Color"]
            # Blender 4.2+/5.x glTF 2.0 exporter maps GREATER_THAN math on Alpha to alphaMode="MASK".
            gt = nt.nodes.new("ShaderNodeMath")
            gt.operation = "GREATER_THAN"
            gt.inputs[1].default_value = 0.5
            nt.links.new(a_out, gt.inputs[0])
            nt.links.new(gt.outputs["Value"], bsdf.inputs["Alpha"])
            mat.blend_method = "CLIP"
            mat.use_backface_culling = False
            alpha_masked = True
    elif alpha_val < 0.99 and trans_val < 0.05:
        bsdf.inputs["Alpha"].default_value = max(0.0, min(1.0, alpha_val))
        mat.blend_method = "BLEND"

    if normal_src is not None:
        n_kind, n_img, n_map, n_str = normal_src
        final_n_img = n_img if n_kind == "normal" else bump_image_to_normal_map(n_img, n_str)
        if final_n_img is not None and is_valid_image(final_n_img):
            n_tex = wire_tex_with_mapping(nt, final_n_img, "Non-Color", n_map)
            nm = nt.nodes.new("ShaderNodeNormalMap")
            nm.inputs["Strength"].default_value = max(0.1, min(1.5, n_str if n_kind == "normal" else 0.75))
            nt.links.new(n_tex.outputs["Color"], nm.inputs["Color"])
            nt.links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])

    # Glass, thin architectural elements, and emissive portal cards benefit from double-sided flag when single-sheet
    if trans_val > 0.5 or kind == "legacy-emission":
        mat.use_backface_culling = False
    if alpha_masked:
        mat["__ee_alpha_mask"] = 1
    if face_dependent_emission:
        return "legacy-face-dependent-emission", fidelity
    return kind, fidelity


def patch_glb_semantics(glb_path, masked_names, shadowless_nodes=None, source_contracts=None):
    """Guarantee glTF alphaMode='MASK' + alphaCutoff=0.5 and EEngine node.extras.castShadow=false."""
    shadowless_nodes = set(shadowless_nodes or ())
    source_contracts = source_contracts or {}
    if not masked_names and not shadowless_nodes and not source_contracts:
        return 0, 0
    import struct
    with open(glb_path, "rb") as f:
        data = f.read()
    if len(data) < 20 or data[:4] != b"glTF":
        return 0, 0
    version, _total_len = struct.unpack_from("<II", data, 4)
    json_len, json_type = struct.unpack_from("<II", data, 12)
    if json_type != 0x4E4F534A:
        return 0, 0
    gltf = json.loads(data[20:20 + json_len].decode("utf-8"))
    rest = data[20 + json_len:]
    patched_masks = 0
    patched_contracts = set()
    for mat in gltf.get("materials", ()):
        name = mat.get("name")
        if name in source_contracts:
            extras = mat.setdefault("extras", {})
            extras["eengineSourceMaterialContract"] = source_contracts[name]["digest"]
            patched_contracts.add(name)
        if name in masked_names and mat.get("alphaMode") != "MASK":
            mat["alphaMode"] = "MASK"
            mat["alphaCutoff"] = 0.5
            patched_masks += 1
    patched_shadowless = 0
    if shadowless_nodes:
        for node in gltf.get("nodes", ()):
            if node.get("name") in shadowless_nodes:
                extras = node.get("extras")
                if not isinstance(extras, dict):
                    extras = {}
                    node["extras"] = extras
                if extras.get("castShadow") is not False:
                    extras["castShadow"] = False
                    patched_shadowless += 1
    if patched_contracts != set(source_contracts):
        raise ValueError("Source material contract has no actual GLB slot: "+str(set(source_contracts)-patched_contracts))
    if patched_masks == 0 and patched_shadowless == 0 and not patched_contracts:
        return 0, 0
    new_json = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    pad = (4 - (len(new_json) % 4)) % 4
    new_json += b" " * pad
    total_len = 12 + 8 + len(new_json) + len(rest)
    header = struct.pack("<4sIIII", b"glTF", version, total_len, len(new_json), 0x4E4F534A)
    with open(glb_path, "wb") as f:
        f.write(header)
        f.write(new_json)
        f.write(rest)
    return patched_masks, patched_shadowless


def is_cycles_portal_helper_material(mat):
    """True for Cycles window light-portal helper planes (Backfacing/LightPath Transparent + Sky/Emission)."""
    if mat is None or not mat.use_nodes or mat.node_tree is None:
        return False
    if "portal" not in safe_name(mat, "").lower():
        return False
    types = {n.bl_idname for n in mat.node_tree.nodes}
    return "ShaderNodeBsdfTransparent" in types and "ShaderNodeEmission" in types


def extract_directional_sky_portal(mat):
    """Exact private source profile for a constant authored Backfacing mix of
    transparent and Reflection->Hosek sky->RGB curve->HSV->Emission.
    This is source provenance, never an assertion that a GLB fallback is equivalent.
    Other graph topologies are not silently fitted to this schema."""
    if not mat or not mat.use_nodes or not mat.node_tree:
        return None
    nt = mat.node_tree

    def linked(socket, kind, output=None):
        if socket is None or not socket.is_linked or len(socket.links) != 1:
            return None
        link = socket.links[0]
        if link.from_node.bl_idname != kind or (output is not None and link.from_socket.name != output):
            return None
        return link.from_node

    def value(node, name):
        socket = node.inputs.get(name)
        if socket is None or socket.is_linked:
            raise ValueError("Nonconstant directional portal socket " + name)
        v = socket.default_value
        return float(v) if isinstance(v, (int, float)) else list(v)

    out = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial" and n.is_active_output), None)
    mix = linked(out.inputs["Surface"], "ShaderNodeMixShader") if out else None
    if not mix or not linked(mix.inputs[0], "ShaderNodeNewGeometry", "Backfacing"):
        return None
    transparent = linked(mix.inputs[1], "ShaderNodeBsdfTransparent")
    emit = linked(mix.inputs[2], "ShaderNodeEmission")
    hsv = linked(emit.inputs["Color"], "ShaderNodeHueSaturation") if emit else None
    rgb = linked(hsv.inputs["Color"], "ShaderNodeRGBCurve") if hsv else None
    sky = linked(rgb.inputs["Color"], "ShaderNodeTexSky") if rgb else None
    if not transparent or not sky or sky.sky_type != "HOSEK_WILKIE" or not linked(sky.inputs["Vector"], "ShaderNodeTexCoord", "Reflection"):
        return None
    try:
        mapping = rgb.mapping
        profile = {
            "kind": "backface-reflection-hosek-sky-v1",
            "material": mat.name,
            "sky": {"type": sky.sky_type, "sunDirectionBlender": list(sky.sun_direction),
                    "turbidity": float(sky.turbidity), "groundAlbedo": float(sky.ground_albedo)},
            "rgbCurve": {"factor": value(rgb, "Fac"), "useClip": bool(mapping.use_clip),
                         "clip": [float(mapping.clip_min_x), float(mapping.clip_max_x), float(mapping.clip_min_y), float(mapping.clip_max_y)],
                         "tone": mapping.tone, "extend": mapping.extend,
                         "blackLevel": list(mapping.black_level), "whiteLevel": list(mapping.white_level),
                         "channels": [[{"xy": list(pt.location), "handle": pt.handle_type} for pt in c.points] for c in mapping.curves]},
            "hsv": {k: value(hsv, k) for k in ("Hue", "Saturation", "Value", "Fac")},
            "strength": value(emit, "Strength"),
            "transparentColor": value(transparent, "Color"),
        }
        # Keep the exact authored graph even when the local source evaluator is
        # unavailable; the engine must not silently substitute a constant.
        try:
            import importlib.util
            source_path = os.path.join(os.path.dirname(__file__), "authored_sky.py")
            spec = importlib.util.spec_from_file_location("_eengine_authored_sky", source_path)
            source = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(source)
            profile["evaluation"] = source.source_evaluation(profile["sky"], mapping)
            import hashlib
            with open(source_path, "rb") as source_file:
                profile["evaluation"]["extractorSha256"] = hashlib.sha256(source_file.read()).hexdigest()
        except (ValueError, ImportError, OSError, AttributeError, TypeError) as error:
            profile["evaluationUnavailable"] = str(error)
        return profile
    except (ValueError, AttributeError, TypeError):
        return None


def extract_directional_portal_profiles(scene):
    profiles = {}
    fields = ("visible_camera", "visible_shadow", "visible_diffuse", "visible_glossy",
              "visible_transmission", "visible_volume_scatter")
    for ob in scene.objects:
        if ob.type != "MESH" or ob.hide_render:
            continue
        mats = [slot.material for slot in ob.material_slots if slot.material]
        if len(mats) != 1:
            continue  # unsupported whole-object material assignment is not fitted
        mat = mats[0]
        profile = extract_directional_sky_portal(mat)
        if not profile:
            continue
        p = profiles.setdefault(mat.name, {**profile, "instances": []})
        p["instances"].append({"sourceName": safe_name(ob, "mesh"),
                               "rayVisibility": {f: bool(getattr(ob, f)) for f in fields}})
    for p in profiles.values():
        p["instances"].sort(key=lambda v: v["sourceName"])
    return [profiles[name] for name in sorted(profiles)]


def build_clean_export_scene(orig_scene, max_per_emitter):
    """Build a fresh Blender scene with deduplicated evaluated meshes and instanced object transforms.

    IMPORTANT: Never retain `inst.object` across depsgraph iterator steps (Blender reuses/frees
    evaluated RNA instances between iterations). Bake/cache persistent `bpy.data.meshes` inside
    the loop and store only `(clean_mesh, matrix_copy, str_name)`.
    """
    depsgraph = bpy.context.evaluated_depsgraph_get()
    export_scene = bpy.data.scenes.new("__EEngineExport")

    mesh_cache = {}
    all_insts = []
    emitter_buckets = {}

    for inst in depsgraph.object_instances:
        ob = inst.object
        if ob is None or ob.type != "MESH" or ob.hide_render:
            continue
        if not inst.is_instance and ob.particle_systems:
            if not getattr(ob, "show_instancer_for_render", True):
                continue
        if ob.data is None:
            continue
        # Preserve object-linked material slot overrides (e.g. classroom ceilingLamp_light & bulletin drawings!)
        slot_mats = [sl.material for sl in ob.material_slots]
        # Camera visibility is only one ray class. Authored light-emitting portal
        # geometry must survive the geometry product even when camera-hidden;
        # its real ray/material profile is carried (or explicitly unsupported).

        # Key deduplication by evaluated data pointer + modifier types + effective slot materials
        mod_sig = tuple(m.type for m in ob.modifiers) if ob.modifiers else ()
        slot_sig = tuple(m.as_pointer() if m is not None else 0 for m in slot_mats)
        cache_key = (ob.data.as_pointer(), mod_sig, slot_sig)
        clean_mesh = mesh_cache.get(cache_key)
        if clean_mesh is None:
            try:
                clean_mesh = bpy.data.meshes.new_from_object(
                    ob, preserve_all_data_layers=True, depsgraph=depsgraph
                )
            except Exception:
                clean_mesh = None
            if clean_mesh is None or len(clean_mesh.polygons) == 0:
                if clean_mesh is not None:
                    bpy.data.meshes.remove(clean_mesh)
                mesh_cache[cache_key] = False
                continue
            # Apply object-linked material slot overrides onto the exported mesh data block
            for s_idx, s_mat in enumerate(slot_mats):
                if s_mat is not None:
                    if s_idx < len(clean_mesh.materials):
                        clean_mesh.materials[s_idx] = s_mat
                    else:
                        clean_mesh.materials.append(s_mat)
            clean_mesh.name = f"M_{safe_name(ob.data, 'mesh')[:48]}"
            clean_mesh.calc_loop_triangles()
            mesh_cache[cache_key] = clean_mesh
        elif clean_mesh is False:
            continue

        mw = inst.matrix_world.copy()
        ob_name = safe_name(ob, "mesh")
        casts_shadow = bool(getattr(ob, "visible_shadow", True))
        if inst.is_instance and inst.parent is not None:
            ek = safe_name(inst.parent, "emitter")
            emitter_buckets.setdefault(ek, []).append((clean_mesh, mw, ob_name, casts_shadow))
        else:
            all_insts.append((clean_mesh, mw, ob_name, casts_shadow))

    kept_emitter_stats = {}
    for ek, items in emitter_buckets.items():
        n = len(items)
        if 0 < max_per_emitter < n:
            stride = n / float(max_per_emitter)
            sampled = [items[int(i * stride)] for i in range(max_per_emitter)]
        else:
            sampled = items
        kept_emitter_stats[ek] = {"total": n, "kept": len(sampled)}
        for idx, (clean_mesh, mw, ob_name, casts_shadow) in enumerate(sampled):
            all_insts.append((clean_mesh, mw, f"{ek}__{ob_name}_{idx}", casts_shadow))

    total_tris = 0
    total_objs = 0
    shadowless_nodes = set()
    directional_portal_nodes = []
    directional_materials = {m.name for m in bpy.data.materials if extract_directional_sky_portal(m) is not None}
    for clean_mesh, mw, obj_name, casts_shadow in all_insts:
        total_tris += len(clean_mesh.loop_triangles)
        new_ob = bpy.data.objects.new(obj_name[:60], clean_mesh)
        new_ob.matrix_world = mw
        if not casts_shadow:
            shadowless_nodes.add(new_ob.name)
        portals = [m.name for m in clean_mesh.materials if m and m.name in directional_materials]
        if portals:
            directional_portal_nodes.append({"sourceName": obj_name, "nodeName": new_ob.name, "materials": portals})
        export_scene.collection.objects.link(new_ob)
        total_objs += 1

    unique_count = sum(1 for v in mesh_cache.values() if v is not False)
    return export_scene, {
        "uniqueMeshes": unique_count,
        "exportedInstances": total_objs,
        "exportedTriangles": total_tris,
        "shadowlessInstances": len(shadowless_nodes),
        "emitterSampling": kept_emitter_stats,
        **({"directionalPortalNodes": directional_portal_nodes} if directional_portal_nodes else {}),
    }, shadowless_nodes


def bind_directional_portal_export_nodes(profiles, nodes):
    # Use actual exporter-created node identities (Blender may suffix names),
    # not a guessed glTF node name or nearest positional match.
    for p in profiles:
        for inst in p["instances"]:
            matches = [n for n in nodes if n["sourceName"] == inst["sourceName"] and p["material"] in n["materials"]]
            if len(matches) != 1:
                raise ValueError("Unresolved directional portal node identity: " + inst["sourceName"])
            inst["nodeName"] = matches[0]["nodeName"]


def bind_directional_portal_product_materials(export_scene, profiles):
    """Publish exact source ray visibility as distinct cooked material roles,
    and admit only actual rectangle components proved from source triangles."""
    from mathutils import Vector
    def rectangles(ob):
        mesh = ob.data
        mesh.calc_loop_triangles()
        tris = [tuple(int(v) for v in tri.vertices) for tri in mesh.loop_triangles]
        remaining = set(range(len(tris)))
        result = []
        while remaining:
            component = {min(remaining)}
            vertices = set(tris[next(iter(component))])
            while True:
                found = {i for i in remaining if vertices.intersection(tris[i])}
                if found == component:
                    break
                component = found
                vertices.update(v for i in found for v in tris[i])
            remaining.difference_update(component)
            if len(component) != 2 or len(vertices) != 4:
                return None
            counts = {}
            directed = []
            for i in sorted(component):
                t = tris[i]
                for a,b in zip(t,t[1:]+t[:1]):
                    edge = tuple(sorted((a,b)))
                    counts[edge] = counts.get(edge,0)+1
                    directed.append((a,b))
            boundary = {(a,b) for a,b in directed if counts[tuple(sorted((a,b)))]==1}
            if len(boundary)!=4 or len([x for x in counts.values() if x==2])!=1:
                return None
            v0=min(vertices); order=[v0]
            for j in range(3):
                nexts=[b for a,b in boundary if a==order[-1] and b not in order]
                if len(nexts)!=1:
                    return None
                order.append(nexts[0])
            if (order[-1],order[0]) not in boundary:
                return None
            p=[ob.matrix_world @ mesh.vertices[v].co for v in order]
            e=[p[(j+1)%4]-p[j] for j in range(4)]
            w,h=e[0].length,e[1].length
            tol=max(w,h)*1e-5
            if min(w,h)<=1e-6 or (e[0]+e[2]).length>tol or (e[1]+e[3]).length>tol or abs(e[0].dot(e[1]))>w*h*1e-5:
                return None
            n=e[0].cross(e[1]).normalized()
            source_area=0.0
            for i in component:
                a,b,c=[ob.matrix_world @ mesh.vertices[v].co for v in tris[i]]
                cross=(b-a).cross(c-a)
                if cross.length<=0 or cross.normalized().dot(n)<1-1e-5:
                    return None
                source_area+=cross.length*.5
            if abs(source_area-w*h)>w*h*1e-5:
                return None
            result.append({"sourceTriangleIndices":sorted(component),"corners": [b2e_vec(v) for v in p],
                           "authoredNormal":b2e_vec(n),"area":source_area})
        return result
    for profile in profiles:
        variants={}
        for inst in profile["instances"]:
            ob=export_scene.objects.get(inst["nodeName"])
            if ob is None or len(ob.data.materials)!=1 or ob.data.materials[0].name!=profile["material"]:
                raise ValueError("Missing bound directional portal source material "+inst["nodeName"])
            flags=inst["rayVisibility"]
            # The current private material path explicitly handles primary/non-camera
            # and mesh castShadow; other source-class differences must not be guessed.
            if not all(flags[k] for k in ("visible_diffuse","visible_glossy","visible_transmission","visible_volume_scatter")):
                raise ValueError("Unadmitted authored directional portal ray class")
            inst["rectProposals"]=rectangles(ob)
            variant=variants.get((flags["visible_camera"],flags["visible_shadow"]))
            if variant is None:
                variant=ob.data.materials[0].copy()
                variant.name="__ee_portal_"+profile["material"]+("_primary" if flags["visible_camera"] else "_noncamera")+("_shadow" if flags["visible_shadow"] else "_noshadow")
                variants[(flags["visible_camera"],flags["visible_shadow"])]=variant
            if ob.data.users>1:
                ob.data=ob.data.copy()
            ob.data.materials[0]=variant
            inst["exportMaterial"]=variant.name


def main():
    args = parse_args()
    orig_scene = bpy.context.scene

    # 1. Relink missing/relative linked-library textures BEFORE making local
    fixed_imgs, missing_imgs = relink_images(args.source_root)
    print(f"[export] Relinked {fixed_imgs} textures; still missing: {len(missing_imgs)} {missing_imgs[:8]}", flush=True)

    # 2. Extract exact original cameras, lights, world & view_settings
    meta = extract_scene_meta(orig_scene, args.scene_id, args.out_meta)

    # 3. Build deduplicated export scene BEFORE make_local (make_local on legacy linked libs
    # can introduce dangling object names; evaluated depsgraph already resolves all linked meshes/materials).
    export_scene, geom_stats, shadowless_nodes = build_clean_export_scene(orig_scene, args.max_per_emitter)
    bind_directional_portal_export_nodes(meta.get("directionalPortalProfiles", []), geom_stats.get("directionalPortalNodes", []))
    bind_directional_portal_product_materials(export_scene, meta.get("directionalPortalProfiles", []))

    # 4. Make exported meshes and their materials local so materials can be normalized in place
    copied_mats = {}
    used_mats = set()
    for ob in export_scene.objects:
        if ob.type == "MESH" and ob.data:
            for idx, mat in enumerate(ob.data.materials):
                if mat is not None:
                    if mat.library is not None:
                        local_mat = copied_mats.get(mat)
                        if local_mat is None:
                            local_mat = mat.copy()
                            local_mat.name = f"L_{safe_name(mat, 'mat')[:48]}"
                            copied_mats[mat] = local_mat
                        ob.data.materials[idx] = local_mat
                        mat = local_mat
                    used_mats.add(mat)

    # Relink any images referenced by copied materials
    fixed2, missing2 = relink_images(args.source_root)
    if fixed2:
        print(f"[export] Relinked {fixed2} additional textures; missing: {len(missing2)}", flush=True)

    # 5. Normalize all materials referenced by exported meshes to clean glTF Principled BSDF
    mat_summary = {}
    fidelity_census = {"exact": 0, "baked": 0, "bounded": 0, "unsupported": 0}
    masked_names = set()
    unresolved_face_emission = []
    source_contracts = {}
    material_conversion = []
    asset_dir=os.path.join(os.path.dirname(os.path.abspath(args.out_meta)),"source-material-assets")
    for mat in sorted(used_mats,key=lambda m:m.name):
        contract=source_material_contract(mat,asset_dir)
        kind, fidelity = normalize_material(mat,contract)
        material_conversion.append({"material":mat.name,"conversion":kind,"fidelity":fidelity})
        if contract:
            contract["conversion"]=kind
            contract["fidelity"]=fidelity
            payload=json.dumps(contract,sort_keys=True,separators=(",",":"),ensure_ascii=True)
            contract["digest"]=hashlib.sha256(payload.encode()).hexdigest()
            contract["payload"]=payload
            source_contracts[mat.name]=contract
        mat_summary[kind] = mat_summary.get(kind, 0) + 1
        fidelity_census[fidelity] = fidelity_census.get(fidelity, 0) + 1
        if kind == "legacy-face-dependent-emission":
            unresolved_face_emission.append("material-face-dependent-emission-unresolved:" + mat.name)
        if mat.get("__ee_alpha_mask"):
            masked_names.add(mat.name)
    meta["sourceIssues"].extend(sorted(unresolved_face_emission))
    if source_contracts:
        meta["sourceMaterialContracts"]=list(source_contracts.values())
        for contract in source_contracts.values():
            meta["sourceIssues"].extend("source-material-unresolved:"+contract["material"]+":"+issue for issue in contract.get("unresolved",[]))
    meta["materialConversion"]=material_conversion

    # 6. Switch active window scene to export_scene and export binary .glb
    bpy.context.window.scene = export_scene
    os.makedirs(os.path.dirname(os.path.abspath(args.out_glb)), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=os.path.abspath(args.out_glb),
        export_format="GLB",
        use_selection=False,
        use_active_scene=True,
        export_yup=True,
        export_apply=False,
        export_texcoords=True,
        export_normals=True,
        export_tangents=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
        export_cameras=False,
        export_lights=False,
        export_extras=False,
        export_animations=False,
        export_skins=False,
    )
    patched_masks, patched_shadowless = patch_glb_semantics(
        os.path.abspath(args.out_glb), masked_names, shadowless_nodes, source_contracts
    )
    if patched_masks or patched_shadowless:
        print(
            f"[export] Patched GLB semantics: {patched_masks} cutout masks, {patched_shadowless} shadowless nodes",
            flush=True,
        )

    meta["exportStats"] = {
        **geom_stats,
        "materialsNormalized": mat_summary,
        "materialCensus": fidelity_census,
        "texturesRelinked": fixed_imgs + fixed2,
        "texturesMissing": len(missing2),
        "glbBytes": os.path.getsize(args.out_glb),
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out_meta)), exist_ok=True)
    with open(args.out_meta, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2, ensure_ascii=False)
        f.write("\n")

    print("[export] Done:", json.dumps(meta["exportStats"], ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
