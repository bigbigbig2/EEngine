#!/usr/bin/env python3
"""
T1 physical truth generator (render diagnostics v3, D4 merged card part A).

Builds the Cycles scene from the SAME scene description the engine rendered (exported from the live page by
tools/diagnostics/oracles/t1-cycles/index.mjs): world-space triangles with per-vertex normals, material
factors, sun, constant authored environment, point lights and the exact camera view/projection matrices.
Nothing about the scene is re-authored here, so engine and truth cannot drift apart.

Two renders:
  main  : all lights, full bounces  -> Combined (denoised), DiffDir/DiffInd/DiffCol, GlossDir/GlossInd/GlossCol,
                                       Emit, Normal, Position, ContactAO (shader AOV)
  sun   : sun only, world black, emission off, 0 bounces -> Combined, DiffDir/DiffCol, GlossDir/GlossCol
Outputs raw little-endian float32 planes <pass>.f32 (row 0 = top) plus meta.json in --out.

Coordinates: EEngine right-handed Y-up (x, y, z) -> Blender right-handed Z-up (x, -z, y).
Usage: blender -b --factory-startup --python render.py -- --desc scene.json --geom scene.bin --out DIR
"""
import argparse
import json
import math
import os
import struct
import sys
import time

import bpy
import numpy as np
from mathutils import Matrix, Vector

E2B = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))


def e2b(p):
    return (float(p[0]), -float(p[2]), float(p[1]))


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--desc", required=True)
    p.add_argument("--geom", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--samples", type=int, default=128)
    p.add_argument("--sun-samples", type=int, default=32)
    p.add_argument("--max-bounces", type=int, default=8)
    p.add_argument("--contact-ao-distance", type=float, default=1.0)
    p.add_argument("--cpu", action="store_true")
    return p.parse_args(argv)


def setup_device(scene, cpu):
    if cpu:
        scene.cycles.device = "CPU"
        return "CPU"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for backend in ("OPTIX", "CUDA"):
        try:
            prefs.compute_device_type = backend
            prefs.get_devices()
            gpus = [d for d in prefs.devices if d.type == backend]
            if gpus:
                for d in prefs.devices:
                    d.use = d.type == backend
                scene.cycles.device = "GPU"
                return f"{backend}:{gpus[0].name}"
        except Exception:
            continue
    scene.cycles.device = "CPU"
    return "CPU"


def make_material(m, contact_ao_distance):
    mat = bpy.data.materials.new(name=m["name"] or "mat")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    c = m["baseColor"]
    bsdf.inputs["Base Color"].default_value = (c[0], c[1], c[2], 1.0)
    bsdf.inputs["Roughness"].default_value = float(m["roughness"])
    bsdf.inputs["Metallic"].default_value = float(m["metallic"])
    bsdf.inputs["IOR"].default_value = 1.5  # F0 0.04, glTF / StandardMaterial
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.5
    e = m.get("emissive", [0, 0, 0])
    if max(e) > 0:
        bsdf.inputs["Emission Color"].default_value = (e[0], e[1], e[2], 1.0)
        bsdf.inputs["Emission Strength"].default_value = 1.0
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    ao = nt.nodes.new("ShaderNodeAmbientOcclusion")
    ao.samples = 16
    ao.inputs["Distance"].default_value = float(contact_ao_distance)
    aov = nt.nodes.new("ShaderNodeOutputAOV")
    aov.aov_name = "ContactAO"
    nt.links.new(ao.outputs["AO"], aov.inputs["Value"])
    mat["eengine_emission"] = max(e) > 0
    return mat, bsdf


def build_meshes(desc, geom, contact_ao_distance):
    bsdfs = []
    for m in desc["meshes"]:
        tri = m["triangles"]
        pos = np.frombuffer(geom, dtype="<f4", count=tri * 9, offset=m["positionOffset"]).reshape(-1, 3)
        nrm = np.frombuffer(geom, dtype="<f4", count=tri * 9, offset=m["normalOffset"]).reshape(-1, 3)
        verts = np.stack([pos[:, 0], -pos[:, 2], pos[:, 1]], axis=1)
        norms = np.stack([nrm[:, 0], -nrm[:, 2], nrm[:, 1]], axis=1)
        me = bpy.data.meshes.new(m["name"] or "mesh")
        me.vertices.add(len(verts))
        me.vertices.foreach_set("co", verts.astype(np.float32).ravel())
        me.loops.add(len(verts))
        me.loops.foreach_set("vertex_index", np.arange(len(verts), dtype=np.int32))
        me.polygons.add(tri)
        me.polygons.foreach_set("loop_start", np.arange(0, len(verts), 3, dtype=np.int32))
        me.polygons.foreach_set("loop_total", np.full(tri, 3, dtype=np.int32))
        me.update(calc_edges=True)
        me.polygons.foreach_set("use_smooth", np.ones(tri, dtype=bool))
        me.normals_split_custom_set([tuple(v) for v in norms])
        mat, bsdf = make_material(m["material"], contact_ao_distance)
        me.materials.append(mat)
        bsdfs.append((bsdf, m["material"].get("emissive", [0, 0, 0])))
        ob = bpy.data.objects.new(m["name"] or "mesh", me)
        ob.visible_shadow = bool(m.get("castShadow", True))
        bpy.context.collection.objects.link(ob)
    return bsdfs


def set_world(scene, rgb):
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
    return bg


def add_sun(sun):
    d = Vector(e2b(sun["direction"])).normalized()  # surface -> sun; Blender sun emits along local -Z
    data = bpy.data.lights.new("EEngineSun", "SUN")
    irr = sun["irradiance"]
    mx = max(max(irr), 1e-6)
    data.color = (irr[0] / mx, irr[1] / mx, irr[2] / mx)
    data.energy = mx  # W/m^2 = perpendicular irradiance, same convention as the engine's authored sun
    data.angle = math.radians(sun.get("angularDiameterDeg", 0.53))
    ob = bpy.data.objects.new("EEngineSun", data)
    ob.rotation_mode = "QUATERNION"
    ob.rotation_quaternion = d.to_track_quat("Z", "Y")
    bpy.context.collection.objects.link(ob)
    return ob


def add_point(pl):
    data = bpy.data.lights.new(pl["name"] or "point", "POINT")
    data.color = tuple(pl["color"][:3])
    data.energy = float(pl["intensity"]) * 4.0 * math.pi  # candela -> W (isotropic)
    data.shadow_soft_size = float(pl.get("radius", 0.05))
    ob = bpy.data.objects.new(pl["name"] or "point", data)
    ob.location = e2b(pl["position"])
    bpy.context.collection.objects.link(ob)
    return ob


def setup_camera(scene, cam, width, height):
    """Exact camera from the engine's column-major view/projection (incl. sub-pixel jitter as lens shift)."""
    v = cam["viewMatrix"]
    view = Matrix([[v[0], v[4], v[8], v[12]], [v[1], v[5], v[9], v[13]], [v[2], v[6], v[10], v[14]], [v[3], v[7], v[11], v[15]]])
    world = E2B @ view.inverted()
    p = cam["projectionMatrix"]
    fov_y = 2.0 * math.atan(1.0 / p[5])
    data = bpy.data.cameras.new("EEngineCamera")
    data.sensor_fit = "VERTICAL"
    data.sensor_height = 24.0
    data.lens = 24.0 / (2.0 * math.tan(fov_y * 0.5))
    data.clip_start = cam.get("near", 0.05)
    data.clip_end = cam.get("far", 500.0)
    big = max(width, height)
    # NDC offset of the projection's z column (-p8, -p9) shifts content; Blender shift is in units of the
    # larger render dimension and moves the camera (content moves the opposite way).
    data.shift_x = (-p[8] * 0.5) * (width / big) * -1.0
    data.shift_y = (-p[9] * 0.5) * (height / big) * -1.0
    ob = bpy.data.objects.new("EEngineCamera", data)
    ob.matrix_world = world
    bpy.context.collection.objects.link(ob)
    scene.camera = ob
    return {"fovYDeg": math.degrees(fov_y), "shift": [data.shift_x, data.shift_y]}


def configure(scene, width, height, samples, bounces, denoise):
    scene.render.engine = "CYCLES"
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.01
    scene.cycles.use_denoising = denoise
    if denoise:
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
        scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        scene.cycles.denoising_prefilter = "ACCURATE"
    scene.cycles.max_bounces = bounces
    scene.cycles.diffuse_bounces = min(bounces, 6)
    scene.cycles.glossy_bounces = min(bounces, 6)
    scene.cycles.transmission_bounces = min(bounces, 4)
    scene.cycles.transparent_max_bounces = 4
    scene.cycles.sample_clamp_direct = 0.0
    scene.cycles.sample_clamp_indirect = 0.0  # no clamp: clamping loses energy and would bias dark-hole checks
    scene.cycles.pixel_filter_type = "GAUSSIAN"
    scene.cycles.filter_width = 1.0
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.exposure = 0.0
    vl = scene.view_layers[0]
    for name in ("combined", "diffuse_direct", "diffuse_indirect", "diffuse_color", "glossy_direct", "glossy_indirect", "glossy_color", "emit", "normal", "position", "z"):
        setattr(vl, f"use_pass_{name}", True)
    if not any(a.name == "ContactAO" for a in vl.aovs):
        a = vl.aovs.add()
        a.name = "ContactAO"
        a.type = "VALUE"


def render_passes(scene, out_dir, prefix, wanted):
    """
    Blender 5.3 headless writes only Combined into a multilayer EXR (write_still and a multilayer File Output
    node alike), so every pass goes through its own single-layer 32-bit EXR File Output node, then is dumped
    as raw float32 (<prefix><key>.f32, rows top-to-bottom).
    """
    import glob
    import OpenImageIO as oiio
    ng = bpy.data.node_groups.new(f"t1-{prefix}", "CompositorNodeTree")
    scene.compositing_node_group = ng
    rl = ng.nodes.new("CompositorNodeRLayers")
    tmp = os.path.join(out_dir, f"_{prefix.strip('.')}")
    os.makedirs(tmp, exist_ok=True)
    outputs = {o.name: o for o in rl.outputs if o.enabled}
    plan = {}
    for key, (socket, comps) in wanted.items():
        o = outputs.get(socket)
        if o is None:
            continue
        fo = ng.nodes.new("CompositorNodeOutputFile")
        fo.format.media_type = "IMAGE"
        fo.format.file_format = "OPEN_EXR"
        fo.format.color_depth = "32"
        fo.format.color_mode = "BW" if comps == 1 else "RGB"
        fo.directory = tmp
        fo.file_name = key
        fo.file_output_items.new("FLOAT" if comps == 1 else ("VECTOR" if o.type == "VECTOR" else "RGBA"), "_")
        ng.links.new(o, fo.inputs[0])
        plan[key] = comps
    scene.render.filepath = os.path.join(tmp, "unused")
    t0 = time.time()
    bpy.ops.render.render(write_still=False)
    seconds = time.time() - t0
    written = {}
    for key, comps in plan.items():
        files = glob.glob(os.path.join(tmp, f"{key}*.exr"))
        if not files:
            continue
        inp = oiio.ImageInput.open(files[0])
        spec = inp.spec()
        pix = np.asarray(inp.read_image(0, 0, 0, spec.nchannels, oiio.FLOAT), dtype=np.float32).reshape(spec.height, spec.width, spec.nchannels)
        inp.close()
        plane = np.ascontiguousarray(pix[:, :, :comps])
        fn = f"{prefix}{key}.f32"
        plane.astype("<f4").tofile(os.path.join(out_dir, fn))
        written[key] = {"file": fn, "components": comps}
        os.remove(files[0])
    try:
        os.rmdir(tmp)
    except OSError:
        pass
    return seconds, written


MAIN_PASSES = {
    "combined": ("Image", 3),
    "diffDir": ("Diffuse Direct", 3), "diffInd": ("Diffuse Indirect", 3), "diffCol": ("Diffuse Color", 3),
    "glossDir": ("Glossy Direct", 3), "glossInd": ("Glossy Indirect", 3), "glossCol": ("Glossy Color", 3),
    "emit": ("Emission", 3), "normal": ("Normal", 3), "position": ("Position", 3), "contactAo": ("ContactAO", 1),
}
SUN_PASSES = {
    "combined": ("Image", 3), "diffDir": ("Diffuse Direct", 3), "diffCol": ("Diffuse Color", 3),
    "glossDir": ("Glossy Direct", 3), "glossCol": ("Glossy Color", 3),
}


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
    device = setup_device(scene, args.cpu)
    width, height = desc["camera"]["width"], desc["camera"]["height"]
    configure(scene, width, height, args.samples, args.max_bounces, True)
    bsdfs = build_meshes(desc, geom, args.contact_ao_distance)
    env = desc["environment"]
    bg = set_world(scene, env["constantRadiance"])
    sun_ob = add_sun(desc["sun"]) if desc["sun"]["enabled"] else None
    points = [add_point(pl) for pl in desc.get("pointLights", [])]
    cam_info = setup_camera(scene, desc["camera"], width, height)

    t_main, main_planes = render_passes(scene, out, "main.", MAIN_PASSES)

    # Sun-only direct render: world black, local lights and emission off, no bounces.
    bg.inputs["Strength"].default_value = 0.0
    for ob in points:
        ob.hide_render = True
    for bsdf, e in bsdfs:
        if max(e) > 0:
            bsdf.inputs["Emission Strength"].default_value = 0.0
    configure(scene, width, height, args.sun_samples, 0, False)
    t_sun = 0.0
    sun_planes = {}
    if sun_ob is not None:
        t_sun, sun_planes = render_passes(scene, out, "sun.", SUN_PASSES)
    missing = [k for k in MAIN_PASSES if k not in main_planes]
    if missing:
        raise RuntimeError(f"T1 main render is missing passes {missing}")

    meta = {
        "protocol": "eengine-t1-cycles-v1",
        "blenderVersion": bpy.app.version_string,
        "device": device,
        "width": width, "height": height,
        "samples": args.samples, "sunSamples": args.sun_samples, "maxBounces": args.max_bounces,
        "contactAoDistance": args.contact_ao_distance,
        "renderSeconds": {"main": round(t_main, 2), "sun": round(t_sun, 2)},
        "camera": cam_info,
        "planes": {"main": main_planes, "sun": sun_planes},
        "coordinates": "planes in Blender world space (x, y, z) = engine (x, -z, y); convert on load",
    }
    with open(os.path.join(out, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(f"[t1] done device={device} main={t_main:.1f}s sun={t_sun:.1f}s -> {out}", flush=True)


if __name__ == "__main__":
    main()
