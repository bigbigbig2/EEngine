#!/usr/bin/env python3
"""
EEngine Layer 1 Physical Ground Truth Renderer (Blender 5.3+ Cycles Headless).

Renders exact coordinate-, material-, camera-, and light-matched multi-layer 16f Linear EXR
AOVs (Combined, DiffDir, DiffInd, GlossDir, GlossInd, AO, Normal, DiffCol, Emit) on GPU (CUDA)
for controlled EEngine benchmarks (`gi-lab`, `white-furnace`) or arbitrary glTF/GLB assets.

Coordinate convention:
  EEngine right-handed Y-up (x, y, z) -> Blender right-handed Z-up (x, -z, y).
  Yaw around +Y in EEngine maps to rotation around +Z by +yaw in Blender.
"""
import argparse
import json
import math
import os
import sys

import bpy
from mathutils import Euler, Matrix, Vector


def e2b_pos(p):
    return (float(p[0]), -float(p[2]), float(p[1]))


def e2b_size(s):
    return (float(s[0]), float(s[2]), float(s[1]))


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser(description="Render EEngine Cycles physical AOV EXR ground truth")
    parser.add_argument("--scene", choices=["gi-lab", "white-furnace", "gltf"], default="gi-lab")
    parser.add_argument("--view", default="cornell", help="Named view for gi-lab (cornell|alcove|specular|pillars|thinwall|shutter)")
    parser.add_argument("--lighting", choices=["authored", "local-only", "emissive-only"], default="authored")
    parser.add_argument("--sun-elevation", type=float, default=48.0)
    parser.add_argument("--sun-azimuth", type=float, default=25.0)
    parser.add_argument("--sun-intensity", type=float, default=1.8)
    parser.add_argument("--world-radiance", type=float, default=0.08, help="Constant uniform world radiance for authored preset")
    parser.add_argument("--contact-ao-distance", type=float, default=1.2, help="Physical radius (m) for ContactAO_1m2 Shader AOV")
    parser.add_argument("--gltf", default=None, help="Path to .glb/.gltf when --scene gltf")
    parser.add_argument("--camera-json", default=None, help="Optional JSON overriding camera {position, target, fovDegrees}")
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument("--samples", type=int, default=128)
    parser.add_argument("--max-bounces", type=int, default=8)
    parser.add_argument("--denoise", action="store_true", default=False)
    parser.add_argument("--cpu", action="store_true", default=False)
    parser.add_argument("--out", required=True, help="Output directory for cycles_aov.exr, cycles_preview.png, cycles_meta.json")
    return parser.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def configure_cycles(scene, args):
    scene.render.engine = "CYCLES"
    scene.cycles.samples = args.samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.015
    scene.cycles.use_denoising = bool(args.denoise)
    scene.cycles.max_bounces = args.max_bounces
    scene.cycles.diffuse_bounces = min(4, args.max_bounces)
    scene.cycles.glossy_bounces = min(4, args.max_bounces)
    scene.cycles.transmission_bounces = min(4, args.max_bounces)
    scene.cycles.transparent_max_bounces = 4
    scene.cycles.sample_clamp_direct = 0.0
    scene.cycles.sample_clamp_indirect = 20.0

    # Configure CUDA on GTX 1650 Ti unless --cpu forced
    device_used = "CPU"
    if not args.cpu:
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            for backend in ("CUDA", "OPTIX"):
                try:
                    prefs.compute_device_type = backend
                    prefs.get_devices()
                    gpu_devs = [d for d in prefs.devices if d.type == backend]
                    if gpu_devs:
                        for d in prefs.devices:
                            d.use = (d.type == backend)
                        scene.cycles.device = "GPU"
                        device_used = f"{backend}:{gpu_devs[0].name}"
                        break
                except Exception:
                    continue
        except Exception as exc:
            print(f"[cycles] GPU setup fallback to CPU: {exc}", flush=True)
    if device_used == "CPU":
        scene.cycles.device = "CPU"

    scene.render.resolution_x = args.width
    scene.render.resolution_y = args.height
    scene.render.resolution_percentage = 100
    scene.render.pixel_aspect_x = 1.0
    scene.render.pixel_aspect_y = 1.0

    # Enable all physical AOV passes on ViewLayer
    vl = scene.view_layers[0]
    vl.use_pass_combined = True
    vl.use_pass_diffuse_direct = True
    vl.use_pass_diffuse_indirect = True
    vl.use_pass_diffuse_color = True
    vl.use_pass_glossy_direct = True
    vl.use_pass_glossy_indirect = True
    vl.use_pass_glossy_color = True
    vl.use_pass_ambient_occlusion = True
    vl.use_pass_normal = True
    vl.use_pass_emit = True
    vl.use_pass_z = True

    # Register physical short-range ContactAO_1m2 + pure BaseColor Shader AOVs
    for aov_name, aov_type in (("ContactAO_1m2", "VALUE"), ("BaseColor", "COLOR")):
        if not any(a.name == aov_name for a in vl.aovs):
            aov = vl.aovs.add()
            aov.name = aov_name
            aov.type = aov_type

    return device_used


def attach_contact_ao_aov(nt, distance=1.2, base_color=None):
    """Attach physical finite-radius Cycles Ambient Occlusion + BaseColor Shader AOVs."""
    ao_node = nt.nodes.new("ShaderNodeAmbientOcclusion")
    ao_node.samples = 16
    ao_node.only_local = False
    ao_node.inputs["Distance"].default_value = float(distance)
    aov_out = nt.nodes.new("ShaderNodeOutputAOV")
    aov_out.aov_name = "ContactAO_1m2"
    nt.links.new(ao_node.outputs["AO"], aov_out.inputs["Value"])
    if base_color is not None:
        rgb_node = nt.nodes.new("ShaderNodeRGB")
        rgb_node.outputs["Color"].default_value = (float(base_color[0]), float(base_color[1]), float(base_color[2]), 1.0)
        bc_out = nt.nodes.new("ShaderNodeOutputAOV")
        bc_out.aov_name = "BaseColor"
        nt.links.new(rgb_node.outputs["Color"], bc_out.inputs["Color"])


def make_pbr_material(name, base_color, roughness=0.85, metallic=0.0, emissive=(0.0, 0.0, 0.0), clearcoat=0.0, clearcoat_roughness=0.1, contact_ao_distance=1.2):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (base_color[0], base_color[1], base_color[2], 1.0)
    bsdf.inputs["Roughness"].default_value = float(roughness)
    bsdf.inputs["Metallic"].default_value = float(metallic)
    if "IOR" in bsdf.inputs:
        bsdf.inputs["IOR"].default_value = 1.5  # F0 = 0.04 matching glTF / EEngine StandardMaterial
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.5
    if any(c > 0.0 for c in emissive):
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = (emissive[0], emissive[1], emissive[2], 1.0)
            bsdf.inputs["Emission Strength"].default_value = 1.0
    if clearcoat > 0.0 and "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = float(clearcoat)
        bsdf.inputs["Coat Roughness"].default_value = float(clearcoat_roughness)
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    # Match EEngine G-Buffer RT0 diffuse albedo = base_color * (1 - metallic)
    diff_albedo = tuple(float(c) * (1.0 - float(metallic)) for c in base_color)
    attach_contact_ao_aov(nt, distance=contact_ao_distance, base_color=diff_albedo)
    return mat


def add_box(name, size_e, pos_e, mat, yaw_deg=0.0):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=e2b_pos(pos_e))
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = e2b_size(size_e)
    if abs(yaw_deg) > 1e-6:
        obj.rotation_euler = Euler((0.0, 0.0, math.radians(yaw_deg)), "XYZ")
    obj.data.materials.append(mat)
    return obj


def add_sphere(name, radius, pos_e, mat):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=float(radius), location=e2b_pos(pos_e))
    obj = bpy.context.active_object
    obj.name = name
    for poly in obj.data.polygons:
        poly.use_smooth = True
    obj.data.materials.append(mat)
    return obj


def add_cylinder(name, radius, height, pos_e, mat):
    # Match EEngine gi-lab createCylinderGeometry(28): uncapped 28-segment cylinder with pure horizontal normals.
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=28,
        radius=float(radius),
        depth=float(height),
        end_fill_type="NOTHING",
        location=e2b_pos(pos_e),
    )
    obj = bpy.context.active_object
    obj.name = name
    for poly in obj.data.polygons:
        poly.use_smooth = True
    obj.data.materials.append(mat)
    return obj


def add_banner(name, size_e, pos_e, mat):
    bpy.ops.mesh.primitive_plane_add(size=1.0, location=e2b_pos(pos_e))
    obj = bpy.context.active_object
    obj.name = name
    # EEngine banner lies in XY plane (normal +Z); rotate X +90 deg in Blender to stand in XZ plane
    obj.rotation_euler = Euler((math.radians(90.0), 0.0, 0.0), "XYZ")
    obj.scale = (float(size_e[0]), float(size_e[1]), 1.0)
    obj.data.materials.append(mat)
    return obj


def set_uniform_world(scene, rgb):
    world = bpy.data.worlds.new("EEngineWorld")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (rgb[0], rgb[1], rgb[2], 1.0)
    bg.inputs["Strength"].default_value = 1.0
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])


def add_sun_light(direction_e, irradiance_rgb):
    # EEngine sun direction points FROM surface TOWARD sun.
    # Blender Sun light emits along local -Z, so local +Z points toward the sun!
    sun_dir_b = Vector(e2b_pos(direction_e)).normalized()
    quat = sun_dir_b.to_track_quat("Z", "Y")
    light_data = bpy.data.lights.new(name="EEngineSun", type="SUN")
    # Blender Sun light energy is in W/m^2 (direct irradiance on perpendicular surface),
    # matching EEngine's authored directional sun irradiance!
    max_c = max(irradiance_rgb[0], irradiance_rgb[1], irradiance_rgb[2], 1e-6)
    light_data.color = (irradiance_rgb[0] / max_c, irradiance_rgb[1] / max_c, irradiance_rgb[2] / max_c)
    light_data.energy = max_c
    light_data.angle = math.radians(0.53)
    light_obj = bpy.data.objects.new(name="EEngineSun", object_data=light_data)
    light_obj.rotation_mode = "QUATERNION"
    light_obj.rotation_quaternion = quat
    bpy.context.collection.objects.link(light_obj)
    return light_obj


def add_point_light(name, pos_e, color_rgb, intensity_cd, radius=0.05):
    # EEngine PointLight intensity is luminous intensity (cd = lm/sr); Blender point light
    # energy is radiant flux in Watts (4 * pi * candela for isotropic point light).
    light_data = bpy.data.lights.new(name=name, type="POINT")
    light_data.color = (color_rgb[0], color_rgb[1], color_rgb[2])
    light_data.energy = float(intensity_cd) * 4.0 * math.pi
    light_data.shadow_soft_size = float(radius)
    light_obj = bpy.data.objects.new(name=name, object_data=light_data)
    light_obj.location = e2b_pos(pos_e)
    bpy.context.collection.objects.link(light_obj)
    return light_obj


def setup_camera(scene, pos_e, target_e, fov_y_deg=48.0, near=0.05, far=160.0):
    cam_data = bpy.data.cameras.new(name="EEngineCamera")
    cam_data.type = "PERSP"
    cam_data.sensor_fit = "VERTICAL"
    cam_data.sensor_height = 24.0
    cam_data.lens = 24.0 / (2.0 * math.tan(math.radians(fov_y_deg) * 0.5))
    cam_data.clip_start = near
    cam_data.clip_end = far

    cam_obj = bpy.data.objects.new(name="EEngineCamera", object_data=cam_data)
    bpy.context.collection.objects.link(cam_obj)
    pos_b = Vector(e2b_pos(pos_e))
    tgt_b = Vector(e2b_pos(target_e))
    direction = (tgt_b - pos_b).normalized()
    cam_obj.location = pos_b
    cam_obj.rotation_mode = "QUATERNION"
    cam_obj.rotation_quaternion = direction.to_track_quat("-Z", "Y")
    scene.camera = cam_obj
    return cam_obj


GI_LAB_VIEWS = {
    "cornell": ([-0.35, 2.65, 8.1], [0.65, 2.2, -1.6]),
    "alcove": ([3.2, 2.05, 1.35], [9.2, 1.85, -0.35]),
    # Note: gi-lab's default specular camera [-5.1, 2.25, 3.65] sits INSIDE the 0.36 m red wall
    # (x in [-5.38, -5.02]). This audit pose sits cleanly inside Zone D overlooking all 5 roughness lanes.
    "specular": ([-5.65, 2.15, 2.85], [-8.6, 0.85, -1.5]),
    "pillars": ([-2.8, 2.3, -1.8], [-0.5, 2.05, -7.8]),
    "thinwall": ([-3.2, 1.55, -7.2], [-3.2, 1.45, -10.5]),
    "shutter": ([-3.6, 3.35, 5.4], [0.5, 2.35, -0.5]),
}


def build_gi_lab(scene, args):
    plaster = make_pbr_material("Plaster neutral", (0.66, 0.64, 0.6), 0.88)
    floor_stone = make_pbr_material("Floor stone", (0.54, 0.52, 0.48), 0.84)
    dark_slate = make_pbr_material("Dark slate", (0.1, 0.11, 0.13), 0.8)
    sandstone = make_pbr_material("Courtyard sandstone", (0.76, 0.67, 0.54), 0.86)
    cornell_red = make_pbr_material("Cornell red wall", (0.68, 0.08, 0.06), 0.9)
    cornell_green = make_pbr_material("Cornell green wall", (0.09, 0.54, 0.12), 0.9)
    white_matte = make_pbr_material("Matte white block", (0.78, 0.77, 0.74), 0.9)
    cobalt_mat = make_pbr_material("Dynamic cobalt bounce block", (0.12, 0.38, 0.86), 0.82)
    dark_room = make_pbr_material("Dark alcove plaster", (0.46, 0.45, 0.43), 0.9)
    banner_blue = make_pbr_material("Double-sided royal blue banner", (0.09, 0.24, 0.72), 0.85)
    banner_crimson = make_pbr_material("Double-sided crimson banner", (0.72, 0.1, 0.09), 0.85)
    emissive_panel = make_pbr_material("Alcove emissive panel", (0.18, 0.16, 0.14), 0.65, 0.0, (4.5, 2.2, 0.6))
    bulb_mat = make_pbr_material("Alcove point bulb", (0.95, 0.92, 0.86), 0.3, 0.0, (5.0, 3.6, 1.9))
    spec_overhead = make_pbr_material("Specular gallery light strip", (0.95, 0.96, 1.0), 0.4, 0.0, (2.2, 2.0, 1.7))

    # Zone A: Cornell Sun Hall
    add_box("Main hall floor", (10.4, 0.3, 13.77), (0, -0.15, 1.685), floor_stone)
    add_box("South back wall", (10.76, 6.02, 0.36), (0, 2.71, 8.75), plaster)
    add_box("Ceiling north strip", (10.76, 0.32, 3.56), (0, 5.56, -3.68), plaster)
    add_box("Ceiling south strip", (10.76, 0.32, 6.67), (0, 5.56, 5.235), plaster)
    add_box("Ceiling west strip", (3.48, 0.32, 3.8), (-3.64, 5.56, 0.0), plaster)
    add_box("Ceiling east strip", (3.48, 0.32, 3.8), (3.64, 5.56, 0.0), plaster)
    add_box("Skylight curb north", (4.16, 0.42, 0.18), (0, 5.93, -1.99), dark_slate)
    add_box("Skylight curb south", (4.16, 0.42, 0.18), (0, 5.93, 1.99), dark_slate)
    add_box("Skylight curb west", (0.18, 0.42, 3.8), (-1.99, 5.93, 0.0), dark_slate)
    add_box("Skylight curb east", (0.18, 0.42, 3.8), (1.99, 5.93, 0.0), dark_slate)

    add_box("Red wall north", (0.36, 5.4, 3.64), (-5.2, 2.7, -3.12), cornell_red)
    add_box("Red wall south", (0.36, 5.4, 7.27), (-5.2, 2.7, 4.935), cornell_red)
    add_box("Red wall lintel", (0.36, 2.2, 2.6), (-5.2, 4.3, 0.0), cornell_red)

    add_box("Green wall north", (0.36, 5.4, 3.64), (5.2, 2.7, -3.12), cornell_green)
    add_box("Green wall south", (0.36, 5.4, 7.27), (5.2, 2.7, 4.935), cornell_green)
    add_box("Green wall lintel", (0.36, 2.2, 2.6), (5.2, 4.3, 0.0), cornell_green)

    add_box("North colonnade lintel", (10.76, 1.4, 0.52), (0, 4.7, -5.2), plaster)
    add_box("North pier west", (1.53, 4.0, 0.52), (-4.615, 2.0, -5.2), plaster)
    add_box("North pier east", (1.53, 4.0, 0.52), (4.615, 2.0, -5.2), plaster)

    add_box("Cornell tall box", (1.5, 2.85, 1.5), (-1.55, 1.425, -1.15), white_matte, 19.0)
    add_box("Cornell short box", (1.45, 1.4, 1.45), (1.45, 0.7, 0.65), white_matte, -22.0)
    add_box("Center reference plinth", (1.05, 0.24, 1.05), (-0.05, 0.12, -0.35), dark_slate)
    add_sphere("Center color-bleed sphere", 0.55, (-0.05, 0.79, -0.35), white_matte)

    # Zone B: Dynamic shutter (open=1 default -> x=-4.2) & moving cobalt box (static default x=-3.4)
    add_box("Dynamic skylight shutter", (4.16, 0.18, 4.16), (-4.2, 6.23, 0.0), dark_slate)
    add_box("Dynamic bounce block", (1.05, 1.65, 1.05), (-3.4, 0.825, 3.1), cobalt_mat)

    # Zone C: Dark Alcove
    add_box("Alcove floor", (6.6, 0.36, 9.2), (8.5, -0.18, 0.0), floor_stone)
    add_box("Alcove ceiling", (6.42, 0.36, 9.2), (8.59, 4.58, 0.0), dark_room)
    add_box("Alcove east wall", (0.36, 4.4, 8.48), (11.62, 2.2, 0.0), dark_room)
    add_box("Alcove south wall", (6.42, 4.4, 0.36), (8.59, 2.2, 4.42), dark_room)
    add_box("Alcove north wall west", (2.52, 4.4, 0.36), (6.64, 2.2, -4.42), dark_room)
    add_box("Alcove north wall east", (3.55, 4.4, 0.36), (10.025, 2.2, -4.42), dark_room)
    add_box("Alcove north slit lintel", (0.35, 1.9, 0.36), (8.075, 3.45, -4.42), dark_room)
    add_box("Alcove north slit sill", (0.35, 1.2, 0.36), (8.075, 0.6, -4.42), dark_room)
    add_box("Alcove divider baffle", (0.3, 3.2, 2.4), (8.1, 1.6, 1.85), plaster)
    add_box("Alcove corner crate", (1.1, 1.1, 1.1), (10.4, 0.55, -2.8), white_matte, 14.0)
    add_sphere("Alcove matte sphere", 0.55, (9.5, 0.55, 0.4), white_matte)
    add_box("Alcove emissive panel", (0.1, 1.7, 1.7), (11.38, 2.05, 0.0), emissive_panel)
    if args.lighting != "emissive-only":
        add_point_light("Alcove point light", (8.6, 2.45, -0.35), (1.0, 0.72, 0.38), 18.0, 0.14)
        bulb = add_sphere("Alcove point bulb", 0.14, (8.6, 2.45, -0.35), bulb_mat)
        bulb.visible_shadow = False

    # Zone D: Specular Ramp Wing
    add_box("Specular floor base", (6.6, 0.36, 9.2), (-8.5, -0.18, 0.0), dark_slate)
    add_box("Specular ceiling", (6.42, 0.36, 9.2), (-8.59, 4.58, 0.0), dark_room)
    add_box("Specular west wall", (0.36, 4.4, 8.48), (-11.62, 2.2, 0.0), dark_room)
    add_box("Specular north wall", (6.42, 4.4, 0.36), (-8.59, 2.2, -4.42), plaster)
    add_box("Specular south wall", (6.42, 4.4, 0.36), (-8.59, 2.2, 4.42), dark_room)
    add_box("Specular overhead ribbon", (4.4, 0.08, 0.18), (-8.5, 4.34, -0.8), spec_overhead)
    for i, r in enumerate((0.05, 0.25, 0.5, 0.75, 0.95)):
        x = -6.3 - i * 1.12
        lane_mat = make_pbr_material(f"Floor metallic r={r}", (0.58, 0.6, 0.64), r, 0.85)
        add_box(f"Roughness floor lane {i}", (1.06, 0.06, 7.6), (x, 0.03, 0.0), lane_mat)
        metal_mat = make_pbr_material(f"Metal sphere r={r}", (0.85, 0.82, 0.76), r, 1.0)
        diel_mat = make_pbr_material(f"Dielectric sphere r={r}", (0.7, 0.68, 0.65), r, 0.0)
        add_box(f"Metal plinth {i}", (0.76, 0.28, 0.76), (x, 0.2, -2.5), dark_slate)
        add_sphere(f"Metal sphere {i}", 0.38, (x, 0.72, -2.5), metal_mat)
        add_box(f"Dielectric plinth {i}", (0.76, 0.28, 0.76), (x, 0.2, -0.9), dark_slate)
        add_sphere(f"Dielectric sphere {i}", 0.38, (x, 0.72, -0.9), diel_mat)

    # Zone E: Courtyard, Pillars, Banners & Thin-Wall Room
    add_box("Courtyard ground", (13.22, 0.3, 7.21), (0, -0.15, -8.805), sandstone)
    add_box("Courtyard north bounce wall", (13.22, 6.2, 0.42), (0, 3.1, -12.2), sandstone)
    add_box("Courtyard west wall", (0.42, 6.2, 6.79), (-6.4, 3.1, -8.595), sandstone)
    add_box("Courtyard east wall", (0.42, 6.2, 6.79), (6.4, 3.1, -8.595), sandstone)

    for i, px in enumerate((-3.0, -1.5, 0.0, 1.5, 3.0)):
        add_box(f"Pillar plinth {i}", (0.68, 0.32, 0.68), (px, 0.16, -5.2), plaster)
        add_box(f"Pillar capital {i}", (0.72, 0.24, 0.72), (px, 3.88, -5.2), plaster)
        if i % 2 == 0:
            add_cylinder(f"Thin round pillar {i}", 0.18, 3.44, (px, 2.04, -5.2), sandstone)
        else:
            add_box(f"Square pillar {i}", (0.44, 3.44, 0.44), (px, 2.04, -5.2), plaster)

    add_banner("Double-sided blue banner", (1.05, 2.2, 1.0), (-2.25, 2.45, -5.2), banner_blue)
    add_banner("Double-sided crimson banner", (1.05, 2.2, 1.0), (2.25, 2.45, -5.2), banner_crimson)
    add_box("Disocclusion monolith", (1.05, 4.4, 1.05), (2.1, 2.2, -3.1), sandstone)

    tw_x, tw_z, wall_t = -3.2, -9.9, 0.22
    add_box("Thin-wall room roof", (3.0, wall_t, 3.0), (tw_x, 2.8 + wall_t * 0.5, tw_z), plaster)
    add_box("Thin-wall room north", (3.0, 2.8, wall_t), (tw_x, 1.4, tw_z - 1.5 + wall_t * 0.5), plaster)
    add_box("Thin-wall room west", (wall_t, 2.8, 2.56), (tw_x - 1.5 + wall_t * 0.5, 1.4, tw_z), plaster)
    add_box("Thin-wall room east", (wall_t, 2.8, 2.56), (tw_x + 1.5 - wall_t * 0.5, 1.4, tw_z), plaster)
    add_box("Thin-wall room south L", (0.9, 2.8, wall_t), (tw_x - 1.05, 1.4, tw_z + 1.5 - wall_t * 0.5), plaster)
    add_box("Thin-wall room south R", (0.9, 2.8, wall_t), (tw_x + 1.05, 1.4, tw_z + 1.5 - wall_t * 0.5), plaster)
    add_box("Thin-wall room lintel", (1.2, 0.7, wall_t), (tw_x, 2.45, tw_z + 1.5 - wall_t * 0.5), plaster)
    add_box("Thin-wall interior target", (0.9, 0.9, 0.9), (tw_x, 0.45, tw_z - 0.3), white_matte, 25.0)

    # Lighting matching gi-lab authored preset: constant 0.08 world + directional sun
    if args.lighting == "authored":
        w = args.world_radiance
        set_uniform_world(scene, (w, w, w))
        elev = math.radians(args.sun_elevation)
        azim = math.radians(args.sun_azimuth)
        sun_dir = (math.sin(azim) * math.cos(elev), math.sin(elev), math.cos(azim) * math.cos(elev))
        s = args.sun_intensity
        add_sun_light(sun_dir, (s * 2.2, s * 2.15, s * 2.05))
    else:
        set_uniform_world(scene, (0.0, 0.0, 0.0))

    pos, tgt = GI_LAB_VIEWS.get(args.view, GI_LAB_VIEWS["cornell"])
    setup_camera(scene, pos, tgt, fov_y_deg=48.0, near=0.05, far=160.0)


def build_white_furnace(scene, args):
    set_uniform_world(scene, (1.0, 1.0, 1.0))
    roughness_vals = [0.05, 0.25, 0.5, 0.75, 1.0]
    for row, metallic in enumerate((0.0, 1.0)):
        for col, r in enumerate(roughness_vals):
            x = (col - 2) * 1.45
            y = (0.5 - row) * 1.45
            mat = make_pbr_material(f"WF_m{int(metallic)}_r{r}", (1.0, 1.0, 1.0), r, metallic)
            add_sphere(f"WF_sphere_{row}_{col}", 0.5, (x, y, 0.0), mat)
    setup_camera(scene, (0.0, 0.0, 6.2), (0.0, 0.0, 0.0), fov_y_deg=35.0, near=0.1, far=50.0)


def build_gltf(scene, args):
    if not args.gltf or not os.path.isfile(args.gltf):
        raise FileNotFoundError(f"glTF file not found: {args.gltf}")
    bpy.ops.import_scene.gltf(filepath=args.gltf)
    for mat in bpy.data.materials:
        if mat.use_nodes and mat.node_tree:
            attach_contact_ao_aov(mat.node_tree, distance=args.contact_ao_distance)
    set_uniform_world(scene, (args.world_radiance, args.world_radiance, args.world_radiance))
    setup_camera(scene, (0.0, 2.0, 6.0), (0.0, 1.0, 0.0), fov_y_deg=48.0)


def apply_camera_override(scene, cam_json_path):
    with open(cam_json_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    pos = cfg.get("position")
    tgt = cfg.get("target")
    fov = float(cfg.get("fovDegrees", 48.0))
    near = float(cfg.get("near", 0.05))
    far = float(cfg.get("far", 160.0))
    if pos and tgt:
        setup_camera(scene, pos, tgt, fov_y_deg=fov, near=near, far=far)


def main():
    args = parse_args()
    os.makedirs(args.out, exist_ok=True)
    clear_scene()
    scene = bpy.context.scene
    device_used = configure_cycles(scene, args)

    if args.scene == "gi-lab":
        build_gi_lab(scene, args)
    elif args.scene == "white-furnace":
        build_white_furnace(scene, args)
    else:
        build_gltf(scene, args)

    if args.camera_json:
        apply_camera_override(scene, args.camera_json)

    # Render multi-layer 16f Linear EXR (Blender 5.0+ uses media_type='MULTI_LAYER_IMAGE' + file_format='OPEN_EXR')
    exr_path = os.path.join(args.out, "cycles_aov.exr")
    img_set = scene.render.image_settings
    if hasattr(img_set, "media_type"):
        img_set.media_type = "MULTI_LAYER_IMAGE"
    img_set.file_format = "OPEN_EXR_MULTILAYER"
    img_set.color_depth = "16"
    img_set.exr_codec = "ZIP"
    scene.render.filepath = exr_path

    # Also emit an AgX tonemapped preview PNG after render
    scene.view_settings.view_transform = "AgX" if "AgX" in [i.identifier for i in scene.view_settings.bl_rna.properties["view_transform"].enum_items] else "Filmic"
    scene.view_settings.exposure = 0.0

    print(f"[cycles] Rendering scene={args.scene} view={args.view} {args.width}x{args.height} @ {args.samples} spp on {device_used}...", flush=True)
    bpy.ops.render.render(write_still=True)

    # Save AgX tonemapped PNG preview from Render Result
    png_path = os.path.join(args.out, "cycles_preview.png")
    if hasattr(img_set, "media_type"):
        img_set.media_type = "IMAGE"
    img_set.file_format = "PNG"
    img_set.color_mode = "RGB"
    img_set.color_depth = "8"
    bpy.data.images["Render Result"].save_render(filepath=png_path, scene=scene)

    meta = {
        "blenderVersion": bpy.app.version_string,
        "device": device_used,
        "scene": args.scene,
        "view": args.view,
        "lighting": args.lighting,
        "width": args.width,
        "height": args.height,
        "samples": args.samples,
        "denoise": bool(args.denoise),
        "exrPath": exr_path,
        "previewPngPath": png_path,
        "passes": [
            "Combined",
            "DiffDir",
            "DiffInd",
            "DiffCol",
            "GlossDir",
            "GlossInd",
            "GlossCol",
            "AO",
            "ContactAO_1m2",
            "Normal",
            "Emit",
            "Depth",
        ],
        "contactAoDistanceMeters": float(args.contact_ao_distance),
        "sunElevationDeg": float(args.sun_elevation),
        "sunAzimuthDeg": float(args.sun_azimuth),
        "sunIntensity": float(args.sun_intensity),
        "worldRadiance": float(args.world_radiance),
    }
    meta_path = os.path.join(args.out, "cycles_meta.json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(f"[cycles] Done -> {exr_path}", flush=True)


if __name__ == "__main__":
    main()
