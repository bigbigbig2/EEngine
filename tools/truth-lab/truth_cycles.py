"""
Truth-lab Cycles reference renderer (independent of EEngine runtime).

Builds a scene from a neutral JSON description in EEngine coordinates (right-handed, Y-up, meters)
and renders Cycles with per-pass AOVs to a multilayer EXR, plus a JSON receipt.

Usage:
  blender -b --factory-startup -P truth_cycles.py -- --scene scene.json --out outdir [--samples 1024]

Scene JSON schema (all optional except camera):
{
  "camera": {"position":[x,y,z], "target":[x,y,z], "fovDegrees": 45, "width": 640, "height": 360},
  "sky": {"radiance": [r,g,b]},                        # uniform constant world radiance W/(m^2 sr)
  "sun": {"irradiance": [r,g,b], "elevationDeg": 45, "azimuthDeg": 0, "angularDiameterDeg": 0.53},
  "points": [{"position":[...], "power_w": P, "color":[r,g,b], "radius": 0.0}],
  "objects": [
     {"type":"plane","center":[...],"size":[sx,sz],"normalAxis":"+y", "material":"m"},
     {"type":"box","center":[...],"size":[sx,sy,sz],"material":"m", "inward": false},
     {"type":"sphere","center":[...],"radius":r,"material":"m"}
  ],
  "materials": {"m": {"baseColor":[r,g,b], "roughness":1.0, "metallic":0.0,
                      "emission":[r,g,b], "transmission":0.0, "ior":1.5}}
}
"""
import argparse
import json
import math
import os
import sys

import bpy
from mathutils import Vector


def e2b(p):
    return Vector((float(p[0]), -float(p[2]), float(p[1])))


def args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--samples", type=int, default=1024)
    ap.add_argument("--bounces", type=int, default=12)
    ap.add_argument("--cpu", action="store_true")
    return ap.parse_args(argv)


def make_material(name, spec):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bc = spec.get("baseColor", [0.8, 0.8, 0.8])
    bsdf.inputs["Base Color"].default_value = (bc[0], bc[1], bc[2], 1.0)
    bsdf.inputs["Roughness"].default_value = float(spec.get("roughness", 1.0))
    bsdf.inputs["Metallic"].default_value = float(spec.get("metallic", 0.0))
    # Pure diffuse reference: kill the specular layer when requested so Cycles == Lambert.
    if spec.get("lambert", False):
        bsdf.inputs["Specular IOR Level"].default_value = 0.0
    em = spec.get("emission")
    if em is not None:
        bsdf.inputs["Emission Color"].default_value = (em[0], em[1], em[2], 1.0)
        bsdf.inputs["Emission Strength"].default_value = 1.0
    tr = float(spec.get("transmission", 0.0))
    if tr > 0.0:
        bsdf.inputs["Transmission Weight"].default_value = tr
        bsdf.inputs["IOR"].default_value = float(spec.get("ior", 1.5))
    cells = int(spec.get("alphaCheckerCells", 0))
    if cells > 0:
        # Match makeAlphaCheckerTexture: opaque when (floor(u * cells) + floor((1 - v) * cells)) % 2 == 0
        # (Canvas/image y=0 is top = v=1 in OpenGL/Blender UV, or v=0 in WebGPU UV; plane UV is [0..1]x[0..1])
        tc = nt.nodes.new("ShaderNodeTexCoord")
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(tc.outputs["UV"], sep.inputs["Vector"])
        mul_x = nt.nodes.new("ShaderNodeMath")
        mul_x.operation = "MULTIPLY"
        mul_x.inputs[1].default_value = float(cells)
        nt.links.new(sep.outputs["X"], mul_x.inputs[0])
        fl_x = nt.nodes.new("ShaderNodeMath")
        fl_x.operation = "FLOOR"
        nt.links.new(mul_x.outputs["Value"], fl_x.inputs[0])

        inv_y = nt.nodes.new("ShaderNodeMath")
        inv_y.operation = "SUBTRACT"
        inv_y.inputs[0].default_value = 1.0
        nt.links.new(sep.outputs["Y"], inv_y.inputs[1])
        mul_y = nt.nodes.new("ShaderNodeMath")
        mul_y.operation = "MULTIPLY"
        mul_y.inputs[1].default_value = float(cells)
        nt.links.new(inv_y.outputs["Value"], mul_y.inputs[0])
        fl_y = nt.nodes.new("ShaderNodeMath")
        fl_y.operation = "FLOOR"
        nt.links.new(mul_y.outputs["Value"], fl_y.inputs[0])

        add_xy = nt.nodes.new("ShaderNodeMath")
        add_xy.operation = "ADD"
        nt.links.new(fl_x.outputs["Value"], add_xy.inputs[0])
        nt.links.new(fl_y.outputs["Value"], add_xy.inputs[1])

        mod2 = nt.nodes.new("ShaderNodeMath")
        mod2.operation = "MODULO"
        mod2.inputs[1].default_value = 2.0
        nt.links.new(add_xy.outputs["Value"], mod2.inputs[0])

        lt = nt.nodes.new("ShaderNodeMath")
        lt.operation = "LESS_THAN"
        lt.inputs[1].default_value = 0.5
        nt.links.new(mod2.outputs["Value"], lt.inputs[0])
        nt.links.new(lt.outputs["Value"], bsdf.inputs["Alpha"])
    return mat


def add_plane(o, mats):
    sx, sz = o["size"]
    bpy.ops.mesh.primitive_plane_add(size=1.0)
    ob = bpy.context.active_object
    ob.scale = (sx, sz, 1.0)
    axis = o.get("normalAxis", "+y")
    # Blender plane normal is +Z (== engine +Y). Rotate for other axes.
    rot = {"+y": (0, 0, 0), "-y": (math.pi, 0, 0),
           "+z": (math.pi / 2, 0, 0), "-z": (-math.pi / 2, 0, 0),   # engine +z == blender -y
           "+x": (0, math.pi / 2, 0), "-x": (0, -math.pi / 2, 0)}[axis]
    ob.rotation_euler = rot
    ob.location = e2b(o["center"])
    ob.data.materials.append(mats[o["material"]])
    return ob


def add_box(o, mats):
    sx, sy, sz = o["size"]
    bpy.ops.mesh.primitive_cube_add(size=1.0)
    ob = bpy.context.active_object
    ob.scale = (sx, sz, sy)
    ob.location = e2b(o["center"])
    ob.data.materials.append(mats[o["material"]])
    if o.get("inward", False):
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.mesh.flip_normals()
        bpy.ops.object.mode_set(mode="OBJECT")
    return ob


def add_sphere(o, mats):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=float(o["radius"]), segments=96, ring_count=48)
    ob = bpy.context.active_object
    bpy.ops.object.shade_smooth()
    ob.location = e2b(o["center"])
    ob.data.materials.append(mats[o["material"]])
    return ob


def main():
    a = args()
    with open(a.scene, "r", encoding="utf-8") as f:
        sc = json.load(f)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    cy = scene.cycles
    cy.samples = a.samples
    cy.use_denoising = False
    cy.max_bounces = a.bounces
    cy.diffuse_bounces = a.bounces
    cy.glossy_bounces = a.bounces
    cy.transmission_bounces = a.bounces
    cy.transparent_max_bounces = a.bounces
    cy.sample_clamp_direct = 0.0
    cy.sample_clamp_indirect = 0.0
    cy.caustics_reflective = True
    cy.caustics_refractive = True
    cy.filter_width = 1.0
    if not a.cpu:
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            prefs.compute_device_type = "OPTIX"
            prefs.get_devices()
            for d in prefs.devices:
                d.use = True
            cy.device = "GPU"
        except Exception as e:  # noqa: BLE001
            print("GPU unavailable, CPU fallback:", e)
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0
    scene.view_settings.gamma = 1.0

    cam = sc["camera"]
    scene.render.resolution_x = int(cam.get("width", 640))
    scene.render.resolution_y = int(cam.get("height", 360))
    scene.render.resolution_percentage = 100
    cdata = bpy.data.cameras.new("cam")
    cdata.sensor_fit = "VERTICAL"
    cdata.angle_y = math.radians(float(cam.get("fovDegrees", 45.0)))
    cdata.clip_start = 0.01
    cdata.clip_end = 1000.0
    cob = bpy.data.objects.new("cam", cdata)
    scene.collection.objects.link(cob)
    cob.location = e2b(cam["position"])
    direction = e2b(cam["target"]) - cob.location
    cob.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    scene.camera = cob

    world = bpy.data.worlds.new("world")
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    sky = sc.get("sky", {}).get("radiance", [0.0, 0.0, 0.0])
    bg.inputs["Color"].default_value = (sky[0], sky[1], sky[2], 1.0)
    bg.inputs["Strength"].default_value = 1.0
    scene.world = world

    sun = sc.get("sun")
    if sun:
        ld = bpy.data.lights.new("sun", type="SUN")
        irr = sun["irradiance"]
        m = max(irr)
        ld.energy = float(m)
        ld.color = (irr[0] / m, irr[1] / m, irr[2] / m) if m > 0 else (1, 1, 1)
        ld.angle = math.radians(float(sun.get("angularDiameterDeg", 0.53)))
        lo = bpy.data.objects.new("sun", ld)
        scene.collection.objects.link(lo)
        el = math.radians(float(sun.get("elevationDeg", 45.0)))
        az = math.radians(float(sun.get("azimuthDeg", 0.0)))
        # Direction TO the sun in engine coords: azimuth measured from +z toward +x.
        to_sun_e = (math.cos(el) * math.sin(az), math.sin(el), math.cos(el) * math.cos(az))
        to_sun_b = e2b(to_sun_e)
        lo.rotation_euler = (-to_sun_b).to_track_quat("-Z", "Y").to_euler()

    for i, p in enumerate(sc.get("points", [])):
        ld = bpy.data.lights.new(f"pt{i}", type="POINT")
        ld.energy = float(p["power_w"])
        c = p.get("color", [1, 1, 1])
        ld.color = tuple(c)
        ld.shadow_soft_size = float(p.get("radius", 0.0))
        lo = bpy.data.objects.new(f"pt{i}", ld)
        scene.collection.objects.link(lo)
        lo.location = e2b(p["position"])

    for i, r in enumerate(sc.get("rects", [])):
        ld = bpy.data.lights.new(f"rect{i}", type="AREA")
        ld.shape = "RECTANGLE"
        ld.size = float(r["width"])
        ld.size_y = float(r["height"])
        ld.energy = float(r["power_w"])
        c = r.get("color", [1, 1, 1])
        ld.color = tuple(c)
        lo = bpy.data.objects.new(f"rect{i}", ld)
        scene.collection.objects.link(lo)
        lo.location = e2b(r["position"])
        fwd_b = e2b(r["direction"]).normalized()
        # Area light emits along local -Z in Blender; align -Z to fwd_b and +X to right_b if given.
        if r.get("right"):
            right_b = e2b(r["right"]).normalized()
            z_axis = -fwd_b
            x_axis = (right_b - z_axis * right_b.dot(z_axis)).normalized()
            y_axis = z_axis.cross(x_axis).normalized()
            from mathutils import Matrix
            m = Matrix((
                (x_axis.x, y_axis.x, z_axis.x),
                (x_axis.y, y_axis.y, z_axis.y),
                (x_axis.z, y_axis.z, z_axis.z),
            ))
            lo.rotation_euler = m.to_euler()
        else:
            lo.rotation_euler = fwd_b.to_track_quat("-Z", "Y").to_euler()

    mats = {k: make_material(k, v) for k, v in sc.get("materials", {}).items()}
    for o in sc.get("objects", []):
        {"plane": add_plane, "box": add_box, "sphere": add_sphere}[o["type"]](o, mats)

    vl = scene.view_layers[0]
    vl.use_pass_combined = True
    vl.use_pass_diffuse_direct = True
    vl.use_pass_diffuse_indirect = True
    vl.use_pass_diffuse_color = True
    vl.use_pass_glossy_direct = True
    vl.use_pass_glossy_indirect = True
    vl.use_pass_glossy_color = True
    vl.use_pass_transmission_direct = True
    vl.use_pass_transmission_indirect = True
    vl.use_pass_transmission_color = True
    vl.use_pass_emit = True
    vl.use_pass_environment = True
    vl.use_pass_normal = True
    vl.use_pass_z = True

    os.makedirs(a.out, exist_ok=True)
    imf = scene.render.image_settings
    if hasattr(imf, "media_type"):
        imf.media_type = "MULTI_LAYER_IMAGE"
    imf.file_format = "OPEN_EXR_MULTILAYER"
    imf.color_depth = "32"
    imf.exr_codec = "ZIP"
    # Blender's image writer can fail silently on non-ASCII paths; render to an ASCII temp path then move.
    import shutil
    import tempfile
    tmp_dir = tempfile.mkdtemp(prefix="truthlab_")
    tmp_exr = os.path.join(tmp_dir, "cycles.exr")
    scene.render.filepath = tmp_exr
    scene.render.use_file_extension = False
    bpy.ops.render.render(write_still=True)
    if not os.path.exists(tmp_exr):
        raise RuntimeError("Cycles EXR not written: " + tmp_exr)
    shutil.move(tmp_exr, os.path.join(a.out, "cycles.exr"))
    with open(os.path.join(a.out, "cycles_receipt.json"), "w", encoding="utf-8") as f:
        json.dump({"scene": sc, "samples": a.samples, "bounces": a.bounces,
                   "blender": bpy.app.version_string, "device": cy.device}, f, indent=2)
    print("TRUTH_CYCLES_DONE", a.out)


main()
