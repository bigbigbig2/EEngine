"""Compile an authored Blender World sky into disjoint angular radiance and a finite solar source.
The source World is evaluated by Blender itself, not a fitted Hillaire proxy.
Excludes geometry and authored compositing; no scene/material bake or GPU work."""
import bpy
import hashlib
import json
import math
import os
import sys
import tempfile
from pathlib import Path
from mathutils import Vector
import numpy as np

SOURCE_PARAMETERS = ("sky_type", "sun_disc", "sun_elevation", "sun_rotation",
                     "sun_size", "sun_intensity", "altitude", "air_density",
                     "dust_density", "aerosol_density", "ozone_density",
                     "ground_albedo", "turbidity", "sun_direction")

def authored_sky_product(scene, sky_node, strength, directory):
    """Only the original single World sky closure. Shared sky source is disc-free;
    direct projected irradiance uses an independent angular patch integration.
    Camera/background and lighting input identity are preserved in metadata."""
    directory = Path(directory).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    original = scene.world
    world = original.copy()
    sky = world.node_tree.nodes.get(sky_node.name)
    if sky is None or sky.bl_idname != "ShaderNodeTexSky":
        raise RuntimeError("Actual sky source not copied")
    source = {}
    for k in SOURCE_PARAMETERS:
        if not hasattr(sky_node, k):
            continue
        v = getattr(sky_node, k)
        if isinstance(v, (str, bool, float, int)):
            source[k] = v
        else:
            source[k] = [float(x) for x in v]
    enable_disk = bool(source.get("sun_disc", False)) and source.get("sky_type") in (
        "SINGLE_SCATTERING", "NISHITA", "MULTIPLE_SCATTERING")
    bake = bpy.data.scenes.new("__EEAuthoredWorld")
    bake.world = world
    bake.render.engine = "CYCLES"
    bake.cycles.device = "CPU"
    bake.cycles.samples = 4
    bake.cycles.use_denoising = False
    bake.cycles.use_adaptive_sampling = False
    bake.render.threads_mode = "FIXED"
    bake.render.threads = 4
    bake.render.use_compositing = False
    bake.render.film_transparent = False
    bake.render.resolution_percentage = 100
    bake.render.pixel_aspect_x = 1
    bake.render.pixel_aspect_y = 1
    bake.view_settings.view_transform = "Raw"
    camera_data = bpy.data.cameras.new("__EEAuthoredWorldCam")
    camera = bpy.data.objects.new("__EEAuthoredWorldCam", camera_data)
    bake.collection.objects.link(camera)
    bake.camera = camera
    def set_extent(w,h):
        bake.render.resolution_x = w
        bake.render.resolution_y = h
    def render_path(path):
        bake.render.filepath = str(path)
        bpy.ops.render.render(write_still=True, scene=bake.name)
    def read_patch(path, on, extent):
        sky.sun_disc = on
        set_extent(extent,extent)
        bake.render.image_settings.file_format = "OPEN_EXR"
        bake.render.image_settings.color_mode = "RGB"
        bake.render.image_settings.color_depth = "32"
        render_path(path)
        image = bpy.data.images.load(str(path),check_existing=False)
        data = np.empty(extent*extent*4, dtype=np.float32)
        image.pixels.foreach_get(data)
        bpy.data.images.remove(image)
        return data.reshape(extent,extent,4)[...,:3].copy()
    try:
        with tempfile.TemporaryDirectory(prefix="_sky_",dir=directory) as scratch:
            scratch = Path(scratch)
            camera_data.type = "PANO"
            camera_data.panorama_type = "EQUIRECTANGULAR"
            camera_data.latitude_min, camera_data.latitude_max = -math.pi*0.5, math.pi*0.5
            camera_data.longitude_min, camera_data.longitude_max = -math.pi, math.pi
            camera.rotation_euler = (math.pi*0.5, 0, -math.pi*0.5)
            if enable_disk:
                sky.sun_disc = False
            set_extent(1024,512)
            bake.render.image_settings.file_format = "HDR"
            residual = scratch/"residual.hdr"
            render_path(residual)
            digest = hashlib.sha256(residual.read_bytes()).hexdigest()
            name = "world-sky-"+digest+".hdr"
            target = directory/name
            if target.exists():
                if hashlib.sha256(target.read_bytes()).hexdigest()!=digest:
                    raise ValueError("Existing content-addressed sky differs")
            else:
                os.replace(residual,target)
            product = {"kind":"environment-map","file":name,"fileSha256":digest,"strength":1.0,
                       "authoredSky":{"parameters":source,"backgroundStrength":float(strength),
                           "protocol":"eengine-authored-world-sky-v1","residualExtent":[1024,512],
                           "samples":4,"colorSpace":"Linear Rec.709"}}
            if enable_disk:
                diameter = float(source["sun_size"])
                if not 0.0 < diameter < math.pi*0.2:
                    raise RuntimeError("Unsupported finite solar angular extent; cannot split without exact integral")
                elevation, rotation = float(source["sun_elevation"]),float(source["sun_rotation"])
                center = Vector((math.sin(rotation)*math.cos(elevation),
                                 math.cos(rotation)*math.cos(elevation),math.sin(elevation))).normalized()
                # Source angles were independently validated against actual panoramic
                # source maximum. Orthographic angular integration uses the exact
                # perspective pixel projected-solid-angle Jacobian.
                camera_data.type = "PERSP"
                camera_data.sensor_fit = "HORIZONTAL"
                fov = min(diameter*4.0,math.pi*0.75)
                camera_data.angle = fov
                camera.rotation_mode = "QUATERNION"
                camera.rotation_quaternion = center.to_track_quat("-Z","Y")
                n = 256
                full = read_patch(scratch/"on.exr",True,n)
                off = read_patch(scratch/"off.exr",False,n)
                delta = full-off
                if not np.all(np.isfinite(delta)) or float(delta.min()) < -0.1:
                    raise RuntimeError("Unqualified authored solar source difference")
                peak = np.maximum(delta,0).max((0,1)).astype(float)
                h = math.tan(fov*0.5)
                uv = (np.arange(n)+0.5)/n*(2*h)-h
                xx,yy = np.meshgrid(uv,uv)
                weights = (2*h/n)**2/(1+xx*xx+yy*yy)**2
                irr = (delta*weights[...,None]).sum((0,1))
                if not np.all(np.isfinite(irr)) or np.any(irr<0):
                    raise RuntimeError("Unqualified source disk irradiance")
                if max(irr)>0:
                    # All source scale is already included by the World closure.
                    # No second spectrum, exposure conversion or atmospheric attenuation.
                    product["solarDisc"] = {
                        "direction":[float(center.x),float(center.z),float(-center.y)],
                        "angularDiameter":diameter,"irradiance":[float(x) for x in irr],
                        "profile":"energy-equivalent-uniform-disc","sourcePeakRadiance":peak.tolist(),
                        "projectedIntegralExtent":[n,n],"projectedIntegralFov":fov}
            return product
    finally:
        bpy.data.scenes.remove(bake)
        bpy.data.objects.remove(camera,do_unlink=True)
        bpy.data.cameras.remove(camera_data,do_unlink=True)
        bpy.data.worlds.remove(world)

def supplement_existing(source_meta_path, out_meta_path):
    """World-only republish from actual source .blend, no GLB/material recook."""
    scene=bpy.context.scene
    world=scene.world
    nodes=world.node_tree.nodes
    output=next(n for n in nodes if n.bl_idname=="ShaderNodeOutputWorld" and n.is_active_output)
    if output.inputs["Volume"].is_linked or not output.inputs["Surface"].is_linked:
        raise RuntimeError("World does not have a single surface source")
    bg=output.inputs["Surface"].links[0].from_node
    if bg.bl_idname!="ShaderNodeBackground" or bg.inputs["Strength"].is_linked or not bg.inputs["Color"].is_linked:
        raise RuntimeError("World is not a simple authored sky closure")
    sky=bg.inputs["Color"].links[0].from_node
    if sky.bl_idname!="ShaderNodeTexSky":
        raise RuntimeError("World is not an authored sky texture")
    original=json.loads(Path(source_meta_path).read_text(encoding="utf-8"))
    new=dict(original)
    new["world"]=authored_sky_product(scene,sky,float(bg.inputs["Strength"].default_value),Path(out_meta_path).parent)
    Path(out_meta_path).write_text(json.dumps(new,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
    print("[authored-sky] "+json.dumps(new["world"]),flush=True)

if __name__ == "__main__":
    args=sys.argv[sys.argv.index("--")+1:]
    if len(args)!=2 or Path(args[0]).resolve()==Path(args[1]).resolve():
        raise RuntimeError("Usage: Blender -b source.blend --python authored-sky-product.py -- old-meta.json new-meta.json")
    supplement_existing(*args)
