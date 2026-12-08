"""
Blender 5.2 Headless AAA Scene Assembler for Procedural Frontier (Scheme A + B Hybrid).

Invoked by `examples/integrated/procedural-frontier/prepare.mjs`:
  D:\blender\blender.exe --background --python assemble-frontier.py -- <config.json>

Builds:
  1. 16-chunk (4x4 x 65x65) 220m x 220m alpine valley terrain + 3 tiny detail-carrier triangles
     for EEngine Native AppearanceGraph 4K SVT + 3x1K BC7/BC5 height-blended splat.
  2. AAA Pacific Northwest Industrial Research Outpost on the graded PAD_Y=3.0m terrace:
     - Beveled weathered asphalt apron (2K `asphalt_02`) + concrete retaining walls (`concrete_panels`)
       + raised concrete station plinth + flush `water_manhole_cover` + subtle weathered bay markings.
     - Building 1: Two-story brick Field Operations & Generator Station assembled with 0.0mm precision
       from Poly Haven `modular_factory_facade` 3m bays (weathered brick, stone plinth, concrete cornice,
       brick pilasters, parapet crown, 6m steel overhead garage bay, recessed entry door, grimy steel
       multi-pane factory windows) + furnished warm-lit interior behind reflective glass (`steel_frame_shelves_01`,
       crates, `mounted_fluorescent_lights`) + `modular_fire_escape` exterior staircase + corrugated roof +
       `exterior_aircon_unit`, `modular_airduct_rectangular_01`, `modular_industrial_pipes_01`, rooftop sensor mast,
       `industrial_wall_lamp`s, `security_light`, `security_camera_01`, `power_box_01`, `utility_box_01`.
     - Building 2: Elevated Steel-Truss Observation & Comms Relay Tower on concrete foundation piers +
       beveled bolted steel H-beam legs & X-bracing (`blue_metal_plate`, `rusty_metal_04`) + `metal_grate_rusty`
       cantilevered deck + `modular_fire_escape` steel stairs + corrugated & glazed Observation Cab (using real
       factory multi-pane windows over warm-lit interior — zero solid glowing boxes!) + precision parabolic
       comms dish, lattice antenna mast, aviation beacon, and `flood_lights`.
     - Industrial Yard & Perimeter: `overhead_crane` gantry bridge straddling the generator/cargo bay,
       `covered_car` parked on the wet apron, `portable_generator`, `old_military_compressor`, `propane_tank`s,
       `Barrel_01/02`, `metal_jerrycan_green`, `old_military_crate`s, `industrial_storage_cart`,
       `portable_welding_cart`, tripod `flood_lights`, `portable_searchlight`, `street_lamp_01`,
       `modular_chainlink_fence` perimeter with open vehicle gate flanked by `concrete_road_barrier`s,
       and 5 `modular_electricity_poles` (`preset_03` transformer + `preset_02` line poles) with sagged
       catenary power cables running out along the gravel road into the misty valley.
  3. Instanced Photogrammetry Alpine Forest, Cliffs, Mossy Boulders & Deadwood:
     - 6 island-optimized alpine fir species (`fir_tall_a/b/c`, `fir_mid_a/b/c`) cleanly split into
       `_trunk` and `_canopy` meshes for lockstep 8x8 Octahedral Impostors + wind sway!
     - 4 real 3D woodland shrubs (`shrub_02_a/b/c/d`), 11 mossy boulders (`rock_moss_set_01/02`, `boulder_01`),
       3 deadwood types (`dead_tree_trunk`, `tree_stump_01`, `root_cluster_01`), and dramatic cliff formations
       (`coastal_cliff_02`, `rock_face_01`).
  4. Exports:
     - `frontier-scene.glb` (instanced glTF 2.0, Y-Up, tangents enabled)
     - `impostor-sources.bin` + `impostor-sources.json` (6 tree prototypes for Stage C WebGPU Impostor baker)
     - `gc-meshes.bin` + `gc-meshes.json` (8 real scanned 3D PBR understory meshes for Stage D Channel B)
     - `frontier-assembly-meta.json` (exact world light fixture anchors, prototype indices, build stats)
"""

import json
import math
import os
import struct
import sys
import time
import bmesh
import bpy
import numpy as np
from mathutils import Euler, Matrix, Vector

argv = sys.argv
config_path = argv[argv.index("--") + 1]
with open(config_path, "r", encoding="utf-8") as f:
    CFG = json.load(f)

t_start = time.time()
PAD_Y = float(CFG["padY"])
WORLD_SIZE = float(CFG["worldSize"])
WORLD_ORIGIN = float(CFG["worldOrigin"])
GRID_RES = int(CFG["gridRes"])
MANIFEST = CFG["manifest"]
TEX_OVERRIDES = CFG["preparedTextures"]

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
root_col = scene.collection

# ---------------------------------------------------------------------------
# Coordinate helpers: EEngine/glTF Y-Up <-> Blender Z-Up
# Blender glTF export_yup=True maps: (bx, by, bz) -> (bx, bz, -by)
# Inverse (world Y-Up -> Blender Z-Up): (wx, wy, wz) -> (wx, -wz, wy)
# ---------------------------------------------------------------------------
def w2b(wx, wy, wz):
    return Vector((float(wx), -float(wz), float(wy)))


def b2w(v):
    return (float(v[0]), float(v[2]), -float(v[1]))


# Load exact heightfield from prepare.mjs so every structure/pole/tree sits at 0.00m exact ground height
with open(CFG["heightsBinPath"], "rb") as f:
    HEIGHTS = np.frombuffer(f.read(), dtype=np.float32).reshape((GRID_RES, GRID_RES))


def sample_terrain_y(wx, wz):
    fx = max(0.0, min(GRID_RES - 1.0001, ((wx - WORLD_ORIGIN) / WORLD_SIZE) * (GRID_RES - 1)))
    fz = max(0.0, min(GRID_RES - 1.0001, ((wz - WORLD_ORIGIN) / WORLD_SIZE) * (GRID_RES - 1)))
    ix = int(fx)
    iz = int(fz)
    tx = fx - ix
    tz = fz - iz
    h00 = float(HEIGHTS[iz, ix])
    h10 = float(HEIGHTS[iz, ix + 1])
    h01 = float(HEIGHTS[iz + 1, ix])
    h11 = float(HEIGHTS[iz + 1, ix + 1])
    return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz


# ---------------------------------------------------------------------------
# Image & PBR Material Cache
# ---------------------------------------------------------------------------
IMAGE_CACHE = {}
MAT_CACHE = {}


def load_image(path, is_srgb=True):
    norm = os.path.abspath(path)
    key = (norm, is_srgb)
    if key in IMAGE_CACHE:
        return IMAGE_CACHE[key]
    img = bpy.data.images.load(norm, check_existing=False)
    try:
        img.colorspace_settings.name = "sRGB" if is_srgb else "Non-Color"
    except Exception:
        pass
    IMAGE_CACHE[key] = img
    return img


def make_pbr_material(
    name,
    diffuse_path=None,
    normal_path=None,
    arm_path=None,
    base_color=(1.0, 1.0, 1.0, 1.0),
    roughness=0.75,
    metallic=0.0,
    emissive=(0.0, 0.0, 0.0),
    emissive_strength=0.0,
    use_alpha=False,
    alpha_val=1.0,
    normal_strength=1.0,
    double_sided=False,
):
    if name in MAT_CACHE:
        return MAT_CACHE[name]
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.use_backface_culling = not double_sided
    nt = mat.node_tree
    nt.nodes.clear()

    out_node = nt.nodes.new("ShaderNodeOutputMaterial")
    out_node.location = (400, 0)
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (100, 0)
    nt.links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])

    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Alpha" in bsdf.inputs:
        bsdf.inputs["Alpha"].default_value = alpha_val
    if emissive_strength > 0.0 and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = (emissive[0], emissive[1], emissive[2], 1.0)
        bsdf.inputs["Emission Strength"].default_value = emissive_strength

    if diffuse_path and os.path.exists(diffuse_path):
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = load_image(diffuse_path, is_srgb=True)
        tex.location = (-350, 220)
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        if use_alpha and "Alpha" in bsdf.inputs:
            nt.links.new(tex.outputs["Alpha"], bsdf.inputs["Alpha"])

    if arm_path and os.path.exists(arm_path):
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = load_image(arm_path, is_srgb=False)
        tex.location = (-450, -40)
        sep = nt.nodes.new("ShaderNodeSeparateColor")
        sep.location = (-200, -40)
        nt.links.new(tex.outputs["Color"], sep.inputs["Color"])
        nt.links.new(sep.outputs["Green"], bsdf.inputs["Roughness"])
        nt.links.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])

    if normal_path and os.path.exists(normal_path):
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = load_image(normal_path, is_srgb=False)
        tex.location = (-450, -320)
        nrm = nt.nodes.new("ShaderNodeNormalMap")
        nrm.inputs["Strength"].default_value = normal_strength
        nrm.location = (-180, -320)
        nt.links.new(tex.outputs["Color"], nrm.inputs["Color"])
        nt.links.new(nrm.outputs["Normal"], bsdf.inputs["Normal"])

    MAT_CACHE[name] = mat
    return mat


def make_polyhaven_surface_mat(tex_id, mat_name=None, roughness_bias=0.0, metallic_override=None):
    info = MANIFEST["textures"][tex_id]["maps"]
    m = make_pbr_material(
        mat_name or f"ph_{tex_id}",
        diffuse_path=info.get("diffuse"),
        normal_path=info.get("normal"),
        arm_path=info.get("arm"),
        roughness=max(0.08, min(0.98, 0.72 + roughness_bias)),
        metallic=0.0 if metallic_override is None else metallic_override,
    )
    return m


# ---------------------------------------------------------------------------
# glTF Import & Prototype Extraction Helpers
# ---------------------------------------------------------------------------
def import_gltf_objects(model_id):
    gltf_path = MANIFEST["models"][model_id]["gltfPath"]
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=gltf_path)
    new_objs = [o for o in bpy.data.objects if o not in before]
    # Apply parent world transforms to every mesh object and clear parents cleanly
    meshes = []
    for o in new_objs:
        if o.type == "MESH":
            mw = o.matrix_world.copy()
            o.parent = None
            o.matrix_world = mw
            meshes.append(o)
    # Remove empty parent shells
    for o in new_objs:
        if o.type != "MESH":
            bpy.data.objects.remove(o, do_unlink=True)
    return meshes


def unlink_objects(objs):
    for o in objs:
        for col in list(o.users_collection):
            col.objects.unlink(o)


def remove_objects(objs):
    for o in objs:
        try:
            if o.name in bpy.data.objects:
                bpy.data.objects.remove(o, do_unlink=True)
        except ReferenceError:
            pass


def bake_world_transform_into_mesh(obj, recenter_xy=True, ground_z=True, extra_offset=None):
    """Bakes obj.matrix_world into mesh data, optionally centering XY and grounding minZ=0."""
    me = obj.data.copy()
    obj.data = me
    mw = obj.matrix_world.copy()
    me.transform(mw)
    obj.matrix_world = Matrix.Identity(4)

    n = len(me.vertices)
    if n == 0:
        return me, (0, 0, 0), (0, 0, 0)
    co = np.empty(n * 3, dtype=np.float32)
    me.vertices.foreach_get("co", co)
    pts = co.reshape((n, 3))
    mn = pts.min(axis=0)
    mx = pts.max(axis=0)
    shift = np.array([0.0, 0.0, 0.0], dtype=np.float32)
    if recenter_xy:
        shift[0] = -0.5 * (mn[0] + mx[0])
        shift[1] = -0.5 * (mn[1] + mx[1])
    if ground_z:
        shift[2] = -mn[2]
    if extra_offset is not None:
        shift += np.array(extra_offset, dtype=np.float32)
    if np.any(shift != 0.0):
        pts += shift
        me.vertices.foreach_set("co", pts.ravel())
        me.update()
        mn = pts.min(axis=0)
        mx = pts.max(axis=0)
    return me, tuple(mn.tolist()), tuple(mx.tolist())


def join_objects_to_single_mesh(objs, name, recenter_xy=True, ground_z=True, scale_factor=1.0):
    """Joins multiple Blender mesh objects (baking their world transforms) into one clean mesh prototype."""
    assert len(objs) > 0, f"No objects to join for {name}"
    bm = bmesh.new()
    mat_list = []
    mat_map = {}

    for o in objs:
        mw = o.matrix_world.copy()
        if scale_factor != 1.0:
            mw = Matrix.Scale(scale_factor, 4) @ mw
        me_tmp = o.data.copy()
        me_tmp.transform(mw)

        # Remap material indices
        local_to_global = []
        for m in me_tmp.materials:
            if m is None:
                local_to_global.append(0)
                continue
            if m.name not in mat_map:
                mat_map[m.name] = len(mat_list)
                mat_list.append(m)
            local_to_global.append(mat_map[m.name])

        start_faces = len(bm.faces)
        bm.from_mesh(me_tmp)
        bm.faces.ensure_lookup_table()
        if local_to_global:
            for f in bm.faces[start_faces:]:
                mi = f.material_index
                f.material_index = local_to_global[mi] if mi < len(local_to_global) else 0
        bpy.data.meshes.remove(me_tmp)

    out_me = bpy.data.meshes.new(name)
    bm.to_mesh(out_me)
    bm.free()
    for m in mat_list:
        out_me.materials.append(m)

    n = len(out_me.vertices)
    if n > 0:
        co = np.empty(n * 3, dtype=np.float32)
        out_me.vertices.foreach_get("co", co)
        pts = co.reshape((n, 3))
        mn = pts.min(axis=0)
        mx = pts.max(axis=0)
        shift = np.array([0.0, 0.0, 0.0], dtype=np.float32)
        if recenter_xy:
            shift[0] = -0.5 * (mn[0] + mx[0])
            shift[1] = -0.5 * (mn[1] + mx[1])
        if ground_z:
            shift[2] = -mn[2]
        if np.any(shift != 0.0):
            pts += shift
            out_me.vertices.foreach_set("co", pts.ravel())
        out_me.update()
    return out_me


def decimate_mesh_data(me, ratio, name_tag="dec", use_weld=False):
    if ratio >= 0.99 or len(me.polygons) < 400:
        return me
    tmp = bpy.data.objects.new(f"_tmp_{name_tag}", me)
    root_col.objects.link(tmp)
    # Only weld closed manifold photogrammetry scans (e.g. boulders/cliffs); never weld branching trees/trusses!
    if use_weld:
        weld = tmp.modifiers.new("Weld", "WELD")
        weld.merge_threshold = 1e-4
    mod = tmp.modifiers.new("Dec", "DECIMATE")
    mod.decimate_type = "COLLAPSE"
    mod.ratio = float(ratio)
    mod.use_collapse_triangulate = True
    deps = bpy.context.evaluated_depsgraph_get()
    eval_obj = tmp.evaluated_get(deps)
    new_me = bpy.data.meshes.new_from_object(eval_obj)
    new_me.name = me.name
    root_col.objects.unlink(tmp)
    bpy.data.objects.remove(tmp)
    return new_me


def decimate_to_target(me, max_tris, name_tag="dec", use_weld=False):
    """Silhouette-preserving collapse decimation when polygon count exceeds `max_tris`."""
    cur = len(me.polygons)
    if max_tris is None or max_tris <= 0 or cur <= max_tris or cur < 400:
        return me
    ratio = max(0.02, min(0.98, float(max_tris) / float(cur)))
    return decimate_mesh_data(me, ratio, name_tag, use_weld=use_weld)


def merge_world_objects_in_place(objs, merged_name, col):
    """Merges a group of static world-placed Blender objects into one shared-origin mesh to reduce model count."""
    valid = [o for o in objs if o is not None and o.type == "MESH"]
    if not valid:
        return None
    # Flush newly assigned location/rotation_euler/scale into matrix_world before baking!
    bpy.context.view_layer.update()
    bm = bmesh.new()
    mat_list = []
    mat_map = {}
    for o in valid:
        me_tmp = o.data.copy()
        me_tmp.transform(o.matrix_world)
        local_to_global = []
        for m in me_tmp.materials:
            if m is None:
                local_to_global.append(0)
                continue
            if m.name not in mat_map:
                mat_map[m.name] = len(mat_list)
                mat_list.append(m)
            local_to_global.append(mat_map[m.name])
        start_faces = len(bm.faces)
        bm.from_mesh(me_tmp)
        bm.faces.ensure_lookup_table()
        if local_to_global:
            for f in bm.faces[start_faces:]:
                mi = f.material_index
                f.material_index = local_to_global[mi] if mi < len(local_to_global) else 0
        bpy.data.meshes.remove(me_tmp)
    out_me = bpy.data.meshes.new(merged_name)
    bm.to_mesh(out_me)
    bm.free()
    for m in mat_list:
        out_me.materials.append(m)
    out_me.update()
    remove_objects(valid)
    out_obj = bpy.data.objects.new(merged_name, out_me)
    col.objects.link(out_obj)
    return out_obj


def replace_material_diffuse_with_rgba(mat, rgba_path, double_sided=True):
    """Wires a pre-composited edge-bled RGBA PNG into Base Color + Alpha of an imported Poly Haven material."""
    if mat is None:
        return
    mat.use_nodes = True
    mat.use_backface_culling = not double_sided
    nt = mat.node_tree
    bsdf = None
    for n in nt.nodes:
        if n.type == "BSDF_PRINCIPLED":
            bsdf = n
            break
    if bsdf is None:
        return
    img = load_image(rgba_path, is_srgb=True)
    # Find existing Base Color image texture node or create one
    bc_inp = bsdf.inputs["Base Color"]
    tex_node = None
    if bc_inp.is_linked:
        src_node = bc_inp.links[0].from_node
        if src_node.type == "TEX_IMAGE":
            tex_node = src_node
    if tex_node is None:
        tex_node = nt.nodes.new("ShaderNodeTexImage")
        tex_node.location = (-350, 220)
        nt.links.new(tex_node.outputs["Color"], bc_inp)
    tex_node.image = img
    if "Alpha" in bsdf.inputs:
        for lnk in list(bsdf.inputs["Alpha"].links):
            nt.links.remove(lnk)
        nt.links.new(tex_node.outputs["Alpha"], bsdf.inputs["Alpha"])


def tune_glass_material(mat, tint=(0.05, 0.08, 0.11, 1.0), alpha=0.32, roughness=0.06, metallic=0.06):
    if mat is None:
        return
    mat.use_nodes = True
    mat.use_backface_culling = alpha >= 0.99
    nt = mat.node_tree
    bsdf = None
    for n in nt.nodes:
        if n.type == "BSDF_PRINCIPLED":
            bsdf = n
            break
    if bsdf is None:
        return
    for inp_name in ("Base Color", "Roughness", "Metallic", "Alpha", "Transmission Weight", "Normal"):
        if inp_name in bsdf.inputs:
            for lnk in list(bsdf.inputs[inp_name].links):
                nt.links.remove(lnk)
    bsdf.inputs["Base Color"].default_value = tint
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Alpha" in bsdf.inputs:
        bsdf.inputs["Alpha"].default_value = alpha


def tune_emissive_lamp_material(mat, color=(1.0, 0.84, 0.56), strength=5.0):
    if mat is None:
        return
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = None
    for n in nt.nodes:
        if n.type == "BSDF_PRINCIPLED":
            bsdf = n
            break
    if bsdf is None:
        return
    for inp_name in ("Alpha", "Emission Color", "Emission Strength"):
        if inp_name in bsdf.inputs:
            for lnk in list(bsdf.inputs[inp_name].links):
                nt.links.remove(lnk)
    bsdf.inputs["Base Color"].default_value = (color[0], color[1], color[2], 1.0)
    bsdf.inputs["Roughness"].default_value = 0.2
    if "Alpha" in bsdf.inputs:
        bsdf.inputs["Alpha"].default_value = 1.0
    if "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = (color[0], color[1], color[2], 1.0)
        bsdf.inputs["Emission Strength"].default_value = strength


def place_instance(name, mesh_data, wx, wy, wz, yaw=0.0, pitch=0.0, roll=0.0, scale=1.0, col=None):
    obj = bpy.data.objects.new(name, mesh_data)
    obj.location = w2b(wx, wy, wz)
    # World Y-Up Euler (pitch X, yaw Y, roll Z) -> Blender Z-Up Euler (pitch X, -roll Y, yaw Z)
    obj.rotation_euler = Euler((pitch, -roll, yaw), "XYZ")
    if isinstance(scale, (tuple, list)):
        obj.scale = (float(scale[0]), float(scale[2]), float(scale[1]))
    else:
        s = float(scale)
        obj.scale = (s, s, s)
    (col or root_col).objects.link(obj)
    return obj


# ---------------------------------------------------------------------------
# Fast Island-Preserving Photogrammetry Conifer Optimizer (Split Trunk + Canopy)
# ---------------------------------------------------------------------------
def split_and_optimize_conifer(obj, proto_name, target_canopy_tris, sprig_scale, trunk_decimate_ratio, twig_rgba_path):
    """
    Splits an imported Poly Haven conifer mesh into two clean meshes sharing origin (0,0,0):
      - `<proto_name>_trunk`: decimated woody bark/trunk/dead-branches (opaque)
      - `<proto_name>_canopy`: island-thinned intact 3D curved fir sprigs scaled around their
        own centroids by `sprig_scale` so crown density & silhouette stay 100% lush at 10-35x fewer tris!
    """
    t0 = time.time()
    me = obj.data.copy()
    me.transform(obj.matrix_world)

    # Center XY on trunk/tree centroid and ground minZ = 0
    n_verts = len(me.vertices)
    co = np.empty(n_verts * 3, dtype=np.float32)
    me.vertices.foreach_get("co", co)
    pts = co.reshape((n_verts, 3))

    # Identify twig material index
    twig_mat_indices = {i for i, m in enumerate(me.materials) if m and "twig" in m.name.lower()}
    assert len(twig_mat_indices) > 0, f"No twig material found in {proto_name}"

    # Center XY based on trunk vertices so tree stem sits cleanly at (0, 0)
    n_polys = len(me.polygons)
    poly_mats = np.empty(n_polys, dtype=np.int32)
    me.polygons.foreach_get("material_index", poly_mats)
    is_twig_poly = np.isin(poly_mats, list(twig_mat_indices))

    # Ground entire tree so lowest vertex is z = 0; center XY on bounding box center
    mn = pts.min(axis=0)
    mx = pts.max(axis=0)
    shift = np.array([-0.5 * (mn[0] + mx[0]), -0.5 * (mn[1] + mx[1]), -mn[2]], dtype=np.float32)
    pts += shift
    me.vertices.foreach_set("co", pts.ravel())
    me.update()

    # Wire pre-composited RGBA PNG onto twig material(s)
    for ti in twig_mat_indices:
        replace_material_diffuse_with_rgba(me.materials[ti], twig_rgba_path, double_sided=True)

    # --- Extract Trunk mesh ---
    bm_trunk = bmesh.new()
    bm_trunk.from_mesh(me)
    del_faces = [f for f in bm_trunk.faces if f.material_index in twig_mat_indices]
    if del_faces:
        bmesh.ops.delete(bm_trunk, geom=del_faces, context="FACES")
    trunk_me = bpy.data.meshes.new(f"{proto_name}_trunk")
    bm_trunk.to_mesh(trunk_me)
    bm_trunk.free()
    for m in me.materials:
        trunk_me.materials.append(m)
    if trunk_decimate_ratio < 0.99 and len(trunk_me.polygons) > 6000:
        trunk_me = decimate_mesh_data(trunk_me, trunk_decimate_ratio, f"{proto_name}_trk")

    # --- Extract & Island-Thin Canopy mesh (numpy vectorized union-find over vertex-connected faces!) ---
    twig_poly_ids = np.nonzero(is_twig_poly)[0]
    n_twig_polys = len(twig_poly_ids)

    # Read loop vertices for all polygons
    loop_starts = np.empty(n_polys, dtype=np.int32)
    loop_totals = np.empty(n_polys, dtype=np.int32)
    me.polygons.foreach_get("loop_start", loop_starts)
    me.polygons.foreach_get("loop_total", loop_totals)
    n_loops = len(me.loops)
    loop_verts = np.empty(n_loops, dtype=np.int32)
    me.loops.foreach_get("vertex_index", loop_verts)

    # Fast vertex-based Union-Find on twig faces to find exact 8-tri sprig islands in ~0.3s!
    # Map each vertex used in twig polys to parent = self
    tw_starts = loop_starts[twig_poly_ids]
    tw_totals = loop_totals[twig_poly_ids]
    # Fast path when all polygons are triangles (glTF meshes are always triangles!)
    if np.all(tw_totals == 3):
        v0 = loop_verts[tw_starts]
        v1 = loop_verts[tw_starts + 1]
        v2 = loop_verts[tw_starts + 2]
        # Iterative label propagation over triangles (converges in ~8 iterations for 8-tri islands!)
        v_label = np.arange(n_verts, dtype=np.int32)
        for _ in range(10):
            mn_l = np.minimum(np.minimum(v_label[v0], v_label[v1]), v_label[v2])
            changed = False
            for vi in (v0, v1, v2):
                mask = mn_l < v_label[vi]
                if np.any(mask):
                    np.minimum.at(v_label, vi, mn_l)
                    changed = True
            if not changed:
                break
        face_island = np.minimum(np.minimum(v_label[v0], v_label[v1]), v_label[v2])
    else:
        # Generic fallback via bmesh
        face_island = np.arange(n_twig_polys, dtype=np.int32)

    uniq_islands, inv_island, island_counts = np.unique(face_island, return_inverse=True, return_counts=True)
    n_islands = len(uniq_islands)
    keep_ratio = min(1.0, float(target_canopy_tris) / max(1.0, float(n_twig_polys)))

    # Deterministic spatial hash thinning so kept sprigs are evenly distributed all over the crown!
    # Compute island centroids (mean of v0 of faces in island)
    if keep_ratio < 0.995:
        rng = np.random.default_rng(abs(hash(proto_name)) & 0xFFFFFFFF)
        keep_island = rng.random(n_islands) < keep_ratio
        # Ensure at least 1 island kept
        if not np.any(keep_island):
            keep_island[0] = True
        keep_twig_mask = keep_island[inv_island]
    else:
        keep_twig_mask = np.ones(n_twig_polys, dtype=bool)

    kept_poly_ids = twig_poly_ids[keep_twig_mask]
    kept_starts = loop_starts[kept_poly_ids]
    k_v0 = loop_verts[kept_starts]
    k_v1 = loop_verts[kept_starts + 1]
    k_v2 = loop_verts[kept_starts + 2]

    # Collect UVs & normals from original mesh loops
    uv_layer = me.uv_layers.active
    all_uvs = np.empty(n_loops * 2, dtype=np.float32)
    uv_layer.data.foreach_get("uv", all_uvs)
    all_uvs = all_uvs.reshape((n_loops, 2))

    # Build compact vertex array for kept canopy triangles
    used_verts, remap = np.unique(np.concatenate([k_v0, k_v1, k_v2]), return_inverse=True)
    n_k = len(kept_poly_ids)
    new_v0 = remap[:n_k]
    new_v1 = remap[n_k : 2 * n_k]
    new_v2 = remap[2 * n_k :]
    new_pts = pts[used_verts].copy()

    # Scale each surviving sprig island cleanly around its own centroid by `sprig_scale`!
    if sprig_scale > 1.001:
        kept_islands = face_island[keep_twig_mask]
        u_isl, inv_k = np.unique(kept_islands, return_inverse=True)
        # Assign each used vertex its island index
        vert_isl = np.zeros(len(used_verts), dtype=np.int32)
        vert_isl[new_v0] = inv_k
        vert_isl[new_v1] = inv_k
        vert_isl[new_v2] = inv_k
        # Compute centroid per island
        isl_sum = np.zeros((len(u_isl), 3), dtype=np.float64)
        isl_cnt = np.zeros(len(u_isl), dtype=np.float64)
        np.add.at(isl_sum, vert_isl, new_pts)
        np.add.at(isl_cnt, vert_isl, 1.0)
        isl_cen = (isl_sum / np.maximum(1.0, isl_cnt[:, None])).astype(np.float32)
        new_pts = isl_cen[vert_isl] + (new_pts - isl_cen[vert_isl]) * float(sprig_scale)

    # Assemble clean Blender mesh for canopy
    canopy_me = bpy.data.meshes.new(f"{proto_name}_canopy")
    canopy_me.vertices.add(len(new_pts))
    canopy_me.vertices.foreach_set("co", new_pts.ravel())
    canopy_me.loops.add(n_k * 3)
    tri_idx = np.empty(n_k * 3, dtype=np.int32)
    tri_idx[0::3] = new_v0
    tri_idx[1::3] = new_v1
    tri_idx[2::3] = new_v2
    canopy_me.loops.foreach_set("vertex_index", tri_idx)
    canopy_me.polygons.add(n_k)
    canopy_me.polygons.foreach_set("loop_start", np.arange(0, n_k * 3, 3, dtype=np.int32))
    canopy_me.polygons.foreach_set("loop_total", np.full(n_k, 3, dtype=np.int32))
    canopy_me.polygons.foreach_set("use_smooth", np.ones(n_k, dtype=bool))

    new_uv_layer = canopy_me.uv_layers.new(name="UVMap")
    tri_uvs = np.empty((n_k * 3, 2), dtype=np.float32)
    tri_uvs[0::3] = all_uvs[kept_starts]
    tri_uvs[1::3] = all_uvs[kept_starts + 1]
    tri_uvs[2::3] = all_uvs[kept_starts + 2]
    new_uv_layer.data.foreach_set("uv", tri_uvs.ravel())

    first_twig_mat = me.materials[min(twig_mat_indices)]
    canopy_me.materials.append(first_twig_mat)
    canopy_me.update()

    bpy.data.meshes.remove(me)
    print(
        f"  [conifer] {proto_name}: trunk={len(trunk_me.polygons)} tris, "
        f"canopy={len(canopy_me.polygons)} tris (from {n_twig_polys}, {n_islands} sprigs, scale={sprig_scale:.2f}x) "
        f"in {time.time() - t0:.2f}s"
    )
    return trunk_me, canopy_me


# ---------------------------------------------------------------------------
# Binary Mesh Extraction Helper (for Stage C Impostor Baker & Stage D GroundCover)
# ---------------------------------------------------------------------------
class BinaryPacker:
    def __init__(self):
        self.chunks = []
        self.offset = 0

    def append(self, arr_bytes, align=4):
        pad = (align - (self.offset % align)) % align
        if pad:
            self.chunks.append(b"\x00" * pad)
            self.offset += pad
        start = self.offset
        self.chunks.append(arr_bytes)
        self.offset += len(arr_bytes)
        return start, len(arr_bytes)

    def write(self, path):
        with open(path, "wb") as f:
            for c in self.chunks:
                f.write(c)


def extract_mesh_yup_arrays(me, flip_uv_v=True):
    """Extracts triangulated Y-Up (glTF coordinates) pos/norm/uv/idx Float32/Uint32 arrays from a Blender mesh."""
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    tmp_me = bpy.data.meshes.new("_tmp_extract")
    bm.to_mesh(tmp_me)
    bm.free()
    tmp_me.calc_loop_triangles()

    n_tris = len(tmp_me.loop_triangles)
    uv_layer = tmp_me.uv_layers.active
    pos = np.empty((n_tris * 3, 3), dtype=np.float32)
    nrm = np.empty((n_tris * 3, 3), dtype=np.float32)
    uv = np.empty((n_tris * 3, 2), dtype=np.float32)

    verts = tmp_me.vertices
    loops = tmp_me.loops
    uv_data = uv_layer.data if uv_layer else None

    # Fast vectorized extraction
    tri_loops = np.empty(n_tris * 3, dtype=np.int32)
    tmp_me.loop_triangles.foreach_get("loops", tri_loops)
    all_l_verts = np.empty(len(loops), dtype=np.int32)
    loops.foreach_get("vertex_index", all_l_verts)
    tri_v_idx = all_l_verts[tri_loops]

    all_v_co = np.empty(len(verts) * 3, dtype=np.float32)
    verts.foreach_get("co", all_v_co)
    all_v_co = all_v_co.reshape((-1, 3))
    b_pos = all_v_co[tri_v_idx]
    # Blender Z-Up (x, y, z) -> glTF Y-Up (x, z, -y)
    pos[:, 0] = b_pos[:, 0]
    pos[:, 1] = b_pos[:, 2]
    pos[:, 2] = -b_pos[:, 1]

    all_l_nrm = np.empty(len(loops) * 3, dtype=np.float32)
    loops.foreach_get("normal", all_l_nrm)
    all_l_nrm = all_l_nrm.reshape((-1, 3))
    b_nrm = all_l_nrm[tri_loops]
    nrm[:, 0] = b_nrm[:, 0]
    nrm[:, 1] = b_nrm[:, 2]
    nrm[:, 2] = -b_nrm[:, 1]

    if uv_data is not None:
        all_uv = np.empty(len(loops) * 2, dtype=np.float32)
        uv_data.foreach_get("uv", all_uv)
        all_uv = all_uv.reshape((-1, 2))
        uv[:] = all_uv[tri_loops]
        if flip_uv_v:
            uv[:, 1] = 1.0 - uv[:, 1]
    else:
        uv.fill(0.0)

    idx = np.arange(n_tris * 3, dtype=np.uint32)
    bpy.data.meshes.remove(tmp_me)
    return pos, nrm, uv, idx


# ===========================================================================
# 1. BUILD 16-CHUNK HIGH-RES TERRAIN + 3 DETAIL CARRIER TRIANGLES
# ===========================================================================
print("[assemble-frontier] 1/5 Building 16-chunk 220m x 220m alpine valley terrain...")
terrain_col = bpy.data.collections.new("Terrain")
root_col.children.link(terrain_col)

mat_main_terrain = make_pbr_material(
    "main_terrain",
    diffuse_path=TEX_OVERRIDES["terrainMacroAlbedo"],
    arm_path=TEX_OVERRIDES["terrainSplatMap"],
    roughness=0.90,
    metallic=0.0,
)
mat_det_meadow = make_polyhaven_surface_mat("aerial_grass_rock", "terrain_detail_meadow")
mat_det_forest = make_polyhaven_surface_mat("forest_ground_04", "terrain_detail_forest")
mat_det_trail = make_polyhaven_surface_mat("bicolour_gravel", "terrain_detail_trail")

CHUNKS = 4
TERRAIN_STEP = 2  # 129x129 rendered mesh (32,768 tris = 1.72m spacing); preserves full 257x257 HEIGHTS for GroundCover!
CHUNK_STEPS = (GRID_RES - 1) // (CHUNKS * TERRAIN_STEP)  # 32
for cz in range(CHUNKS):
    for cx in range(CHUNKS):
        gz0 = cz * CHUNK_STEPS * TERRAIN_STEP
        gx0 = cx * CHUNK_STEPS * TERRAIN_STEP
        cw = CHUNK_STEPS + 1
        verts_co = np.empty((cw * cw, 3), dtype=np.float32)
        uvs = np.empty((cw * cw, 2), dtype=np.float32)
        for lz in range(cw):
            gz = gz0 + lz * TERRAIN_STEP
            vz = gz / (GRID_RES - 1)
            wz = WORLD_ORIGIN + vz * WORLD_SIZE
            for lx in range(cw):
                gx = gx0 + lx * TERRAIN_STEP
                vx = gx / (GRID_RES - 1)
                wx = WORLD_ORIGIN + vx * WORLD_SIZE
                wy = float(HEIGHTS[gz, gx])
                i = lz * cw + lx
                verts_co[i] = (wx, -wz, wy)  # Blender Z-Up
                # Blender UV origin is bottom-left; glTF export flips V -> (u, 1-v).
                # Store (vx, 1 - vz) so glTF UV is (vx, vz) matching top-down image rows!
                uvs[i] = (vx, 1.0 - vz)

        tris = []
        for lz in range(CHUNK_STEPS):
            for lx in range(CHUNK_STEPS):
                i00 = lz * cw + lx
                i10 = i00 + 1
                i01 = i00 + cw
                i11 = i01 + 1
                # Counter-clockwise viewed from +Z (Blender Up): (0,0)-(1,0)-(1,1) since +lz goes toward -Y
                tris.append((i00, i01, i10))
                tris.append((i10, i01, i11))

        t_me = bpy.data.meshes.new(f"terrain_chunk_{cx}_{cz}")
        t_me.vertices.add(len(verts_co))
        t_me.vertices.foreach_set("co", verts_co.ravel())
        t_me.loops.add(len(tris) * 3)
        flat_idx = np.array(tris, dtype=np.int32).ravel()
        t_me.loops.foreach_set("vertex_index", flat_idx)
        t_me.polygons.add(len(tris))
        t_me.polygons.foreach_set("loop_start", np.arange(0, len(tris) * 3, 3, dtype=np.int32))
        t_me.polygons.foreach_set("loop_total", np.full(len(tris), 3, dtype=np.int32))
        t_me.polygons.foreach_set("use_smooth", np.ones(len(tris), dtype=bool))
        uv_l = t_me.uv_layers.new(name="UVMap")
        uv_l.data.foreach_set("uv", uvs[flat_idx].ravel())
        t_me.materials.append(mat_main_terrain)
        t_me.update()

        t_obj = bpy.data.objects.new(f"terrain_chunk_{cx}_{cz}", t_me)
        terrain_col.objects.link(t_obj)

# 3 tiny underground 2cm carrier triangles under the apron center so EEngine cooks & streams all 3 1K Detail PBR layers
for d_name, d_mat in [
    ("terrain_detail_meadow", mat_det_meadow),
    ("terrain_detail_forest", mat_det_forest),
    ("terrain_detail_trail", mat_det_trail),
]:
    c_me = bpy.data.meshes.new(f"{d_name}_carrier")
    c_me.from_pydata(
        [(0.0, 0.0, PAD_Y - 1.5), (0.04, 0.0, PAD_Y - 1.5), (0.02, 0.04, PAD_Y - 1.5)],
        [],
        [(0, 1, 2)],
    )
    uv_l = c_me.uv_layers.new(name="UVMap")
    uv_l.data.foreach_set("uv", [0.0, 0.0, 1.0, 0.0, 0.5, 1.0])
    c_me.materials.append(d_mat)
    c_me.update()
    c_obj = bpy.data.objects.new(f"{d_name}_carrier", c_me)
    terrain_col.objects.link(c_obj)


# ===========================================================================
# 2. BUILD AAA OUTPOST COMPOUND (MODULAR FACTORY + STEEL WATCHTOWER + YARD)
# ===========================================================================
print("[assemble-frontier] 2/5 Assembling AAA Outpost Compound (Station, Watchtower, Gantry, Yard, Fence, Power Grid)...")
outpost_col = bpy.data.collections.new("Outpost")
root_col.children.link(outpost_col)

# 2K Scanned Poly Haven Architectural Materials
mat_asphalt = make_polyhaven_surface_mat("asphalt_02", "outpost_asphalt_02")
mat_concrete = make_polyhaven_surface_mat("concrete_panels", "outpost_concrete_panels")
mat_corrugated = make_polyhaven_surface_mat("corrugated_iron_02", "outpost_corrugated_iron")
mat_steel_dark = make_polyhaven_surface_mat("blue_metal_plate", "outpost_steel_dark")
mat_steel_rusty = make_polyhaven_surface_mat("rusty_metal_04", "outpost_steel_rusty")
mat_grate = make_polyhaven_surface_mat("metal_grate_rusty", "outpost_metal_grate")
mat_interior_wall = make_pbr_material(
    "outpost_interior_plaster",
    base_color=(0.042, 0.045, 0.050, 1.0),
    roughness=0.90,
    metallic=0.0,
)
mat_radar_enamel = make_pbr_material(
    "outpost_radar_enamel",
    base_color=(0.70, 0.72, 0.74, 1.0),
    roughness=0.44,
    metallic=0.08,
)
mat_paint_marking = make_pbr_material(
    "outpost_paint_marking",
    base_color=(0.52, 0.44, 0.18, 1.0),
    roughness=0.82,
    metallic=0.0,
)
mat_cable_black = make_pbr_material(
    "outpost_power_cable",
    base_color=(0.04, 0.04, 0.045, 1.0),
    roughness=0.58,
    metallic=0.15,
)
mat_beacon_red = make_pbr_material(
    "outpost_beacon_red",
    base_color=(0.95, 0.08, 0.04, 1.0),
    roughness=0.2,
    emissive=(1.0, 0.08, 0.04),
    emissive_strength=14.0,
)
mat_fluor_warm = make_pbr_material(
    "outpost_interior_fluorescent",
    base_color=(1.0, 0.88, 0.68, 1.0),
    roughness=0.25,
    emissive=(1.0, 0.78, 0.48),
    emissive_strength=8.5,
)


def make_box_uv_mesh(name, sx, sy, sz, mat, uv_tile=2.0, bevel_w=0.0):
    """Creates a clean beveled Blender box centered at X=0, Y=0, bottom at Z=0 with metric box-projected UVs."""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=(sx, sy, sz), verts=bm.verts)
    bmesh.ops.translate(bm, vec=(0.0, 0.0, sz * 0.5), verts=bm.verts)
    if bevel_w > 0.0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel_w, segments=2, affect="EDGES", clamp_overlap=True)
    uv_layer = bm.loops.layers.uv.new("UVMap")
    for f in bm.faces:
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for lp in f.loops:
            v = lp.vert.co
            if az >= ax and az >= ay:
                lp[uv_layer].uv = (v.x / uv_tile, v.y / uv_tile)
            elif ax >= ay:
                lp[uv_layer].uv = (v.y / uv_tile, v.z / uv_tile)
            else:
                lp[uv_layer].uv = (v.x / uv_tile, v.z / uv_tile)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    me.materials.append(mat)
    me.update()
    return me


def make_cylinder_uv_mesh(name, r1, r2, height, segs, mat, uv_tile=1.5):
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segs,
        radius1=r1,
        radius2=r2,
        depth=height,
    )
    bmesh.ops.translate(bm, vec=(0.0, 0.0, height * 0.5), verts=bm.verts)
    uv_layer = bm.loops.layers.uv.new("UVMap")
    for f in bm.faces:
        for lp in f.loops:
            v = lp.vert.co
            ang = math.atan2(v.y, v.x) / (2 * math.pi)
            lp[uv_layer].uv = (ang * (2 * math.pi * max(r1, r2)) / uv_tile, v.z / uv_tile)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    me.materials.append(mat)
    me.update()
    return me


def make_beam_between(name, p0_w, p1_w, thickness, mat):
    """Builds a beveled structural steel beam connecting two world Y-Up points."""
    a = w2b(*p0_w)
    b = w2b(*p1_w)
    vec = b - a
    length = vec.length
    if length < 1e-4:
        return None
    me = make_box_uv_mesh(name, thickness, thickness, length, mat, uv_tile=1.5, bevel_w=thickness * 0.08)
    obj = bpy.data.objects.new(name, me)
    obj.location = a
    quat = Vector((0, 0, 1)).rotation_difference(vec.normalized())
    obj.rotation_mode = "QUATERNION"
    obj.rotation_quaternion = quat
    outpost_col.objects.link(obj)
    return obj


def make_catenary_cable(name, p0_w, p1_w, sag, radius, mat, segs=18):
    """Builds a smooth circular-section drooping power cable between two world Y-Up points."""
    a = w2b(*p0_w)
    b = w2b(*p1_w)
    pts = []
    for i in range(segs + 1):
        t = i / segs
        p = a.lerp(b, t)
        p.z -= 4.0 * sag * t * (1.0 - t)
        pts.append(p)
    bm = bmesh.new()
    rings = []
    sides = 6
    for i, p in enumerate(pts):
        tang = (pts[min(segs, i + 1)] - pts[max(0, i - 1)]).normalized()
        up = Vector((0, 0, 1))
        if abs(tang.dot(up)) > 0.95:
            up = Vector((1, 0, 0))
        side = tang.cross(up).normalized()
        norm = side.cross(tang).normalized()
        ring = []
        for s in range(sides):
            ang = (s / sides) * 2.0 * math.pi
            v = bm.verts.new(p + (side * math.cos(ang) + norm * math.sin(ang)) * radius)
            ring.append(v)
        rings.append(ring)
    for i in range(segs):
        r0 = rings[i]
        r1 = rings[i + 1]
        for s in range(sides):
            ns = (s + 1) % sides
            bm.faces.new((r0[s], r0[ns], r1[ns], r1[s]))
    uv_l = bm.loops.layers.uv.new("UVMap")
    for f in bm.faces:
        for lp in f.loops:
            lp[uv_l].uv = (lp.vert.co.x, lp.vert.co.z)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    me.materials.append(mat)
    me.update()
    obj = bpy.data.objects.new(name, me)
    outpost_col.objects.link(obj)
    return obj


# --- 2A. Asphalt Compound Apron, Retaining Foundation & Concrete Sidewalk ---
# Apron: x in [-15.2, 14.8] (width 30.0), z in [-13.2, 10.2] (depth 23.4), top at PAD_Y + 0.04
apron_cx = -0.2
apron_cz = -1.5
apron_me = make_box_uv_mesh("outpost_asphalt_apron", 30.0, 23.4, 0.24, mat_asphalt, uv_tile=4.5, bevel_w=0.04)
place_instance("outpost_asphalt_apron", apron_me, apron_cx, PAD_Y - 0.20, apron_cz, col=outpost_col)

# Concrete retaining curb skirt extending 1.6m below apron so edges never float on terrain transition
skirt_me = make_box_uv_mesh("outpost_retaining_skirt", 30.5, 23.9, 1.65, mat_concrete, uv_tile=3.0, bevel_w=0.05)
place_instance("outpost_retaining_skirt", skirt_me, apron_cx, PAD_Y - 1.64, apron_cz, col=outpost_col)

# Raised concrete apron walkway along station front & East loading bay
walkway_me = make_box_uv_mesh("station_concrete_plinth", 13.6, 10.6, 0.24, mat_concrete, uv_tile=2.5, bevel_w=0.03)
place_instance("station_concrete_plinth", walkway_me, -7.5, PAD_Y - 0.16, -7.0, col=outpost_col)

# Subtle worn painted safety lane strips near garage apron (2mm flush matte paint, merged into 1 model!)
apron_line_objs = []
for sx, sz, w, d in [
    (-7.5, 5.2, 7.6, 0.14),
    (-11.2, 1.8, 0.14, 6.8),
    (-3.8, 1.8, 0.14, 6.8),
]:
    st_me = make_box_uv_mesh(f"apron_line_{sx}_{sz}", w, d, 0.004, mat_paint_marking, uv_tile=1.0)
    apron_line_objs.append(place_instance(f"apron_line_{sx}_{sz}", st_me, sx, PAD_Y + 0.041, sz, col=outpost_col))
merge_world_objects_in_place(apron_line_objs, "apron_lane_markings", outpost_col)

# --- 2B. Building 1 — Two-Story Brick Research & Generator Station (modular_factory_facade) ---
print("  [outpost] Loading modular_factory_facade 2K kit...")
fac_objs = import_gltf_objects("modular_factory_facade")
fac_by_name = {o.name: o for o in fac_objs}

# Tune window glass to crisp low-roughness dark tinted translucent glazing (see into warm lit interior!)
for m in bpy.data.materials:
    if m.name == "modular_factory_facade_windows_glass":
        tune_glass_material(m, tint=(0.03, 0.045, 0.058, 1.0), alpha=0.38, roughness=0.05, metallic=0.08)

# Extract reusable zeroed local-origin mesh prototypes from modular_factory_facade
# Remember: each facade module's local origin is right-bottom exterior face (X in [-3,0], Y(bl)=0, Z(bl) in [0,3])!
FACADE_PIECES = [
    "wall_standard_standard_01",
    "wall_window_centered_large_01",
    "window_centered_large_01",
    "wall_window_centered_double_01",
    "window_centered_double_01",
    "wall_door_recessed_small_01",
    "door_recessed_small_01",
    "wall_door_garage_centered_01",
    "door_garage_centered_01",
    "base_standard_standard_01",
    "cornice02_standard_standard_01",
    "crown_standard_standard_01",
    "wall_pier_corner_01",
    "wall_pier_standard_01",
]
fac_protos = {}
for pname in FACADE_PIECES:
    src = fac_by_name.get(pname)
    assert src is not None, f"Missing modular_factory_facade piece {pname}"
    # Keep exact local mesh coordinates (strip node world translation only!)
    me = src.data.copy()
    me.name = f"fac_{pname}"
    # Apply only rotation/scale if any, preserve exact snap origin!
    _, rot, scl = src.matrix_world.decompose()
    rs_mat = rot.to_matrix().to_4x4() @ Matrix.Diagonal((scl.x, scl.y, scl.z, 1.0))
    me.transform(rs_mat)
    me.update()
    fac_protos[pname] = me
remove_objects(fac_objs)

ST_Y = PAD_Y + 0.08  # sits cleanly on station concrete plinth
# Station footprint: x in [-13.5, -1.5] (4 bays = 12m), z in [-11.5, -2.5] (3 bays = 9m), 2 floors (6m tall)
def add_fac(piece, wx, wy, wz, yaw_deg=0.0, tag=""):
    return place_instance(
        f"st_{piece}_{tag}",
        fac_protos[piece],
        wx,
        wy,
        wz,
        yaw=math.radians(yaw_deg),
        col=outpost_col,
    )

# SOUTH FRONT WALL (z = -2.5, yaw = 0, bays at px = -10.5, -7.5, -4.5, -1.5)
# Ground floor: entry door (-10.5), 6m garage bay (-4.5 covering [-10.5,-4.5]), large window (-1.5)
add_fac("wall_door_recessed_small_01", -10.5, ST_Y, -2.5, 0, "s1_0")
add_fac("door_recessed_small_01", -10.5, ST_Y, -2.5, 0, "s1_0d")
add_fac("wall_door_garage_centered_01", -4.5, ST_Y, -2.5, 0, "s1_g")
add_fac("door_garage_centered_01", -4.5, ST_Y, -2.5, 0, "s1_gd")
add_fac("wall_window_centered_large_01", -1.5, ST_Y, -2.5, 0, "s1_3")
add_fac("window_centered_large_01", -1.5, ST_Y, -2.5, 0, "s1_3w")
add_fac("base_standard_standard_01", -1.5, ST_Y, -2.5, 0, "s1_3b")

# Second floor South front: 4 large industrial windows + cornice + crown parapet
for i, px in enumerate([-10.5, -7.5, -4.5, -1.5]):
    w_wall = "wall_window_centered_double_01" if i in (1, 2) else "wall_window_centered_large_01"
    w_pane = "window_centered_double_01" if i in (1, 2) else "window_centered_large_01"
    add_fac(w_wall, px, ST_Y + 3.0, -2.5, 0, f"s2_{i}")
    add_fac(w_pane, px, ST_Y + 3.0, -2.5, 0, f"s2_{i}w")
    add_fac("cornice02_standard_standard_01", px, ST_Y + 3.0, -2.5, 0, f"s_c_{i}")
    add_fac("crown_standard_standard_01", px, ST_Y + 6.0, -2.5, 0, f"s_cr_{i}")

# Pilasters along South wall
for i, px in enumerate([-10.5, -4.5]):
    add_fac("wall_pier_standard_01", px, ST_Y, -2.5, 0, f"sp1_{i}")
    add_fac("wall_pier_standard_01", px, ST_Y + 3.0, -2.5, 0, f"sp2_{i}")

# EAST WALL (x = -1.5, yaw = +90 deg, bays at pz = -11.5, -8.5, -5.5 covering z in [-11.5, -2.5])
for i, pz in enumerate([-11.5, -8.5, -5.5]):
    # Ground floor: solid brick center, windows on flanks
    if i == 1:
        add_fac("wall_standard_standard_01", -1.5, ST_Y, pz, 90, f"e1_{i}")
    else:
        add_fac("wall_window_centered_large_01", -1.5, ST_Y, pz, 90, f"e1_{i}")
        add_fac("window_centered_large_01", -1.5, ST_Y, pz, 90, f"e1_{i}w")
    add_fac("base_standard_standard_01", -1.5, ST_Y, pz, 90, f"e1_{i}b")
    # Second floor: 3 large factory windows
    add_fac("wall_window_centered_large_01", -1.5, ST_Y + 3.0, pz, 90, f"e2_{i}")
    add_fac("window_centered_large_01", -1.5, ST_Y + 3.0, pz, 90, f"e2_{i}w")
    add_fac("cornice02_standard_standard_01", -1.5, ST_Y + 3.0, pz, 90, f"e_c_{i}")
    add_fac("crown_standard_standard_01", -1.5, ST_Y + 6.0, pz, 90, f"e_cr_{i}")

# NORTH WALL (z = -11.5, yaw = 180 deg, bays at px = -13.5, -10.5, -7.5, -4.5)
for i, px in enumerate([-13.5, -10.5, -7.5, -4.5]):
    add_fac("wall_standard_standard_01", px, ST_Y, -11.5, 180, f"n1_{i}")
    add_fac("base_standard_standard_01", px, ST_Y, -11.5, 180, f"n1_{i}b")
    add_fac("wall_window_centered_large_01", px, ST_Y + 3.0, -11.5, 180, f"n2_{i}")
    add_fac("window_centered_large_01", px, ST_Y + 3.0, -11.5, 180, f"n2_{i}w")
    add_fac("cornice02_standard_standard_01", px, ST_Y + 3.0, -11.5, 180, f"n_c_{i}")
    add_fac("crown_standard_standard_01", px, ST_Y + 6.0, -11.5, 180, f"n_cr_{i}")

# WEST WALL (x = -13.5, yaw = -90 deg, bays at pz = -8.5, -5.5, -2.5)
for i, pz in enumerate([-8.5, -5.5, -2.5]):
    add_fac("wall_window_centered_large_01", -13.5, ST_Y, pz, -90, f"w1_{i}")
    add_fac("window_centered_large_01", -13.5, ST_Y, pz, -90, f"w1_{i}w")
    add_fac("base_standard_standard_01", -13.5, ST_Y, pz, -90, f"w1_{i}b")
    add_fac("wall_window_centered_large_01", -13.5, ST_Y + 3.0, pz, -90, f"w2_{i}")
    add_fac("window_centered_large_01", -13.5, ST_Y + 3.0, pz, -90, f"w2_{i}w")
    add_fac("cornice02_standard_standard_01", -13.5, ST_Y + 3.0, pz, -90, f"w_c_{i}")
    add_fac("crown_standard_standard_01", -13.5, ST_Y + 6.0, pz, -90, f"w_cr_{i}")

# 4 Brick Corner Pilasters sealing all corners cleanly (2 stories high)
for ci, (cx, cz, cyaw) in enumerate([
    (-1.5, -2.5, 0),
    (-1.5, -11.5, 90),
    (-13.5, -11.5, 180),
    (-13.5, -2.5, -90),
]):
    add_fac("wall_pier_corner_01", cx, ST_Y, cz, cyaw, f"cp1_{ci}")
    add_fac("wall_pier_corner_01", cx, ST_Y + 3.0, cz, cyaw, f"cp2_{ci}")

# Station Interior Floors, Dark Interior Back Walls, Partition & Corrugated Roof Deck (recessed behind parapet)
floor2_me = make_box_uv_mesh("station_floor2_slab", 11.4, 8.4, 0.22, mat_interior_wall, uv_tile=3.0)
place_instance("station_floor2_slab", floor2_me, -7.5, ST_Y + 2.86, -7.0, col=outpost_col)

roof_slab_me = make_box_uv_mesh("station_roof_deck", 11.7, 8.7, 0.28, mat_corrugated, uv_tile=3.5)
place_instance("station_roof_deck", roof_slab_me, -7.5, ST_Y + 5.76, -7.0, col=outpost_col)

# Interior dark back baffle wall so light doesn't leak straight through both sides of the building
baffle_me = make_box_uv_mesh("station_interior_baffle", 10.6, 0.22, 5.6, mat_interior_wall, uv_tile=3.0)
place_instance("station_interior_baffle", baffle_me, -7.5, ST_Y + 0.05, -7.2, col=outpost_col)

# Interior ceiling fluorescent strips visible inside the 2nd-floor windows!
for fi, fx in enumerate([-11.2, -7.5, -3.8]):
    fl_me = make_box_uv_mesh(f"station_fluor_{fi}", 1.9, 0.14, 0.08, mat_fluor_warm, uv_tile=1.0)
    place_instance(f"station_fluor_{fi}", fl_me, fx, ST_Y + 5.56, -4.4, col=outpost_col)

# Interior shelving (`steel_frame_shelves_01` scaled 0.10x to real 2.14m tall!)
shelf_objs = import_gltf_objects("steel_frame_shelves_01")
shelf_me = decimate_to_target(
    join_objects_to_single_mesh(shelf_objs, "proto_steel_shelf", recenter_xy=True, ground_z=True, scale_factor=0.10),
    3000,
    "steel_shelf",
)
remove_objects(shelf_objs)
place_instance("station_int_shelf_1", shelf_me, -10.4, ST_Y + 3.08, -6.2, yaw=0.0, col=outpost_col)
place_instance("station_int_shelf_2", shelf_me, -4.8, ST_Y + 3.08, -6.2, yaw=0.0, col=outpost_col)

# --- 2C. Exterior Fire Escape Staircase, Roof HVAC & Pipes ---
fe_objs = import_gltf_objects("modular_fire_escape")
fe_by_name = {o.name: o for o in fe_objs}
# Join one complete 1-story stair+landing module for station East wall & tower access
fe_parts = [
    fe_by_name["modular_fire_escape_platform_bottom"],
    fe_by_name["modular_fire_escape_railing_bottom"],
    fe_by_name["modular_fire_escape_stairs"],
    fe_by_name["modular_fire_escape_platform_middle"],
    fe_by_name["modular_fire_escape_railing_middle"],
]
fe_unit_me = decimate_to_target(
    join_objects_to_single_mesh(fe_parts, "proto_fire_escape_unit", recenter_xy=True, ground_z=True),
    8500,
    "fire_escape_unit",
)
fe_stairs_me = decimate_to_target(
    join_objects_to_single_mesh(
        [fe_by_name["modular_fire_escape_stairs"]], "proto_fire_escape_stairs", recenter_xy=True, ground_z=True
    ),
    4000,
    "fire_escape_stairs",
)
remove_objects(fe_objs)
# Bolt fire escape onto Station West wall (cleanly visible in Hero & Aerial shots without blocking East loading bay!)
place_instance("station_fire_escape", fe_unit_me, -14.2, PAD_Y + 0.06, -6.8, yaw=math.radians(-90), scale=0.68, col=outpost_col)

# Rooftop AC units (`exterior_aircon_unit`)
ac_objs = import_gltf_objects("exterior_aircon_unit")
ac_protos = [
    decimate_to_target(join_objects_to_single_mesh([o], f"proto_ac_{i}", True, True), 3000, f"ac_{i}")
    for i, o in enumerate(ac_objs)
]
remove_objects(ac_objs)
ROOF_Y = ST_Y + 6.04
place_instance("roof_ac_1", ac_protos[0], -10.8, ROOF_Y, -9.2, yaw=0.0, scale=1.25, col=outpost_col)
place_instance("roof_ac_2", ac_protos[-1], -9.2, ROOF_Y, -9.2, yaw=0.0, scale=1.25, col=outpost_col)
place_instance("wall_ac_east", ac_protos[-1], -1.25, ST_Y + 2.1, -6.8, yaw=math.radians(90), scale=1.05, col=outpost_col)

# Rooftop Rectangular Galvanized Airducts (`modular_airduct_rectangular_01`)
duct_objs = import_gltf_objects("modular_airduct_rectangular_01")
duct_by_name = {o.name: o for o in duct_objs}
duct_long_me = decimate_to_target(
    join_objects_to_single_mesh([duct_by_name["modular_airduct_rectangular_01_tripple_01"]], "proto_duct_long", True, True),
    2500,
    "duct_long",
)
duct_bend_me = decimate_to_target(
    join_objects_to_single_mesh([duct_by_name["modular_airduct_rectangular_01_corner_02"]], "proto_duct_bend", True, True),
    1500,
    "duct_bend",
)
remove_objects(duct_objs)
for di, dx in enumerate([-10.2, -8.4, -6.6, -4.8]):
    place_instance(f"roof_duct_{di}", duct_long_me, dx, ROOF_Y, -7.8, yaw=math.radians(90), col=outpost_col)
place_instance("roof_duct_bend", duct_bend_me, -3.5, ROOF_Y, -7.8, yaw=0.0, col=outpost_col)

# Industrial Pipe Runs (`modular_industrial_pipes_01`) along East brick wall & generator manifold
pipe_objs = import_gltf_objects("modular_industrial_pipes_01")
pipe_by_name = {o.name: o for o in pipe_objs}
pipe_long_me = decimate_to_target(
    join_objects_to_single_mesh([pipe_by_name["modular_industrial_pipes_01_pipe02"]], "proto_ind_pipe_long", True, True),
    2000,
    "pipe_long",
)
pipe_valve_me = decimate_to_target(
    join_objects_to_single_mesh([pipe_by_name["modular_industrial_pipes_01_pipe08"]], "proto_ind_pipe_valve", True, True),
    2500,
    "pipe_valve",
)
remove_objects(pipe_objs)
for pi in range(3):
    place_instance(f"east_pipe_{pi}", pipe_long_me, -1.35, ST_Y + 0.1 + pi * 1.92, -8.2, yaw=0, col=outpost_col)
place_instance("east_pipe_valve", pipe_valve_me, -1.32, ST_Y + 1.3, -7.7, yaw=math.radians(90), col=outpost_col)

# --- 2D. Building 2 — Elevated Steel-Truss Observation & Comms Relay Tower ---
# Centered at (9.4, PAD_Y, -6.2), footprint 4.2m x 4.2m, deck at PAD_Y + 6.2m, cab up to +9.2m, mast to +13.8m
TX, TZ = 9.4, -6.2
DECK_Y = PAD_Y + 6.2
LEG_DX, LEG_DZ = 1.85, 1.85

pier_me = make_box_uv_mesh("tower_concrete_pier", 0.78, 0.78, 0.55, mat_concrete, uv_tile=1.5, bevel_w=0.04)
baseplate_me = make_box_uv_mesh("tower_baseplate", 0.52, 0.52, 0.08, mat_steel_rusty, uv_tile=1.0, bevel_w=0.015)

leg_bottoms = [
    (TX - LEG_DX, PAD_Y + 0.56, TZ - LEG_DZ),
    (TX + LEG_DX, PAD_Y + 0.56, TZ - LEG_DZ),
    (TX + LEG_DX, PAD_Y + 0.56, TZ + LEG_DZ),
    (TX - LEG_DX, PAD_Y + 0.56, TZ + LEG_DZ),
]
leg_tops = [
    (TX - 1.55, DECK_Y, TZ - 1.55),
    (TX + 1.55, DECK_Y, TZ - 1.55),
    (TX + 1.55, DECK_Y, TZ + 1.55),
    (TX - 1.55, DECK_Y, TZ + 1.55),
]
leg_mids = [
    (0.5 * (leg_bottoms[i][0] + leg_tops[i][0]), PAD_Y + 3.45, 0.5 * (leg_bottoms[i][2] + leg_tops[i][2]))
    for i in range(4)
]

tower_steel_objs = []
for i in range(4):
    bx, _, bz = leg_bottoms[i]
    place_instance(f"tower_pier_{i}", pier_me, bx, PAD_Y + 0.02, bz, col=outpost_col)
    place_instance(f"tower_plate_{i}", baseplate_me, bx, PAD_Y + 0.56, bz, col=outpost_col)
    tower_steel_objs.append(make_beam_between(f"tower_leg_{i}", leg_bottoms[i], leg_tops[i], 0.22, mat_steel_dark))
    j = (i + 1) % 4
    # Horizontal mid & top perimeter girders
    tower_steel_objs.append(make_beam_between(f"tower_girder_mid_{i}", leg_mids[i], leg_mids[j], 0.14, mat_steel_dark))
    tower_steel_objs.append(make_beam_between(f"tower_girder_top_{i}", leg_tops[i], leg_tops[j], 0.18, mat_steel_dark))
    # X-bracing diagonals (lower & upper bays)
    tower_steel_objs.append(make_beam_between(f"tower_brace_lo_a_{i}", leg_bottoms[i], leg_mids[j], 0.09, mat_steel_rusty))
    tower_steel_objs.append(make_beam_between(f"tower_brace_lo_b_{i}", leg_bottoms[j], leg_mids[i], 0.09, mat_steel_rusty))
    tower_steel_objs.append(make_beam_between(f"tower_brace_hi_a_{i}", leg_mids[i], leg_tops[j], 0.09, mat_steel_rusty))
    tower_steel_objs.append(make_beam_between(f"tower_brace_hi_b_{i}", leg_mids[j], leg_tops[i], 0.09, mat_steel_rusty))

# Central steel utility riser column inside truss (matte weathered steel, NO neon glowing rings!)
riser_me = make_cylinder_uv_mesh("tower_riser_pipe", 0.24, 0.24, 6.2, 16, mat_steel_rusty, uv_tile=1.5)
tower_steel_objs.append(place_instance("tower_riser_pipe", riser_me, TX, PAD_Y + 0.04, TZ, col=outpost_col))

# Cantilevered rusted steel-grate observation platform + perimeter steel guardrail
deck_me = make_box_uv_mesh("tower_grate_deck", 4.7, 4.7, 0.18, mat_grate, uv_tile=2.0, bevel_w=0.02)
tower_steel_objs.append(place_instance("tower_grate_deck", deck_me, TX, DECK_Y - 0.02, TZ, col=outpost_col))
deck_rim_me = make_box_uv_mesh("tower_deck_rim", 4.82, 4.82, 0.22, mat_steel_dark, uv_tile=2.0, bevel_w=0.02)
tower_steel_objs.append(place_instance("tower_deck_rim", deck_rim_me, TX, DECK_Y - 0.16, TZ, col=outpost_col))

# Safety handrails around the 4.7m deck
RH = 1.05
R_HALF = 2.28
for side_i in range(4):
    corners = [
        (TX - R_HALF, TZ - R_HALF),
        (TX + R_HALF, TZ - R_HALF),
        (TX + R_HALF, TZ + R_HALF),
        (TX - R_HALF, TZ + R_HALF),
    ]
    c0 = corners[side_i]
    c1 = corners[(side_i + 1) % 4]
    tower_steel_objs.append(make_beam_between(f"tower_rail_top_{side_i}", (c0[0], DECK_Y + RH, c0[1]), (c1[0], DECK_Y + RH, c1[1]), 0.05, mat_steel_rusty))
    tower_steel_objs.append(make_beam_between(f"tower_rail_mid_{side_i}", (c0[0], DECK_Y + RH * 0.52, c0[1]), (c1[0], DECK_Y + RH * 0.52, c1[1]), 0.04, mat_steel_rusty))
    for pi in range(4):
        t = pi / 3.0
        px = c0[0] + (c1[0] - c0[0]) * t
        pz = c0[1] + (c1[1] - c0[1]) * t
        tower_steel_objs.append(make_beam_between(f"tower_rail_post_{side_i}_{pi}", (px, DECK_Y + 0.14, pz), (px, DECK_Y + RH, pz), 0.045, mat_steel_dark))

# Real `modular_fire_escape` steel stairs climbing up the West side of the watchtower!
place_instance("tower_access_stairs_1", fe_stairs_me, TX - 2.35, PAD_Y + 0.04, TZ + 0.2, yaw=math.radians(90), scale=0.82, col=outpost_col)
place_instance("tower_access_stairs_2", fe_stairs_me, TX - 2.35, PAD_Y + 3.10, TZ - 0.4, yaw=math.radians(-90), scale=0.82, col=outpost_col)

# Observation Control Cab sitting on DECK_Y + 0.16 (3.0m x 3.0m x 2.85m)
# Corrugated lower waist wall + REAL `modular_factory_facade` steel multi-pane windows on all 4 sides + warm-lit interior!
CAB_Y = DECK_Y + 0.16
cab_waist_me = make_box_uv_mesh("tower_cab_waist", 3.12, 3.12, 0.92, mat_corrugated, uv_tile=2.0, bevel_w=0.03)
tower_steel_objs.append(place_instance("tower_cab_waist", cab_waist_me, TX, CAB_Y, TZ, col=outpost_col))

# Interior dark room core & warm ceiling strip inside cab (seen through real dusty glass panes — NO glowing walls!)
cab_int_floor = make_box_uv_mesh("tower_cab_floor", 2.9, 2.9, 0.1, mat_interior_wall, uv_tile=2.0)
tower_steel_objs.append(place_instance("tower_cab_floor", cab_int_floor, TX, CAB_Y + 0.85, TZ, col=outpost_col))
cab_console = make_box_uv_mesh("tower_cab_console", 1.8, 0.65, 0.72, mat_steel_dark, uv_tile=1.5, bevel_w=0.02)
tower_steel_objs.append(place_instance("tower_cab_console", cab_console, TX, CAB_Y + 0.92, TZ - 0.7, col=outpost_col))
cab_fluor = make_box_uv_mesh("tower_cab_fluor", 1.4, 0.12, 0.07, mat_fluor_warm, uv_tile=1.0)
place_instance("tower_cab_fluor", cab_fluor, TX, CAB_Y + 2.68, TZ, col=outpost_col)

# 4 Heavy steel corner posts + real multi-pane factory windows wrapping the observation cab!
for cx_s in (-1.52, 1.52):
    for cz_s in (-1.52, 1.52):
        tower_steel_objs.append(make_beam_between(
            f"cab_post_{cx_s}_{cz_s}",
            (TX + cx_s, CAB_Y + 0.88, TZ + cz_s),
            (TX + cx_s, CAB_Y + 2.85, TZ + cz_s),
            0.16,
            mat_steel_dark,
        ))

# Use real `window_centered_large_01` (width 2.22m, height 1.74m, localX in [-2.61,-0.39], localY in [0.59,2.335])
# Re-center a clean copy of `window_centered_large_01` for exact tower cab window snapping
win_cab_me = fac_protos["window_centered_large_01"].copy()
win_cab_me.name = "proto_tower_cab_window"
n_wv = len(win_cab_me.vertices)
w_co = np.empty(n_wv * 3, dtype=np.float32)
win_cab_me.vertices.foreach_get("co", w_co)
w_pts = w_co.reshape((n_wv, 3))
w_mn, w_mx = w_pts.min(axis=0), w_pts.max(axis=0)
w_pts[:, 0] -= 0.5 * (w_mn[0] + w_mx[0])
w_pts[:, 1] -= 0.5 * (w_mn[1] + w_mx[1])
w_pts[:, 2] -= w_mn[2]
win_cab_me.vertices.foreach_set("co", w_pts.ravel())
win_cab_me.update()

for wi, (ox, oz, yaw_d) in enumerate([
    (0.0, 1.50, 0),
    (1.50, 0.0, 90),
    (0.0, -1.50, 180),
    (-1.50, 0.0, -90),
]):
    place_instance(
        f"tower_cab_win_{wi}",
        win_cab_me,
        TX + ox,
        CAB_Y + 0.92,
        TZ + oz,
        yaw=math.radians(yaw_d),
        scale=(1.32, 1.08, 1.0),
        col=outpost_col,
    )

# Overhanging corrugated rain-canopy roof + steel fascia
cab_roof_me = make_box_uv_mesh("tower_cab_roof", 3.95, 3.95, 0.24, mat_corrugated, uv_tile=2.0, bevel_w=0.04)
tower_steel_objs.append(place_instance("tower_cab_roof", cab_roof_me, TX, CAB_Y + 2.82, TZ, col=outpost_col))
cab_fascia_me = make_box_uv_mesh("tower_cab_fascia", 4.06, 4.06, 0.12, mat_steel_dark, uv_tile=2.0, bevel_w=0.02)
tower_steel_objs.append(place_instance("tower_cab_fascia", cab_fascia_me, TX, CAB_Y + 2.74, TZ, col=outpost_col))

# Tower Roof Comms Mast, Precision Parabolic Dish & Aviation Strobe
TOWER_ROOF_Y = CAB_Y + 3.06
mast_me = make_cylinder_uv_mesh("tower_comms_mast", 0.10, 0.055, 4.4, 12, mat_steel_rusty, uv_tile=1.0)
tower_steel_objs.append(place_instance("tower_comms_mast", mast_me, TX + 0.65, TOWER_ROOF_Y, TZ - 0.55, col=outpost_col))
beacon_me = make_cylinder_uv_mesh("tower_beacon", 0.09, 0.07, 0.16, 12, mat_beacon_red, uv_tile=0.5)
place_instance("tower_beacon", beacon_me, TX + 0.65, TOWER_ROOF_Y + 4.42, TZ - 0.55, col=outpost_col)

# Lathed parabolic satellite dish facing SW toward valley
bm_dish = bmesh.new()
dish_segs = 20
dish_rings = 7
dish_r = 1.05
ring_verts = []
for ri in range(dish_rings):
    t = ri / (dish_rings - 1)
    r = 0.06 + t * dish_r
    z_d = 0.34 * (t * t)
    ring = []
    for si in range(dish_segs):
        a = (si / dish_segs) * 2.0 * math.pi
        ring.append(bm_dish.verts.new((math.cos(a) * r, math.sin(a) * r, z_d)))
    ring_verts.append(ring)
for ri in range(dish_rings - 1):
    for si in range(dish_segs):
        ns = (si + 1) % dish_segs
        bm_dish.faces.new((ring_verts[ri][si], ring_verts[ri][ns], ring_verts[ri + 1][ns], ring_verts[ri + 1][si]))
bmesh.ops.solidify(bm_dish, geom=list(bm_dish.faces), thickness=0.04)
uv_l = bm_dish.loops.layers.uv.new("UVMap")
for f in bm_dish.faces:
    for lp in f.loops:
        lp[uv_l].uv = (lp.vert.co.x * 0.5 + 0.5, lp.vert.co.y * 0.5 + 0.5)
dish_me = bpy.data.meshes.new("tower_parabolic_dish")
bm_dish.to_mesh(dish_me)
bm_dish.free()
dish_me.materials.append(mat_radar_enamel)
dish_me.update()
DISH_POS = (TX - 0.55, TOWER_ROOF_Y + 1.35, TZ + 0.45)
tower_steel_objs.append(place_instance(
    "tower_parabolic_dish",
    dish_me,
    DISH_POS[0],
    DISH_POS[1],
    DISH_POS[2],
    yaw=math.radians(-38),
    pitch=math.radians(62),
    scale=0.82,
    col=outpost_col,
))
# Feed horn LNB receiver & 3-strut tripod support in front of the dish + Yagi cross-bars on comms mast!
tower_steel_objs.append(make_beam_between(
    "tower_dish_pedestal",
    (TX - 0.55, TOWER_ROOF_Y, TZ + 0.45),
    (TX - 0.55, TOWER_ROOF_Y + 1.35, TZ + 0.45),
    0.14,
    mat_steel_rusty,
))
feed_tip = (DISH_POS[0] - 0.45, DISH_POS[1] + 0.42, DISH_POS[2] + 0.55)
tower_steel_objs.append(make_beam_between("tower_dish_feed_arm", DISH_POS, feed_tip, 0.045, mat_steel_dark))
tower_steel_objs.append(make_beam_between("tower_dish_strut_l", (DISH_POS[0] - 0.52, DISH_POS[1] - 0.2, DISH_POS[2] - 0.15), feed_tip, 0.028, mat_steel_dark))
tower_steel_objs.append(make_beam_between("tower_dish_strut_r", (DISH_POS[0] + 0.35, DISH_POS[1] - 0.2, DISH_POS[2] + 0.35), feed_tip, 0.028, mat_steel_dark))
tower_steel_objs.append(make_beam_between("tower_yagi_1", (TX + 0.10, TOWER_ROOF_Y + 3.6, TZ - 0.55), (TX + 1.20, TOWER_ROOF_Y + 3.6, TZ - 0.55), 0.035, mat_steel_dark))
tower_steel_objs.append(make_beam_between("tower_yagi_2", (TX + 0.65, TOWER_ROOF_Y + 3.2, TZ - 1.05), (TX + 0.65, TOWER_ROOF_Y + 3.2, TZ - 0.05), 0.035, mat_steel_dark))
merge_world_objects_in_place(tower_steel_objs, "watchtower_steel_structure", outpost_col)

# --- 2E. Industrial Gantry Crane (`overhead_crane`) straddling Generator/Loading Yard ---
print("  [outpost] Loading overhead_crane, vehicles, yard machinery, fence & utility poles...")
crane_objs = import_gltf_objects("overhead_crane")
crane_me = decimate_to_target(
    join_objects_to_single_mesh(crane_objs, "proto_overhead_crane", recenter_xy=True, ground_z=True),
    14000,
    "overhead_crane",
)
remove_objects(crane_objs)
# Mount overhead_crane (12.5m span scaled 0.62 -> 7.75m span) flush on 4 dark weathered steel gantry columns + end cross-braces!
CRANE_X, CRANE_Z = 2.6, -7.2
CRANE_Y = PAD_Y + 3.82
CRANE_TOP_Y = CRANE_Y + 2.02
place_instance("yard_overhead_crane", crane_me, CRANE_X, CRANE_Y, CRANE_Z, yaw=math.radians(90), scale=0.62, col=outpost_col)
crane_frame_objs = []
for gx_s in (-1.22, 1.22):
    for gz_s in (-3.55, 3.55):
        crane_frame_objs.append(make_beam_between(
            f"crane_leg_{gx_s}_{gz_s}",
            (CRANE_X + gx_s, PAD_Y + 0.04, CRANE_Z + gz_s),
            (CRANE_X + gx_s, CRANE_TOP_Y, CRANE_Z + gz_s),
            0.22,
            mat_steel_rusty,
        ))
# End-frame tie beams locking the gantry legs into a crisp real steel structure
for gz_s in (-3.55, 3.55):
    crane_frame_objs.append(make_beam_between(
        f"crane_tie_{gz_s}",
        (CRANE_X - 1.22, CRANE_TOP_Y - 0.12, CRANE_Z + gz_s),
        (CRANE_X + 1.22, CRANE_TOP_Y - 0.12, CRANE_Z + gz_s),
        0.18,
        mat_steel_dark,
    ))
merge_world_objects_in_place(crane_frame_objs, "crane_gantry_frame", outpost_col)

# --- 2F. Hero Yard Props (100% Real Poly Haven Photogrammetry, silhouette-preserving Tier-1 decimation!) ---
def load_single_prop_proto(model_id, name, scale_factor=1.0, decimate_ratio=1.0, max_tris=None):
    objs = import_gltf_objects(model_id)
    for m in bpy.data.materials:
        ln = m.name.lower()
        if model_id.lower() in ln and "glass" in ln:
            # Tiny equipment meter glass -> glossy dark reflective OPAQUE glazing (avoids 30 wasted OIT pipelines!)
            tune_glass_material(m, tint=(0.035, 0.055, 0.075, 1.0), alpha=1.0, roughness=0.06, metallic=0.28)
    me = join_objects_to_single_mesh(objs, f"proto_{name}", recenter_xy=True, ground_z=True, scale_factor=scale_factor)
    remove_objects(objs)
    if decimate_ratio < 0.99:
        me = decimate_mesh_data(me, decimate_ratio, name)
    if max_tris is not None:
        me = decimate_to_target(me, max_tris, name)
    return me

car_me = load_single_prop_proto("covered_car", "covered_car", max_tris=12000)
gen_me = load_single_prop_proto("portable_generator", "portable_generator", max_tris=6500)
comp_me = load_single_prop_proto("old_military_compressor", "old_military_compressor", max_tris=8000)
propane_me = load_single_prop_proto("propane_tank", "propane_tank", max_tris=3000)
barrel1_me = load_single_prop_proto("Barrel_01", "barrel_01", max_tris=2500)
barrel2_me = load_single_prop_proto("Barrel_02", "barrel_02", max_tris=2500)
jerry_me = load_single_prop_proto("metal_jerrycan_green", "jerrycan", max_tris=2000)
manhole_me = load_single_prop_proto("water_manhole_cover", "manhole", max_tris=1500)
cart_me = load_single_prop_proto("industrial_storage_cart", "storage_cart", max_tris=4000)
weld_me = load_single_prop_proto("portable_welding_cart", "welding_cart", max_tris=6000)
util_me = load_single_prop_proto("utility_box_01", "utility_box", max_tris=2500)
pbox_me = load_single_prop_proto("power_box_01", "power_box", max_tris=2500)
cam_me = load_single_prop_proto("security_camera_01", "security_camera", max_tris=2500)
barrier1_me = load_single_prop_proto("concrete_road_barrier", "barrier_01", max_tris=4000)
barrier2_me = load_single_prop_proto("concrete_road_barrier_02", "barrier_02", max_tris=3000)
streetlamp_me = load_single_prop_proto("street_lamp_01", "street_lamp", max_tris=5500)

# Military crate (separate crate_a only from the pair so we can stack & angle cleanly!)
crate_objs = import_gltf_objects("old_military_crate")
crate_a_parts = [o for o in crate_objs if o.name.endswith("_a")]
crate_me = decimate_to_target(
    join_objects_to_single_mesh(crate_a_parts or crate_objs, "proto_mil_crate", recenter_xy=True, ground_z=True),
    2000,
    "mil_crate",
)
remove_objects(crate_objs)

# Place hero props in functional clusters on the wet apron & generator yard!
Y_APRON = PAD_Y + 0.04
# Covered field vehicle parked diagonally in front of the 6m garage bay
place_instance("yard_covered_car", car_me, -6.2, Y_APRON, 2.4, yaw=math.radians(26), col=outpost_col)
# Flush manhole cover on wet apron
place_instance("yard_manhole", manhole_me, -0.6, Y_APRON - 0.02, 4.6, yaw=0.4, col=outpost_col)
# Generator & compressor power yard under gantry crane
place_instance("yard_generator_1", gen_me, 2.2, Y_APRON, -6.4, yaw=math.radians(18), scale=1.25, col=outpost_col)
place_instance("yard_compressor", comp_me, 3.8, Y_APRON, -7.8, yaw=math.radians(-35), scale=1.1, col=outpost_col)
place_instance("yard_welding_cart", weld_me, 0.2, Y_APRON, -5.2, yaw=math.radians(42), col=outpost_col)
place_instance("yard_storage_cart", cart_me, -1.6, Y_APRON, -1.2, yaw=math.radians(-12), col=outpost_col)
# Propane tank rack & fuel drums
for pi, (px, pz) in enumerate([(0.6, -8.8), (1.05, -8.8), (1.5, -8.8), (0.82, -8.35)]):
    place_instance(f"yard_propane_{pi}", propane_me, px, Y_APRON, pz, yaw=pi * 0.9, scale=1.25, col=outpost_col)
for bi, (bm_use, bx, bz, byaw) in enumerate([
    (barrel1_me, 4.4, -4.6, 0.4),
    (barrel2_me, 5.05, -4.85, 1.9),
    (barrel1_me, 4.75, -5.4, 2.8),
    (barrel2_me, -12.6, -1.4, 0.8),
    (barrel1_me, -12.0, -1.6, 2.1),
    (barrel2_me, 11.4, -3.4, 1.3),
]):
    place_instance(f"yard_barrel_{bi}", bm_use, bx, Y_APRON, bz, yaw=byaw, col=outpost_col)
place_instance("yard_jerry_1", jerry_me, 3.0, Y_APRON, -5.6, yaw=0.7, col=outpost_col)
place_instance("yard_jerry_2", jerry_me, 3.35, Y_APRON, -5.85, yaw=1.4, col=outpost_col)
# Stacked military crates near doorway & watchtower base
place_instance("yard_crate_1", crate_me, -11.4, Y_APRON, -1.3, yaw=0.15, scale=1.25, col=outpost_col)
place_instance("yard_crate_2", crate_me, -11.35, Y_APRON + 0.37, -1.32, yaw=0.35, scale=1.25, col=outpost_col)
place_instance("yard_crate_3", crate_me, 6.8, Y_APRON, -3.6, yaw=-0.45, scale=1.35, col=outpost_col)
place_instance("yard_crate_4", crate_me, 6.8, Y_APRON + 0.40, -3.6, yaw=-0.22, scale=1.35, col=outpost_col)
# Wall utility boxes & security camera
place_instance("station_utility_box", util_me, -1.18, Y_APRON, -4.4, yaw=math.radians(90), col=outpost_col)
place_instance("station_power_box", pbox_me, -10.4, ST_Y + 1.45, -2.42, yaw=0.0, col=outpost_col)
place_instance("station_sec_cam", cam_me, -1.42, ST_Y + 3.25, -2.42, yaw=math.radians(32), col=outpost_col)

# --- 2G. Physically Motivated Light Fixtures & Exact Anchor Export ---
LIGHT_ANCHORS = []

# Tripod floodlights (`flood_lights`: standing_double_a)
fl_objs = import_gltf_objects("flood_lights")
for m in bpy.data.materials:
    if "flood_lights_glass" in m.name.lower():
        tune_emissive_lamp_material(m, color=(1.0, 0.94, 0.82), strength=11.0)
fl_stand_parts = [o for o in fl_objs if o.name.startswith("flood_lights_standing_double_a_")]
fl_wall_parts = [o for o in fl_objs if o.name.startswith("flood_lights_wall_")]
fl_stand_me = decimate_to_target(
    join_objects_to_single_mesh(fl_stand_parts, "proto_flood_tripod", recenter_xy=True, ground_z=True),
    3500,
    "flood_tripod",
)
fl_wall_me = decimate_to_target(
    join_objects_to_single_mesh(fl_wall_parts, "proto_flood_wall", recenter_xy=True, ground_z=True),
    2000,
    "flood_wall",
)
remove_objects(fl_objs)

# Tripod 1 illuminating covered car & garage bay; Tripod 2 illuminating watchtower & generator yard
place_instance("yard_flood_tripod_1", fl_stand_me, -1.6, Y_APRON, 3.8, yaw=math.radians(142), scale=1.18, col=outpost_col)
LIGHT_ANCHORS.append({
    "id": "tripod_flood_1",
    "type": "spot",
    "pos": [-1.6, Y_APRON + 1.95, 3.8],
    "target": [-6.5, Y_APRON + 0.6, -1.5],
    "color": [1.0, 0.92, 0.78],
    "intensity": 65.0,
    "range": 24.0,
    "angleDeg": 58,
    "castShadow": True,
})

place_instance("yard_flood_tripod_2", fl_stand_me, 5.2, Y_APRON, 2.2, yaw=math.radians(-155), scale=1.18, col=outpost_col)
LIGHT_ANCHORS.append({
    "id": "tripod_flood_2",
    "type": "spot",
    "pos": [5.2, Y_APRON + 1.95, 2.2],
    "target": [2.8, Y_APRON + 0.8, -6.5],
    "color": [0.92, 0.96, 1.0],
    "intensity": 55.0,
    "range": 24.0,
    "angleDeg": 62,
    "castShadow": True,
})

# Wall-mounted floodlights on Watchtower deck aiming across wet apron & gate
place_instance("tower_flood_1", fl_wall_me, TX - 1.4, DECK_Y + 0.6, TZ + 2.22, yaw=math.radians(-28), scale=1.4, col=outpost_col)
LIGHT_ANCHORS.append({
    "id": "tower_searchlight_apron",
    "type": "spot",
    "pos": [TX - 1.4, DECK_Y + 0.55, TZ + 2.35],
    "target": [-3.0, Y_APRON, 4.5],
    "color": [0.88, 0.94, 1.0],
    "intensity": 115.0,
    "range": 38.0,
    "angleDeg": 54,
    "castShadow": True,
})

# Security light above 6m garage bay
secl_objs = import_gltf_objects("security_light")
for m in bpy.data.materials:
    if "security_light_glass" in m.name.lower() or "security_light_bulb" in m.name.lower():
        tune_emissive_lamp_material(m, color=(1.0, 0.82, 0.52), strength=10.0)
secl_me = decimate_to_target(
    join_objects_to_single_mesh(secl_objs, "proto_security_light", recenter_xy=True, ground_z=True),
    2000,
    "security_light",
)
remove_objects(secl_objs)
place_instance("station_garage_light", secl_me, -7.5, ST_Y + 2.88, -2.35, yaw=0.0, scale=1.15, col=outpost_col)
LIGHT_ANCHORS.append({
    "id": "garage_security_light",
    "type": "point",
    "pos": [-7.5, ST_Y + 2.75, -1.42],
    "color": [1.0, 0.78, 0.45],
    "intensity": 13.0,
    "range": 14.0,
    "castShadow": False,
})

# Industrial wall lamps beside entry door & East facade
wlamp_objs = import_gltf_objects("industrial_wall_lamp")
for m in bpy.data.materials:
    if "industrial_wall_lamp_glass" in m.name.lower():
        tune_emissive_lamp_material(m, color=(1.0, 0.76, 0.42), strength=9.5)
wlamp_me = decimate_to_target(
    join_objects_to_single_mesh(wlamp_objs, "proto_wall_lamp", recenter_xy=True, ground_z=True),
    2000,
    "wall_lamp",
)
remove_objects(wlamp_objs)
place_instance("station_door_lamp", wlamp_me, -10.85, ST_Y + 2.15, -2.42, yaw=0.0, scale=1.1, col=outpost_col)
place_instance("station_east_lamp", wlamp_me, -1.42, ST_Y + 2.35, -5.2, yaw=math.radians(90), scale=1.1, col=outpost_col)
LIGHT_ANCHORS.append({
    "id": "entry_wall_lamp",
    "type": "point",
    "pos": [-10.85, ST_Y + 2.25, -2.1],
    "color": [1.0, 0.72, 0.36],
    "intensity": 16.0,
    "range": 11.0,
    "castShadow": False,
})

# Gate streetlamp
place_instance("gate_street_lamp", streetlamp_me, 1.8, Y_APRON, 9.2, yaw=math.radians(-45), scale=1.15, col=outpost_col)
LIGHT_ANCHORS.append({
    "id": "gate_street_lamp",
    "type": "point",
    "pos": [1.5, Y_APRON + 4.15, 8.9],
    "color": [1.0, 0.80, 0.48],
    "intensity": 34.0,
    "range": 18.0,
    "castShadow": False,
})

# Warm interior lights inside Station 2nd floor & Watchtower Control Cab (spilling softly through dusty glass!)
LIGHT_ANCHORS.append({
    "id": "station_interior_warm",
    "type": "point",
    "pos": [-7.5, ST_Y + 4.7, -4.6],
    "color": [1.0, 0.70, 0.34],
    "intensity": 22.0,
    "range": 12.0,
    "castShadow": False,
})
LIGHT_ANCHORS.append({
    "id": "tower_cab_interior_warm",
    "type": "point",
    "pos": [TX, CAB_Y + 2.05, TZ],
    "color": [1.0, 0.72, 0.36],
    "intensity": 18.0,
    "range": 9.0,
    "castShadow": False,
})

# Portable searchlight perched on crate near Watchtower
srch_objs = import_gltf_objects("portable_searchlight")
for m in bpy.data.materials:
    if "portable_searchlight_glass" in m.name.lower():
        tune_emissive_lamp_material(m, color=(0.95, 0.98, 1.0), strength=10.0)
srch_me = decimate_to_target(
    join_objects_to_single_mesh(srch_objs, "proto_searchlight", recenter_xy=True, ground_z=True),
    2500,
    "searchlight",
)
remove_objects(srch_objs)
place_instance("yard_portable_searchlight", srch_me, 6.8, Y_APRON + 0.82, -3.55, yaw=math.radians(-40), scale=1.35, col=outpost_col)

# --- 2H. Perimeter Chainlink Fence (`modular_chainlink_fence`) & Gate Concrete Barriers ---
fence_objs = import_gltf_objects("modular_chainlink_fence")
fence_by_name = {o.name: o for o in fence_objs}
for m in bpy.data.materials:
    if "modular_chainlink_fence_wire" in m.name.lower():
        replace_material_diffuse_with_rgba(m, TEX_OVERRIDES["chainlinkWireRgba"], double_sided=True)

# Build one clean 2.0m fence panel + post prototype (wire panel + steel post at left end)
f_panel_src = fence_by_name["modular_chainlink_fence_double"]
f_post_src = fence_by_name["modular_chainlink_fence_post"]
fence_panel_me = decimate_to_target(
    join_objects_to_single_mesh([f_panel_src], "proto_fence_panel_2m", recenter_xy=True, ground_z=True),
    1800,
    "fence_panel",
)
fence_post_me = decimate_to_target(
    join_objects_to_single_mesh([f_post_src], "proto_fence_post", recenter_xy=True, ground_z=True),
    600,
    "fence_post",
)
remove_objects(fence_objs)

def build_fence_run(x0, z0, x1, z1, tag):
    dx, dz = x1 - x0, z1 - z0
    length = math.hypot(dx, dz)
    count = max(1, int(round(length / 1.95)))
    yaw = math.atan2(-dz, dx)
    for i in range(count):
        t0 = i / count
        t1 = (i + 1) / count
        mx = x0 + dx * 0.5 * (t0 + t1)
        mz = z0 + dz * 0.5 * (t0 + t1)
        px = x0 + dx * t0
        pz = z0 + dz * t0
        place_instance(f"fence_p_{tag}_{i}", fence_panel_me, mx, Y_APRON, mz, yaw=yaw, col=outpost_col)
        place_instance(f"fence_post_{tag}_{i}", fence_post_me, px, Y_APRON, pz, yaw=yaw, col=outpost_col)
    place_instance(f"fence_post_{tag}_end", fence_post_me, x1, Y_APRON, z1, yaw=yaw, col=outpost_col)

# Enclose North, East, West, and South flanks leaving a 9.5m open vehicle gate at x in [-9.2, 0.8]
build_fence_run(-14.8, -12.8, 14.4, -12.8, "north")
build_fence_run(14.4, -12.8, 14.4, 9.8, "east")
build_fence_run(-14.8, 9.8, -14.8, -12.8, "west")
build_fence_run(1.2, 9.8, 14.4, 9.8, "south_e")
build_fence_run(-14.8, 9.8, -9.2, 9.8, "south_w")

# Weathered concrete Jersey barriers flanking the open road entrance!
for bi, (bm_use, bx, bz, yaw_d) in enumerate([
    (barrier1_me, -9.4, 10.6, 12),
    (barrier2_me, -11.2, 10.8, 4),
    (barrier1_me, 1.4, 10.5, -14),
    (barrier2_me, 3.2, 10.7, -4),
    (barrier1_me, -9.2, 13.4, 72),
]):
    place_instance(f"gate_barrier_{bi}", bm_use, bx, sample_terrain_y(bx, bz) - 0.02, bz, yaw=math.radians(yaw_d), col=outpost_col)

# --- 2I. Utility Power Poles (`modular_electricity_poles`) + Sagged Catenary Cables ---
pole_objs = import_gltf_objects("modular_electricity_poles")
preset3_objs = [o for o in pole_objs if o.name.startswith("preset_03_")]
preset2_objs = [o for o in pole_objs if o.name.startswith("preset_02_")]
pole_tx_me = decimate_to_target(
    join_objects_to_single_mesh(preset3_objs, "proto_utility_pole_tx", recenter_xy=True, ground_z=True),
    7500,
    "utility_pole_tx",
)
pole_line_me = decimate_to_target(
    join_objects_to_single_mesh(preset2_objs, "proto_utility_pole_line", recenter_xy=True, ground_z=True),
    5500,
    "utility_pole_line",
)
remove_objects(pole_objs)

pole_tops = []
for ps in CFG["utilityPoles"]:
    py = sample_terrain_y(ps["x"], ps["z"]) - 0.12
    me_use = pole_tx_me if ps["preset"] == "preset_03" else pole_line_me
    yaw_r = math.radians(ps["yawDeg"])
    place_instance(ps["id"], me_use, ps["x"], py, ps["z"], yaw=yaw_r, scale=1.18, col=outpost_col)
    # Crossarm height ~ 5.65 * 1.18 = 6.65m above base
    pole_tops.append((ps["x"], py + 6.65, ps["z"], yaw_r))

# String twin drooping power lines along the road poles + service drop from transformer pole to station roof (merged into 1 mesh!)
cable_objs = []
for i in range(len(pole_tops) - 1):
    a = pole_tops[i]
    b = pole_tops[i + 1]
    for off in (-0.42, 0.42):
        p0 = (a[0] + math.cos(a[3]) * off, a[1], a[2] - math.sin(a[3]) * off)
        p1 = (b[0] + math.cos(b[3]) * off, b[1], b[2] - math.sin(b[3]) * off)
        cable_objs.append(make_catenary_cable(f"power_line_{i}_{off}", p0, p1, sag=0.85, radius=0.022, mat=mat_cable_black, segs=14))

# Service drops from transformer pole cleanly to station roof weatherhead & watchtower roof eave (never touching railings!)
tx_p = pole_tops[0]
cable_objs.append(make_catenary_cable("service_drop_station", (tx_p[0], tx_p[1] - 0.6, tx_p[2]), (-2.0, ROOF_Y + 0.5, -2.8), sag=0.85, radius=0.022, mat=mat_cable_black, segs=14))
cable_objs.append(make_catenary_cable("service_drop_tower", (tx_p[0], tx_p[1] - 0.9, tx_p[2]), (TX - 1.55, CAB_Y + 2.75, TZ + 1.55), sag=0.75, radius=0.020, mat=mat_cable_black, segs=14))
merge_world_objects_in_place(cable_objs, "outpost_power_cables", outpost_col)


# ===========================================================================
# 3. BUILD PHOTOGRAMMETRY CONIFERS, SHRUBS, CLIFFS, BOULDERS & DEADWOOD
# ===========================================================================
print("[assemble-frontier] 3/5 Optimizing photogrammetry conifers (Tier-1 compact), cliffs, boulders & shrubs...")
nature_col = bpy.data.collections.new("Nature")
root_col.children.link(nature_col)

# 3A. 3 Iconic Alpine Fir Prototypes (split into _trunk & _canopy for lockstep 6x6 Impostors!)
TREE_PROTOS = {}  # proto_name -> (trunk_me, canopy_me)
IMPOSTOR_SPECIES = []

fir_tall_objs = import_gltf_objects("fir_tree_01")
fir_tall_map = {o.name: o for o in fir_tall_objs}
for pkey, obj_name, tgt_tris, s_scale, trk_ratio in [
    ("fir_tall_a", "fir_tree_01_a_LOD0", 70000, 2.95, 0.15),
    ("fir_tall_c", "fir_tree_01_c_LOD0", 74000, 2.60, 0.20),
]:
    t_me, c_me = split_and_optimize_conifer(
        fir_tall_map[obj_name],
        pkey,
        tgt_tris,
        s_scale,
        trk_ratio,
        TEX_OVERRIDES["firTallTwigRgba"],
    )
    TREE_PROTOS[pkey] = (t_me, c_me)
    IMPOSTOR_SPECIES.append((pkey, t_me, c_me, TEX_OVERRIDES["firTallTwigRgba"]))
remove_objects(fir_tall_objs)

fir_mid_objs = import_gltf_objects("fir_sapling_medium")
fir_mid_map = {o.name: o for o in fir_mid_objs}
for pkey, obj_name, tgt_tris, s_scale, trk_ratio in [
    ("fir_mid_a", "fir_sapling_medium_a_LOD0", 48000, 2.45, 0.45),
]:
    t_me, c_me = split_and_optimize_conifer(
        fir_mid_map[obj_name],
        pkey,
        tgt_tris,
        s_scale,
        trk_ratio,
        TEX_OVERRIDES["firMidTwigRgba"],
    )
    TREE_PROTOS[pkey] = (t_me, c_me)
    IMPOSTOR_SPECIES.append((pkey, t_me, c_me, TEX_OVERRIDES["firMidTwigRgba"]))
remove_objects(fir_mid_objs)

# 3B. 2 Woodland Shrub Prototypes (`shrub_02_a/c`, silhouette-preserved compact foliage!)
shrub_objs = import_gltf_objects("shrub_02")
for m in bpy.data.materials:
    if "shrub_02" in m.name.lower():
        replace_material_diffuse_with_rgba(m, TEX_OVERRIDES["shrub02Rgba"], double_sided=True)
SHRUB_PROTOS = {}
for o in shrub_objs:
    if o.name not in ("shrub_02_a", "shrub_02_c"):
        continue
    me, _, _ = bake_world_transform_into_mesh(o, recenter_xy=True, ground_z=True)
    me = decimate_to_target(me, 4500, o.name)
    me.name = f"proto_{o.name}"
    SHRUB_PROTOS[o.name] = me
remove_objects(shrub_objs)

# 3C. Photogrammetry Cliffs & 4 Iconic Mossy Boulders
cliff_objs = import_gltf_objects("coastal_cliff_02")
cliff_me = join_objects_to_single_mesh(cliff_objs, "proto_coastal_cliff_02", True, True)
cliff_me = decimate_to_target(cliff_me, 12000, "coastal_cliff_02", use_weld=True)
remove_objects(cliff_objs)

rface_objs = import_gltf_objects("rock_face_01")
rface_me = join_objects_to_single_mesh(rface_objs, "proto_rock_face_01", True, True)
rface_me = decimate_to_target(rface_me, 6000, "rock_face_01", use_weld=True)
remove_objects(rface_objs)

CLIFF_PROTOS = {"coastal_cliff_02": cliff_me, "rock_face_01": rface_me}

BOULDER_PROTOS = {}
rm1_objs = import_gltf_objects("rock_moss_set_01")
rm1_sorted = sorted(rm1_objs, key=lambda o: o.name)
for idx_r, key_s in [(0, "a"), (1, "b"), (3, "d")]:
    if idx_r < len(rm1_sorted):
        me, _, _ = bake_world_transform_into_mesh(rm1_sorted[idx_r], True, True)
        me = decimate_to_target(me, 4500, f"rock_moss_01_{key_s}")
        me.name = f"proto_rock_moss_01_{key_s}"
        BOULDER_PROTOS[f"rock_moss_01_{key_s}"] = me
remove_objects(rm1_objs)

b01_objs = import_gltf_objects("boulder_01")
b01_me = join_objects_to_single_mesh(b01_objs, "proto_boulder_01", True, True)
b01_me = decimate_to_target(b01_me, 4500, "boulder_01", use_weld=True)
remove_objects(b01_objs)
BOULDER_PROTOS["boulder_01"] = b01_me

# 3D. Deadwood Props (`dead_tree_trunk`, `tree_stump_01`, `root_cluster_01`)
DEADWOOD_PROTOS = {
    "dead_tree_trunk": load_single_prop_proto("dead_tree_trunk", "dead_tree_trunk", max_tris=5000),
    "tree_stump_01": load_single_prop_proto("tree_stump_01", "tree_stump_01", max_tris=4000),
    "root_cluster_01": load_single_prop_proto("root_cluster_01", "root_cluster_01", max_tris=6000),
}

# --- Instantiate All Nature Scatter Placements (100% Shared Mesh Datablocks!) ---
SCATTER = CFG["scatter"]
for i, pl in enumerate(SCATTER["cliffs"]):
    place_instance(f"cliff_{i}", CLIFF_PROTOS[pl["proto"]], pl["x"], pl["y"], pl["z"], pl["yaw"], pl["pitch"], pl["roll"], pl["scale"], col=nature_col)

for i, pl in enumerate(SCATTER["trees"]):
    t_me, c_me = TREE_PROTOS[pl["proto"]]
    place_instance(f"tree_trk_{i}", t_me, pl["x"], pl["y"], pl["z"], pl["yaw"], pl["pitch"], pl["roll"], pl["scale"], col=nature_col)
    place_instance(f"tree_cnp_{i}", c_me, pl["x"], pl["y"], pl["z"], pl["yaw"], pl["pitch"], pl["roll"], pl["scale"], col=nature_col)

for i, pl in enumerate(SCATTER["shrubs"]):
    place_instance(f"shrub_{i}", SHRUB_PROTOS[pl["proto"]], pl["x"], pl["y"], pl["z"], pl["yaw"], pl["pitch"], pl["roll"], pl["scale"], col=nature_col)

for i, pl in enumerate(SCATTER["boulders"]):
    place_instance(f"boulder_{i}", BOULDER_PROTOS[pl["proto"]], pl["x"], pl["y"], pl["z"], pl["yaw"], pl["pitch"], pl["roll"], pl["scale"], col=nature_col)

for i, pl in enumerate(SCATTER["deadwood"]):
    place_instance(f"deadwood_{i}", DEADWOOD_PROTOS[pl["proto"]], pl["x"], pl["y"], pl["z"], pl["yaw"], pl["pitch"], pl["roll"], pl["scale"], col=nature_col)


# ===========================================================================
# 4. EXPORT STAGE-C IMPOSTOR PROTOTYPE GEOMETRY + STAGE-D 3D GROUNDCOVER MESHES
# ===========================================================================
print("[assemble-frontier] 4/5 Exporting Impostor source binaries & Channel-B 3D PBR GroundCover meshes...")

# 4A. Impostor sources (6 conifer species -> trunk + canopy Y-Up arrays + diffuse/normal/rgba file paths)
imp_packer = BinaryPacker()
imp_items = []
for layer_idx, (pkey, t_me, c_me, twig_rgba_path) in enumerate(IMPOSTOR_SPECIES):
    submeshes = []
    # Find trunk diffuse & normal from its first non-twig material
    trk_mat = t_me.materials[0] if len(t_me.materials) > 0 else None
    is_tall = pkey.startswith("fir_tall")
    trk_tex_dir = os.path.join(os.path.dirname(MANIFEST["models"]["fir_tree_01" if is_tall else "fir_sapling_medium"]["gltfPath"]), "textures")
    trk_diff = os.path.join(trk_tex_dir, "fir_tree_01_bark_diff_2k.jpg" if is_tall else "fir_sapling_medium_branches_diff_1k.jpg")
    trk_norm = os.path.join(trk_tex_dir, "fir_tree_01_bark_nor_gl_2k.jpg" if is_tall else "fir_sapling_medium_branches_nor_gl_1k.jpg")
    cnp_norm = os.path.join(trk_tex_dir, "fir_tree_01_twig_nor_gl_2k.jpg" if is_tall else "fir_sapling_medium_twigs_nor_gl_1k.jpg")

    for sub_me, is_fol, alb_p, nrm_p in [
        (t_me, False, trk_diff, trk_norm),
        (c_me, True, twig_rgba_path, cnp_norm),
    ]:
        pos, nrm, uv, idx = extract_mesh_yup_arrays(sub_me, flip_uv_v=True)
        po, pb = imp_packer.append(pos.tobytes())
        no, nb = imp_packer.append(nrm.tobytes())
        uo, ub = imp_packer.append(uv.tobytes())
        io, ib = imp_packer.append(idx.tobytes())
        submeshes.append({
            "name": sub_me.name,
            "isFoliage": is_fol,
            "albedoPath": alb_p,
            "normalPath": nrm_p,
            "posOff": po, "posBytes": pb,
            "normOff": no, "normBytes": nb,
            "uvOff": uo, "uvBytes": ub,
            "idxOff": io, "idxBytes": ib,
        })
    imp_items.append({
        "layerIndex": layer_idx,
        "name": pkey,
        "trunkMeshName": t_me.name,
        "canopyMeshName": c_me.name,
        "alphaCutoff": 0.34,
        "submeshes": submeshes,
    })

imp_packer.write(CFG["impostorBinOut"])
with open(CFG["impostorJsonOut"], "w", encoding="utf-8") as f:
    json.dump({"impostors": imp_items}, f, indent=2)

# 4B. Channel-B 3D PBR GroundCover Meshes (8 real Poly Haven photogrammetry understory meshes!)
gc_packer = BinaryPacker()
gc_meshes_meta = []

def pack_gc_mesh(key, me, diff_path, alpha_path, norm_path, alpha_cutoff, scale_norm=1.0):
    if scale_norm != 1.0:
        me.transform(Matrix.Scale(scale_norm, 4))
        me.update()
    pos, nrm, uv, idx = extract_mesh_yup_arrays(me, flip_uv_v=True)
    po, pb = gc_packer.append(pos.tobytes())
    no, nb = gc_packer.append(nrm.tobytes())
    uo, ub = gc_packer.append(uv.tobytes())
    io, ib = gc_packer.append(idx.tobytes())
    gc_meshes_meta.append({
        "key": key,
        "name": key,
        "diffPath": diff_path,
        "alphaPath": alpha_path,
        "normalPath": norm_path,
        "alphaCutoff": alpha_cutoff,
        "vertexCount": int(len(pos)),
        "indexCount": int(len(idx)),
        "posOff": po, "posBytes": pb,
        "normOff": no, "normBytes": nb,
        "uvOff": uo, "uvBytes": ub,
        "idxOff": io, "idxBytes": ib,
    })

def model_tex_dir(mid):
    return os.path.join(os.path.dirname(MANIFEST["models"][mid]["gltfPath"]), "textures")

# 1-3: Sword Ferns (`fern_02_b`, `fern_02_c`, `fern_02_a`)
fern_objs = import_gltf_objects("fern_02")
fern_map = {o.name: o for o in fern_objs}
f_dir = model_tex_dir("fern_02")
f_diff = os.path.join(f_dir, "fern_02_diff_1k.jpg")
f_alpha = MANIFEST["models"]["fern_02"]["alphaMaps"].get("alpha")
f_norm = os.path.join(f_dir, "fern_02_nor_gl_1k.jpg")
for fkey, oname in [("fern_b", "fern_02_b"), ("fern_c", "fern_02_c"), ("fern_a", "fern_02_a")]:
    me, _, _ = bake_world_transform_into_mesh(fern_map[oname], True, True)
    pack_gc_mesh(fkey, me, f_diff, f_alpha, f_norm, 0.30)
remove_objects(fern_objs)

# 4-5: 3D Meadow Grass Clumps (`grass_medium_01_mid_a_LOD0`, `grass_medium_01_tall_a_LOD0`)
grass_objs = import_gltf_objects("grass_medium_01")
grass_map = {o.name: o for o in grass_objs}
g_dir = model_tex_dir("grass_medium_01")
g_diff = os.path.join(g_dir, "grass_medium_01_diff_1k.jpg")
g_alpha = MANIFEST["models"]["grass_medium_01"]["alphaMaps"].get("alpha")
g_norm = os.path.join(g_dir, "grass_medium_01_nor_gl_1k.jpg")
for gkey, oname in [("grass_tuft_mid", "grass_medium_01_mid_a_LOD0"), ("grass_tuft_tall", "grass_medium_01_tall_a_LOD0")]:
    me, _, _ = bake_world_transform_into_mesh(grass_map[oname], True, True)
    pack_gc_mesh(gkey, me, g_diff, g_alpha, g_norm, 0.32)
remove_objects(grass_objs)

# 6: Moss Carpet Patch (`moss_01` merged 6 tufts into a rich 0.30m patch!)
moss_objs = import_gltf_objects("moss_01")
m_dir = model_tex_dir("moss_01")
m_diff = os.path.join(m_dir, "moss_01_diff_1k.jpg")
m_alpha = MANIFEST["models"]["moss_01"]["alphaMaps"].get("alpha")
m_norm = os.path.join(m_dir, "moss_01_nor_gl_1k.jpg")
moss_me = join_objects_to_single_mesh(moss_objs[:8], "gc_moss_patch", True, True, scale_factor=2.4)
pack_gc_mesh("moss_patch", moss_me, m_diff, m_alpha, m_norm, 0.30)
bpy.data.meshes.remove(moss_me)
remove_objects(moss_objs)

# 7: Dry Conifer Branches (`dry_branches_medium_01_a`, decimated to ~1800 tris)
br_objs = import_gltf_objects("dry_branches_medium_01")
br_dir = model_tex_dir("dry_branches_medium_01")
br_me = join_objects_to_single_mesh([br_objs[0]], "gc_dry_branch", True, True)
br_me = decimate_mesh_data(br_me, 0.30, "gc_dry_branch")
pack_gc_mesh(
    "dry_branch",
    br_me,
    os.path.join(br_dir, "dry_branches_medium_01_diff_1k.jpg"),
    None,
    os.path.join(br_dir, "dry_branches_medium_01_nor_gl_1k.jpg"),
    0.0,
)
bpy.data.meshes.remove(br_me)
remove_objects(br_objs)

# 8: Fallen Pine Bark Debris (`bark_debris_01_a`, decimated to ~1200 tris)
bk_objs = import_gltf_objects("bark_debris_01")
bk_dir = model_tex_dir("bark_debris_01")
bk_me = join_objects_to_single_mesh([bk_objs[0]], "gc_bark_debris", True, True)
bk_me = decimate_mesh_data(bk_me, 0.035, "gc_bark_debris")
pack_gc_mesh(
    "bark_debris",
    bk_me,
    os.path.join(bk_dir, "bark_debris_01_diff_1k.jpg"),
    None,
    os.path.join(bk_dir, "bark_debris_01_nor_gl_1k.jpg"),
    0.0,
)
bpy.data.meshes.remove(bk_me)
remove_objects(bk_objs)

gc_packer.write(CFG["gcBinOut"])
with open(CFG["gcJsonOut"], "w", encoding="utf-8") as f:
    json.dump({"meshes": gc_meshes_meta}, f, indent=2)


# ===========================================================================
# 5. EXPORT INSTANCED GLB + ASSEMBLY METADATA
# ===========================================================================
print("[assemble-frontier] 5/5 Exporting instanced frontier-scene.glb (export_yup=True, export_tangents=True)...")
# Purge orphan temporary meshes/materials before export
bpy.ops.outliner.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)

bpy.ops.export_scene.gltf(
    filepath=CFG["glbOut"],
    export_format="GLB",
    export_yup=True,
    export_texcoords=True,
    export_normals=True,
    export_tangents=True,
    export_materials="EXPORT",
    export_image_format="AUTO",
    export_apply=False,
    export_animations=False,
    export_lights=False,
)

total_objects = sum(1 for o in bpy.data.objects if o.type == "MESH")
unique_meshes = len(bpy.data.meshes)
unique_tris = sum(len(m.polygons) for m in bpy.data.meshes)

assembly_meta = {
    "lightAnchors": LIGHT_ANCHORS,
    "impostorSpeciesNames": [s[0] for s in IMPOSTOR_SPECIES],
    "stats": {
        "meshObjects": total_objects,
        "uniqueMeshes": unique_meshes,
        "uniqueTriangles": unique_tris,
        "trees": len(SCATTER["trees"]),
        "shrubs": len(SCATTER["shrubs"]),
        "boulders": len(SCATTER["boulders"]),
        "cliffs": len(SCATTER["cliffs"]),
        "deadwood": len(SCATTER["deadwood"]),
        "buildSeconds": round(time.time() - t_start, 2),
    },
}
with open(CFG["assemblyMetaOut"], "w", encoding="utf-8") as f:
    json.dump(assembly_meta, f, indent=2)

print(
    f"[assemble-frontier] DONE in {time.time() - t_start:.1f}s -> {CFG['glbOut']} "
    f"({total_objects} placements, {unique_meshes} unique meshes, {unique_tris:,} unique tris)"
)
