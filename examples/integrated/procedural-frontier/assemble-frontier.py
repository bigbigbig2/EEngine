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
import re
import struct
import sys
import time
import bmesh
import bpy
import numpy as np
from mathutils import Euler, Matrix, Vector

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
from build_pure_scan_zones import build_pure_photogrammetry_zones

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
# Official NVIDIA ORCA SpeedTree v2 Importer (Preserves Custom Bent Normals!)
# ---------------------------------------------------------------------------
SPEEDTREE_TEX_MANIFEST = None
if CFG.get("speedtreeTexManifest") and os.path.exists(CFG["speedtreeTexManifest"]):
    with open(CFG["speedtreeTexManifest"], "r", encoding="utf-8") as _f:
        SPEEDTREE_TEX_MANIFEST = json.load(_f)

# Single source of truth for per-material SpeedTree visual metadata (shared with Impostor exporter!)
MAT_EXPORT_META = {}


def _build_filtered_mesh_from_triangles(src_me, name, keep_tri_mask, new_materials, old_to_new_mat):
    """
    Creates a clean triangulated Blender mesh containing only triangles where `keep_tri_mask` is True,
    preserving 100% of SpeedTree's original custom bent vertex/loop normals, UVs, and material slots.
    """
    src_me.calc_loop_triangles()
    n_tris_all = len(src_me.loop_triangles)
    tri_idx_keep = np.nonzero(keep_tri_mask)[0]
    n_k = len(tri_idx_keep)
    assert n_k > 0, f"Zero triangles kept for {name}"

    all_tri_loops = np.empty(n_tris_all * 3, dtype=np.int32)
    src_me.loop_triangles.foreach_get("loops", all_tri_loops)
    all_tri_loops = all_tri_loops.reshape((n_tris_all, 3))
    kept_loops = all_tri_loops[tri_idx_keep].ravel()  # (n_k * 3,)

    all_tri_mats = np.empty(n_tris_all, dtype=np.int32)
    src_me.loop_triangles.foreach_get("material_index", all_tri_mats)
    kept_old_mats = all_tri_mats[tri_idx_keep]
    kept_new_mats = np.array([old_to_new_mat[int(m)] for m in kept_old_mats], dtype=np.int32)

    all_l_verts = np.empty(len(src_me.loops), dtype=np.int32)
    src_me.loops.foreach_get("vertex_index", all_l_verts)
    kept_v_old = all_l_verts[kept_loops]

    used_v, remap = np.unique(kept_v_old, return_inverse=True)

    all_v_co = np.empty(len(src_me.vertices) * 3, dtype=np.float32)
    src_me.vertices.foreach_get("co", all_v_co)
    all_v_co = all_v_co.reshape((-1, 3))
    new_pts = all_v_co[used_v]

    all_l_nrm = np.empty(len(src_me.loops) * 3, dtype=np.float32)
    src_me.loops.foreach_get("normal", all_l_nrm)
    all_l_nrm = all_l_nrm.reshape((-1, 3))
    kept_nrms = all_l_nrm[kept_loops]

    uv_layer = src_me.uv_layers.active
    kept_uvs = None
    if uv_layer is not None:
        all_uv = np.empty(len(src_me.loops) * 2, dtype=np.float32)
        uv_layer.data.foreach_get("uv", all_uv)
        all_uv = all_uv.reshape((-1, 2))
        kept_uvs = all_uv[kept_loops]

    out_me = bpy.data.meshes.new(name)
    out_me.vertices.add(len(new_pts))
    out_me.vertices.foreach_set("co", new_pts.ravel())
    out_me.loops.add(n_k * 3)
    out_me.loops.foreach_set("vertex_index", remap.astype(np.int32))
    out_me.polygons.add(n_k)
    out_me.polygons.foreach_set("loop_start", np.arange(0, n_k * 3, 3, dtype=np.int32))
    out_me.polygons.foreach_set("loop_total", np.full(n_k, 3, dtype=np.int32))
    out_me.polygons.foreach_set("material_index", kept_new_mats)
    out_me.polygons.foreach_set("use_smooth", np.ones(n_k, dtype=bool))

    if kept_uvs is not None:
        out_uv = out_me.uv_layers.new(name="UVMap")
        out_uv.data.foreach_set("uv", kept_uvs.ravel())

    for m in new_materials:
        out_me.materials.append(m)

    out_me.update()
    try:
        # Preserve SpeedTree's exact bent crown vertex/loop normals!
        nrm_len = np.linalg.norm(kept_nrms, axis=1, keepdims=True)
        unit_nrms = np.where(nrm_len > 1e-5, kept_nrms / np.maximum(1e-5, nrm_len), np.array([0.0, 0.0, 1.0], dtype=np.float32))
        out_me.normals_split_custom_set(unit_nrms.tolist())
    except Exception as exc:
        print(f"  [warn] normals_split_custom_set skipped on {name}: {exc}")
    return out_me


def _import_speedtree_fbx_baked(fbx_path, target_height_m, center_mode="trunk_base", sink_m=0.14):
    """Imports a SpeedTree FBX, bakes transforms, normalizes height to `target_height_m`, and grounds minZ."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.fbx(filepath=fbx_path)
    new_objs = [o for o in bpy.data.objects if o not in before]
    mesh_objs = [o for o in new_objs if o.type == "MESH"]
    assert len(mesh_objs) > 0, f"No mesh found in SpeedTree FBX: {fbx_path}"
    obj = mesh_objs[0]

    # Bake matrix_world into mesh copy (preserving custom normals cleanly via matrix transform)
    me = obj.data.copy()
    me.transform(obj.matrix_world)

    n_verts = len(me.vertices)
    co = np.empty(n_verts * 3, dtype=np.float32)
    me.vertices.foreach_get("co", co)
    pts = co.reshape((n_verts, 3))
    mn = pts.min(axis=0)
    mx = pts.max(axis=0)
    raw_h = max(1e-4, float(mx[2] - mn[2]))
    scale = float(target_height_m) / raw_h

    if center_mode == "trunk_base":
        z_cut = mn[2] + raw_h * 0.14
        low_pts = pts[pts[:, 2] <= z_cut]
        if len(low_pts) >= 4:
            cx = float(0.5 * (low_pts[:, 0].min() + low_pts[:, 0].max()))
            cy = float(0.5 * (low_pts[:, 1].min() + low_pts[:, 1].max()))
        else:
            cx = float(0.5 * (mn[0] + mx[0]))
            cy = float(0.5 * (mn[1] + mx[1]))
    else:
        cx = float(0.5 * (mn[0] + mx[0]))
        cy = float(0.5 * (mn[1] + mx[1]))

    # Ground minZ = -sink_m (root flare sits cleanly into sloped terrain) and uniformly scale to real-world meters
    pts[:, 0] = (pts[:, 0] - cx) * scale
    pts[:, 1] = (pts[:, 1] - cy) * scale
    pts[:, 2] = (pts[:, 2] - mn[2]) * scale - float(sink_m)
    me.vertices.foreach_set("co", pts.ravel())
    me.update()

    remove_objects(new_objs)
    return me, scale


def load_speedtree_tree_proto(
    sp_key,
    proto_name,
    target_height_m,
    leaf_tint=(0.84, 0.90, 0.82),
    bark_tint=(0.64, 0.61, 0.56),
    leaf_roughness=0.58,
    alpha_cutoff=0.34,
    sss_color=(0.30, 0.56, 0.12),
    sss_weight=0.44,
    sink_m=0.36,
):
    """
    Loads an official NVIDIA ORCA SpeedTree HighPoly FBX, binds converted OpenGL PBR textures,
    and splits cleanly into `<proto_name>_trunk` (opaque bark/caps) + `<proto_name>_canopy`
    (alpha-tested leaves/cards) sharing exact (0,0,0) origin & 100% preserved SpeedTree normals.
    """
    t0 = time.time()
    assert SPEEDTREE_TEX_MANIFEST is not None, "Missing speedtreeTexManifest in blender-config.json"
    sp_info = SPEEDTREE_TEX_MANIFEST["species"][sp_key]
    me, applied_scale = _import_speedtree_fbx_baked(sp_info["fbx"], target_height_m, center_mode="trunk_base", sink_m=sink_m)

    # Wire clean uniquely-named PBR materials from converted SpeedTree PNGs
    slot_is_masked = []
    slot_new_mats = []
    for old_m in me.materials:
        raw_name = re.sub(r"\.\d+$", "", old_m.name) if old_m else "Unknown"
        m_info = sp_info["materials"].get(raw_name)
        assert m_info is not None, f"Material '{raw_name}' not found in speedtree manifest for {sp_key}"
        is_masked = bool(m_info["masked"])
        unique_mat_name = f"st_{sp_key}_{raw_name}"
        rough = float(leaf_roughness) if is_masked else 0.88
        tint_rgba = (
            (leaf_tint[0], leaf_tint[1], leaf_tint[2], 1.0)
            if is_masked
            else (bark_tint[0], bark_tint[1], bark_tint[2], 1.0)
        )
        mat = make_pbr_material(
            unique_mat_name,
            diffuse_path=m_info["albedo"],
            normal_path=m_info["normal"],
            arm_path=m_info["orm"],
            base_color=tint_rgba,
            roughness=rough,
            metallic=0.0,
            use_alpha=is_masked,
            double_sided=is_masked,
        )
        if is_masked:
            try:
                mat.blend_method = "CLIP"
                mat.alpha_threshold = float(alpha_cutoff)
            except Exception:
                pass
        MAT_EXPORT_META[unique_mat_name] = {
            "isFoliage": is_masked,
            "albedoPath": m_info["albedo"],
            "normalPath": m_info["normal"],
            "ormPath": m_info.get("orm"),
            "baseColorFactor": list(tint_rgba),
            "roughness": rough,
            "alphaCutoff": float(alpha_cutoff) if is_masked else 0.0,
            "sssColor": list(sss_color),
            "sssWeight": float(sss_weight) if is_masked else 0.0,
        }
        slot_is_masked.append(is_masked)
        slot_new_mats.append(mat)

    me.calc_loop_triangles()
    n_tris = len(me.loop_triangles)
    tri_mats = np.empty(n_tris, dtype=np.int32)
    me.loop_triangles.foreach_get("material_index", tri_mats)

    masked_slots = {i for i, flag in enumerate(slot_is_masked) if flag}
    opaque_slots = {i for i, flag in enumerate(slot_is_masked) if not flag}

    trunk_mats = []
    trunk_remap = {}
    for i in sorted(opaque_slots):
        if np.any(tri_mats == i):
            trunk_remap[i] = len(trunk_mats)
            trunk_mats.append(slot_new_mats[i])
    canopy_mats = []
    canopy_remap = {}
    for i in sorted(masked_slots):
        if np.any(tri_mats == i):
            canopy_remap[i] = len(canopy_mats)
            canopy_mats.append(slot_new_mats[i])

    trunk_mask = np.isin(tri_mats, list(trunk_remap.keys()))
    canopy_mask = np.isin(tri_mats, list(canopy_remap.keys()))

    trunk_me = _build_filtered_mesh_from_triangles(me, f"{proto_name}_trunk", trunk_mask, trunk_mats, trunk_remap)
    canopy_me = _build_filtered_mesh_from_triangles(me, f"{proto_name}_canopy", canopy_mask, canopy_mats, canopy_remap)
    bpy.data.meshes.remove(me)

    print(
        f"  [speedtree] {proto_name} (scale={applied_scale:.2f}x -> H={target_height_m:.1f}m): "
        f"trunk={len(trunk_me.polygons):,} tris ({len(trunk_mats)} mats), "
        f"canopy={len(canopy_me.polygons):,} tris ({len(canopy_mats)} mats) in {time.time() - t0:.2f}s"
    )
    return trunk_me, canopy_me


def split_and_optimize_conifer(
    obj,
    proto_name,
    model_id,
    target_height_m,
    target_canopy_tris,
    sprig_scale,
    trunk_max_tris,
    twig_rgba_path,
    twig_tint=(0.48, 0.60, 0.44),
    bark_tint=(0.66, 0.60, 0.54),
    alpha_cutoff=0.34,
    sss_color=(0.20, 0.42, 0.10),
    sss_weight=0.36,
    sink_m=0.52,
):
    """
    Island-preserving photogrammetry conifer optimizer for Poly Haven `fir_tree_01` / `pine_tree_01`:
      - Normalizes real-world height to `target_height_m` & centers trunk at (0,0), minZ = -sink_m.
      - `<proto_name>_trunk`: decimated opaque woody trunk/branches with unified dark bark PBR material.
      - `<proto_name>_canopy`: vectorized numpy union-find island-thinned 3D curved needle sprigs scaled
        around each sprig's own centroid by `sprig_scale` so crowns stay dense & crisp at ~36K tris!
      - Registers exact albedo, normal & ORM texture paths into `MAT_EXPORT_META` for 1:1 Impostor parity!
    """
    t0 = time.time()
    me = obj.data.copy()
    me.transform(obj.matrix_world)

    n_verts = len(me.vertices)
    co = np.empty(n_verts * 3, dtype=np.float32)
    me.vertices.foreach_get("co", co)
    pts = co.reshape((n_verts, 3))

    twig_mat_indices = {i for i, m in enumerate(me.materials) if m and "twig" in m.name.lower()}
    assert len(twig_mat_indices) > 0, f"No twig material found in {proto_name}"

    mn = pts.min(axis=0)
    mx = pts.max(axis=0)
    raw_h = max(1e-4, float(mx[2] - mn[2]))
    scale_h = float(target_height_m) / raw_h
    z_cut = mn[2] + raw_h * 0.14
    low_pts = pts[pts[:, 2] <= z_cut]
    if len(low_pts) >= 4:
        cx = float(0.5 * (low_pts[:, 0].min() + low_pts[:, 0].max()))
        cy = float(0.5 * (low_pts[:, 1].min() + low_pts[:, 1].max()))
    else:
        cx = float(0.5 * (mn[0] + mx[0]))
        cy = float(0.5 * (mn[1] + mx[1]))

    pts[:, 0] = (pts[:, 0] - cx) * scale_h
    pts[:, 1] = (pts[:, 1] - cy) * scale_h
    pts[:, 2] = (pts[:, 2] - mn[2]) * scale_h - float(sink_m)
    me.vertices.foreach_set("co", pts.ravel())
    me.update()

    tex_dir = os.path.join(os.path.dirname(MANIFEST["models"][model_id]["gltfPath"]), "textures")
    bark_diff = os.path.join(tex_dir, f"{model_id}_bark_diff_2k.jpg")
    bark_norm = os.path.join(tex_dir, f"{model_id}_bark_nor_gl_2k.jpg")
    bark_arm = os.path.join(tex_dir, f"{model_id}_bark_arm_2k.jpg")
    twig_norm = os.path.join(tex_dir, f"{model_id}_twig_nor_gl_2k.jpg")
    twig_arm = os.path.join(tex_dir, f"{model_id}_twig_arm_2k.jpg")

    bark_mat_name = f"{proto_name}_bark"
    twig_mat_name = f"{proto_name}_twig"
    bark_rgba = (bark_tint[0], bark_tint[1], bark_tint[2], 1.0)
    twig_rgba = (twig_tint[0], twig_tint[1], twig_tint[2], 1.0)
    bark_mat = make_pbr_material(
        bark_mat_name,
        diffuse_path=bark_diff,
        normal_path=bark_norm,
        arm_path=bark_arm,
        base_color=bark_rgba,
        roughness=0.90,
        metallic=0.0,
        use_alpha=False,
        double_sided=False,
    )
    twig_mat = make_pbr_material(
        twig_mat_name,
        diffuse_path=twig_rgba_path,
        normal_path=twig_norm,
        arm_path=twig_arm,
        base_color=twig_rgba,
        roughness=0.62,
        metallic=0.0,
        use_alpha=True,
        double_sided=True,
    )
    try:
        twig_mat.blend_method = "CLIP"
        twig_mat.alpha_threshold = float(alpha_cutoff)
    except Exception:
        pass

    MAT_EXPORT_META[bark_mat_name] = {
        "isFoliage": False,
        "albedoPath": bark_diff,
        "normalPath": bark_norm,
        "ormPath": bark_arm,
        "baseColorFactor": list(bark_rgba),
        "roughness": 0.90,
        "alphaCutoff": 0.0,
        "sssColor": [0.0, 0.0, 0.0],
        "sssWeight": 0.0,
    }
    MAT_EXPORT_META[twig_mat_name] = {
        "isFoliage": True,
        "albedoPath": twig_rgba_path,
        "normalPath": twig_norm,
        "ormPath": twig_arm,
        "baseColorFactor": list(twig_rgba),
        "roughness": 0.62,
        "alphaCutoff": float(alpha_cutoff),
        "sssColor": list(sss_color),
        "sssWeight": float(sss_weight),
    }

    n_polys = len(me.polygons)
    poly_mats = np.empty(n_polys, dtype=np.int32)
    me.polygons.foreach_get("material_index", poly_mats)
    is_twig_poly = np.isin(poly_mats, list(twig_mat_indices))

    # --- Extract & decimate Trunk mesh ---
    bm_trunk = bmesh.new()
    bm_trunk.from_mesh(me)
    del_faces = [f for f in bm_trunk.faces if f.material_index in twig_mat_indices]
    if del_faces:
        bmesh.ops.delete(bm_trunk, geom=del_faces, context="FACES")
    for f in bm_trunk.faces:
        f.material_index = 0
    trunk_me = bpy.data.meshes.new(f"{proto_name}_trunk")
    bm_trunk.to_mesh(trunk_me)
    bm_trunk.free()
    trunk_me.materials.append(bark_mat)
    trunk_me.update()
    if trunk_max_tris and len(trunk_me.polygons) > trunk_max_tris:
        trunk_me = decimate_to_target(trunk_me, trunk_max_tris, f"{proto_name}_trk")

    # --- Extract & Island-Thin Canopy mesh (numpy vectorized union-find over 3D sprig islands!) ---
    twig_poly_ids = np.nonzero(is_twig_poly)[0]
    n_twig_polys = len(twig_poly_ids)

    loop_starts = np.empty(n_polys, dtype=np.int32)
    loop_totals = np.empty(n_polys, dtype=np.int32)
    me.polygons.foreach_get("loop_start", loop_starts)
    me.polygons.foreach_get("loop_total", loop_totals)
    n_loops = len(me.loops)
    loop_verts = np.empty(n_loops, dtype=np.int32)
    me.loops.foreach_get("vertex_index", loop_verts)

    tw_starts = loop_starts[twig_poly_ids]
    tw_totals = loop_totals[twig_poly_ids]
    if np.all(tw_totals == 3):
        v0 = loop_verts[tw_starts]
        v1 = loop_verts[tw_starts + 1]
        v2 = loop_verts[tw_starts + 2]
        v_label = np.arange(n_verts, dtype=np.int32)
        for _ in range(10):
            mn_l = np.minimum(np.minimum(v_label[v0], v_label[v1]), v_label[v2])
            changed = False
            for vi in (v0, v1, v2):
                if np.any(mn_l < v_label[vi]):
                    np.minimum.at(v_label, vi, mn_l)
                    changed = True
            if not changed:
                break
        face_island = np.minimum(np.minimum(v_label[v0], v_label[v1]), v_label[v2])
    else:
        face_island = np.arange(n_twig_polys, dtype=np.int32)

    uniq_islands, inv_island = np.unique(face_island, return_inverse=True)
    n_islands = len(uniq_islands)
    keep_ratio = min(1.0, float(target_canopy_tris) / max(1.0, float(n_twig_polys)))
    if keep_ratio < 0.995:
        rng = np.random.default_rng(abs(hash(proto_name)) & 0xFFFFFFFF)
        keep_island = rng.random(n_islands) < keep_ratio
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

    uv_layer = me.uv_layers.active
    all_uvs = np.empty(n_loops * 2, dtype=np.float32)
    uv_layer.data.foreach_get("uv", all_uvs)
    all_uvs = all_uvs.reshape((n_loops, 2))
    k_uv0 = all_uvs[kept_starts]
    k_uv1 = all_uvs[kept_starts + 1]
    k_uv2 = all_uvs[kept_starts + 2]

    used_verts, remap = np.unique(np.concatenate([k_v0, k_v1, k_v2]), return_inverse=True)
    n_k = len(kept_poly_ids)
    new_v0 = remap[:n_k]
    new_v1 = remap[n_k : 2 * n_k]
    new_v2 = remap[2 * n_k :]
    new_pts = pts[used_verts].copy()

    # Scale each surviving curved 3D sprig island around its own centroid to maintain lush crown silhouette!
    if sprig_scale > 1.001:
        kept_islands = face_island[keep_twig_mask]
        u_isl, inv_k = np.unique(kept_islands, return_inverse=True)
        vert_isl = np.zeros(len(used_verts), dtype=np.int32)
        vert_isl[new_v0] = inv_k
        vert_isl[new_v1] = inv_k
        vert_isl[new_v2] = inv_k
        isl_sum = np.zeros((len(u_isl), 3), dtype=np.float64)
        isl_cnt = np.zeros(len(u_isl), dtype=np.float64)
        np.add.at(isl_sum, vert_isl, new_pts)
        np.add.at(isl_cnt, vert_isl, 1.0)
        isl_cen = (isl_sum / np.maximum(1.0, isl_cnt[:, None])).astype(np.float32)
        new_pts = isl_cen[vert_isl] + (new_pts - isl_cen[vert_isl]) * float(sprig_scale)

    canopy_me = bpy.data.meshes.new(f"{proto_name}_canopy")
    canopy_me.vertices.add(len(new_pts))
    canopy_me.vertices.foreach_set("co", new_pts.ravel())
    loop_idx = np.empty(n_k * 3, dtype=np.int32)
    loop_idx[0::3] = new_v0
    loop_idx[1::3] = new_v1
    loop_idx[2::3] = new_v2
    canopy_me.loops.add(n_k * 3)
    canopy_me.loops.foreach_set("vertex_index", loop_idx)
    canopy_me.polygons.add(n_k)
    canopy_me.polygons.foreach_set("loop_start", np.arange(0, n_k * 3, 3, dtype=np.int32))
    canopy_me.polygons.foreach_set("loop_total", np.full(n_k, 3, dtype=np.int32))
    canopy_me.polygons.foreach_set("use_smooth", np.ones(n_k, dtype=bool))
    c_uv = canopy_me.uv_layers.new(name="UVMap")
    uv_flat = np.empty((n_k * 3, 2), dtype=np.float32)
    uv_flat[0::3] = k_uv0
    uv_flat[1::3] = k_uv1
    uv_flat[2::3] = k_uv2
    c_uv.data.foreach_set("uv", uv_flat.ravel())
    canopy_me.materials.append(twig_mat)
    canopy_me.update()

    # Transfer outward spherical crown normals onto conifer sprigs for volumetric AAA foliage lighting!
    c_mn = new_pts.min(axis=0)
    c_mx = new_pts.max(axis=0)
    crown_center = np.array([0.0, 0.0, float(c_mn[2] + (c_mx[2] - c_mn[2]) * 0.42)], dtype=np.float32)
    rad_vec = new_pts - crown_center[None, :]
    rad_vec[:, 2] *= 0.65
    rad_vec[:, 2] += 0.35 * float(c_mx[2] - c_mn[2]) * 0.12
    rad_len = np.linalg.norm(rad_vec, axis=1, keepdims=True)
    sph_nrms = np.where(rad_len > 1e-4, rad_vec / np.maximum(1e-4, rad_len), np.array([0.0, 0.0, 1.0], dtype=np.float32))
    try:
        canopy_me.normals_split_custom_set_from_vertices(sph_nrms.tolist())
    except Exception as exc:
        print(f"  [warn] conifer custom normals skipped on {proto_name}: {exc}")

    bpy.data.meshes.remove(me)
    print(
        f"  [conifer] {proto_name} (H={target_height_m:.1f}m, {n_islands:,} islands -> {keep_ratio * 100:.1f}%): "
        f"trunk={len(trunk_me.polygons):,} tris, canopy={len(canopy_me.polygons):,} tris in {time.time() - t0:.2f}s"
    )
    return trunk_me, canopy_me


def load_speedtree_shrub_proto(sp_key, proto_name, target_height_m):
    """Loads an official NVIDIA ORCA SpeedTree shrub (e.g. Azalea with pink flowers) as a single multi-material mesh."""
    t0 = time.time()
    sp_info = SPEEDTREE_TEX_MANIFEST["species"][sp_key]
    me, applied_scale = _import_speedtree_fbx_baked(sp_info["fbx"], target_height_m, center_mode="bbox", sink_m=0.04)

    new_mats = []
    remap = {}
    for idx_m, old_m in enumerate(me.materials):
        raw_name = re.sub(r"\.\d+$", "", old_m.name) if old_m else "Unknown"
        m_info = sp_info["materials"].get(raw_name)
        if m_info is None:
            continue
        is_flower = "flower" in raw_name.lower()
        unique_mat_name = f"st_{sp_key}_{raw_name}"
        rough = 0.66 if is_flower else 0.52
        mat = make_pbr_material(
            unique_mat_name,
            diffuse_path=m_info["albedo"],
            normal_path=m_info["normal"],
            arm_path=m_info["orm"],
            base_color=(1.0, 0.96, 0.98, 1.0) if is_flower else (0.94, 0.98, 0.92, 1.0),
            roughness=rough,
            metallic=0.0,
            use_alpha=bool(m_info["masked"]),
            double_sided=bool(m_info["masked"]),
        )
        if m_info["masked"]:
            try:
                mat.blend_method = "CLIP"
                mat.alpha_threshold = 0.32
            except Exception:
                pass
        remap[idx_m] = len(new_mats)
        new_mats.append(mat)

    me.calc_loop_triangles()
    tri_mats = np.empty(len(me.loop_triangles), dtype=np.int32)
    me.loop_triangles.foreach_get("material_index", tri_mats)
    keep_mask = np.isin(tri_mats, list(remap.keys()))
    out_me = _build_filtered_mesh_from_triangles(me, f"proto_{proto_name}", keep_mask, new_mats, remap)
    bpy.data.meshes.remove(me)
    print(
        f"  [speedtree] shrub {proto_name} (scale={applied_scale:.2f}x -> H={target_height_m:.2f}m): "
        f"{len(out_me.polygons):,} tris ({len(new_mats)} mats) in {time.time() - t0:.2f}s"
    )
    return out_me


def load_speedtree_gc_atlas_mesh(gc_key, target_height_m):
    """
    Imports a multi-material SpeedTree understory plant (`boston_fern` / `backyard_grass`), scales it
    to `target_height_m`, and remaps loop UVs into its pre-baked 2x2 single-texture GroundCover atlas.
    """
    gc_info = SPEEDTREE_TEX_MANIFEST["groundCoverAtlases"][gc_key]
    me, _ = _import_speedtree_fbx_baked(gc_info["fbx"], target_height_m, center_mode="bbox", sink_m=0.01)
    quads = gc_info["quadrants"]

    uv_layer = me.uv_layers.active
    assert uv_layer is not None, f"No UV layer on SpeedTree GC mesh {gc_key}"
    mat_names = [re.sub(r"\.\d+$", "", m.name) if m else "" for m in me.materials]

    n_loops = len(me.loops)
    all_uv = np.empty(n_loops * 2, dtype=np.float32)
    uv_layer.data.foreach_get("uv", all_uv)
    all_uv = all_uv.reshape((n_loops, 2))

    # Map each polygon's loops into its quadrant with a 1% inner border to prevent bilinear atlas bleed
    for poly in me.polygons:
        mname = mat_names[poly.material_index] if poly.material_index < len(mat_names) else ""
        qx, qy = quads.get(mname, [0, 0])
        is_tiled_stem = "stem" in mname.lower()
        for li in poly.loop_indices:
            u, v = float(all_uv[li, 0]), float(all_uv[li, 1])
            if is_tiled_stem:
                u = u % 1.0
                v = v % 1.0
            else:
                u = max(0.0, min(1.0, u))
                v = max(0.0, min(1.0, v))
            all_uv[li, 0] = qx * 0.5 + 0.008 + u * 0.484
            all_uv[li, 1] = qy * 0.5 + 0.008 + v * 0.484
    uv_layer.data.foreach_set("uv", all_uv.ravel())
    me.update()
    return me, gc_info["albedo"], gc_info["normal"]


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


def extract_mesh_yup_arrays(me, flip_uv_v=True, material_index_filter=None):
    """
    Extracts triangulated Y-Up (glTF coordinates) pos/norm/uv/idx Float32/Uint32 arrays directly from `me`
    (preserving custom split normals without destructive bmesh roundtrips!).
    If `material_index_filter` is set, extracts only triangles belonging to that material slot.
    """
    me.calc_loop_triangles()
    n_tris_all = len(me.loop_triangles)
    if n_tris_all == 0:
        return (
            np.zeros((0, 3), dtype=np.float32),
            np.zeros((0, 3), dtype=np.float32),
            np.zeros((0, 2), dtype=np.float32),
            np.zeros((0,), dtype=np.uint32),
        )

    all_tri_loops = np.empty(n_tris_all * 3, dtype=np.int32)
    me.loop_triangles.foreach_get("loops", all_tri_loops)
    all_tri_loops = all_tri_loops.reshape((n_tris_all, 3))

    if material_index_filter is not None:
        all_tri_mats = np.empty(n_tris_all, dtype=np.int32)
        me.loop_triangles.foreach_get("material_index", all_tri_mats)
        keep = all_tri_mats == int(material_index_filter)
        tri_loops = all_tri_loops[keep].ravel()
    else:
        tri_loops = all_tri_loops.ravel()

    n_verts_out = len(tri_loops)
    if n_verts_out == 0:
        return (
            np.zeros((0, 3), dtype=np.float32),
            np.zeros((0, 3), dtype=np.float32),
            np.zeros((0, 2), dtype=np.float32),
            np.zeros((0,), dtype=np.uint32),
        )

    pos = np.empty((n_verts_out, 3), dtype=np.float32)
    nrm = np.empty((n_verts_out, 3), dtype=np.float32)
    uv = np.empty((n_verts_out, 2), dtype=np.float32)

    all_l_verts = np.empty(len(me.loops), dtype=np.int32)
    me.loops.foreach_get("vertex_index", all_l_verts)
    tri_v_idx = all_l_verts[tri_loops]

    all_v_co = np.empty(len(me.vertices) * 3, dtype=np.float32)
    me.vertices.foreach_get("co", all_v_co)
    all_v_co = all_v_co.reshape((-1, 3))
    b_pos = all_v_co[tri_v_idx]
    # Blender Z-Up (x, y, z) -> glTF Y-Up (x, z, -y)
    pos[:, 0] = b_pos[:, 0]
    pos[:, 1] = b_pos[:, 2]
    pos[:, 2] = -b_pos[:, 1]

    all_l_nrm = np.empty(len(me.loops) * 3, dtype=np.float32)
    me.loops.foreach_get("normal", all_l_nrm)
    all_l_nrm = all_l_nrm.reshape((-1, 3))
    b_nrm = all_l_nrm[tri_loops]
    nrm[:, 0] = b_nrm[:, 0]
    nrm[:, 1] = b_nrm[:, 2]
    nrm[:, 2] = -b_nrm[:, 1]

    uv_layer = me.uv_layers.active
    if uv_layer is not None:
        all_uv = np.empty(len(me.loops) * 2, dtype=np.float32)
        uv_layer.data.foreach_get("uv", all_uv)
        all_uv = all_uv.reshape((-1, 2))
        uv[:] = all_uv[tri_loops]
        if flip_uv_v:
            uv[:, 1] = 1.0 - uv[:, 1]
    else:
        uv.fill(0.0)

    idx = np.arange(n_verts_out, dtype=np.uint32)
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
    double_sided=True,
)
mat_det_meadow = make_polyhaven_surface_mat("aerial_grass_rock", "terrain_detail_meadow")
mat_det_forest = make_polyhaven_surface_mat("forest_ground_04", "terrain_detail_forest")
mat_det_trail = make_polyhaven_surface_mat("bicolour_gravel", "terrain_detail_trail")
mat_det_cliff = make_polyhaven_surface_mat("dark_rock", "terrain_detail_cliff")

CHUNKS = 8 if GRID_RES >= 513 else 4
TERRAIN_STEP = 1 if GRID_RES >= 513 else 2  # 513x513 @ 2.0m exact spacing -> 64 crisp VG chunks (524K tris)!
CHUNK_STEPS = (GRID_RES - 1) // (CHUNKS * TERRAIN_STEP)  # 64 for 513x513
print(f"[assemble-frontier] 1/5 Building {CHUNKS*CHUNKS}-chunk {WORLD_SIZE:.0f}m x {WORLD_SIZE:.0f}m eroded alpine valley terrain ({CHUNK_STEPS} steps/chunk)...")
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

# 4 tiny underground 2cm carrier triangles under the apron center so EEngine cooks & streams all 4 Detail PBR layers
# (Meadow, Forest Humus, Gravel Trail, and Layer 4 World-Space Bi-Planar Steep-Slope Basalt Cliff Rock!)
for d_name, d_mat in [
    ("terrain_detail_meadow", mat_det_meadow),
    ("terrain_detail_forest", mat_det_forest),
    ("terrain_detail_trail", mat_det_trail),
    ("terrain_detail_cliff", mat_det_cliff),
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

def build_fence_run(x0, z0, x1, z1, tag, y_base=None, col=None):
    yb = Y_APRON if y_base is None else float(y_base)
    target_col = col or outpost_col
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
        place_instance(f"fence_p_{tag}_{i}", fence_panel_me, mx, yb, mz, yaw=yaw, col=target_col)
        place_instance(f"fence_post_{tag}_{i}", fence_post_me, px, yb, pz, yaw=yaw, col=target_col)
    place_instance(f"fence_post_{tag}_end", fence_post_me, x1, yb, z1, yaw=yaw, col=target_col)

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

# --- 2I. Multi-Corridor Utility Power Poles (`modular_electricity_poles`) + Sagged Catenary Cables ---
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

corridors = CFG.get("powerlineCorridors") or [CFG["utilityPoles"]]
cable_objs = []
first_tx_top = None
for c_idx, corridor in enumerate(corridors):
    c_tops = []
    for ps in corridor:
        py = sample_terrain_y(ps["x"], ps["z"]) - 0.12
        me_use = pole_tx_me if ps["preset"] == "preset_03" else pole_line_me
        yaw_r = math.radians(ps["yawDeg"])
        place_instance(ps["id"], me_use, ps["x"], py, ps["z"], yaw=yaw_r, scale=1.18, col=outpost_col)
        top_pt = (ps["x"], py + 6.65, ps["z"], yaw_r)
        c_tops.append(top_pt)
        if first_tx_top is None and ps["id"] == "pole_tx":
            first_tx_top = top_pt
    for i in range(len(c_tops) - 1):
        a = c_tops[i]
        b = c_tops[i + 1]
        span = math.hypot(b[0] - a[0], b[2] - a[2])
        sag_v = min(2.2, max(0.75, span * 0.042))
        for off in (-0.42, 0.42):
            p0 = (a[0] + math.cos(a[3]) * off, a[1], a[2] - math.sin(a[3]) * off)
            p1 = (b[0] + math.cos(b[3]) * off, b[1], b[2] - math.sin(b[3]) * off)
            cable_objs.append(make_catenary_cable(f"power_line_{c_idx}_{i}_{off}", p0, p1, sag=sag_v, radius=0.022, mat=mat_cable_black, segs=14))

# Service drops from Outpost Alpha transformer pole cleanly to station roof & watchtower eave!
if first_tx_top is not None:
    tx_p = first_tx_top
    cable_objs.append(make_catenary_cable("service_drop_station", (tx_p[0], tx_p[1] - 0.6, tx_p[2]), (-2.0, ROOF_Y + 0.5, -2.8), sag=0.85, radius=0.022, mat=mat_cable_black, segs=14))
    cable_objs.append(make_catenary_cable("service_drop_tower", (tx_p[0], tx_p[1] - 0.9, tx_p[2]), (TX - 1.55, CAB_Y + 2.75, TZ + 1.55), sag=0.75, radius=0.020, mat=mat_cable_black, segs=14))
merge_world_objects_in_place(cable_objs, "outpost_power_cables", outpost_col)

# --- 2J. Pure-Photogrammetry Open-World Valley Zones, Mirror Lake & Cascade Vista Mountains ---
if CFG.get("poiSpecs"):
    build_pure_photogrammetry_zones({
        "CFG": CFG,
        "TEX_OVERRIDES": TEX_OVERRIDES,
        "WORLD_SIZE": WORLD_SIZE,
        "root_col": root_col,
        "LIGHT_ANCHORS": LIGHT_ANCHORS,
        "fac_protos": fac_protos,
        "car_me": car_me,
        "gen_me": gen_me,
        "barrel1_me": barrel1_me,
        "barrel2_me": barrel2_me,
        "barrier1_me": barrier1_me,
        "barrier2_me": barrier2_me,
        "crate_me": crate_me,
        "build_fence_run": build_fence_run,
        "mat_asphalt": mat_asphalt,
        "mat_concrete": mat_concrete,
        "mat_corrugated": mat_corrugated,
        "mat_steel_dark": mat_steel_dark,
        "mat_interior_wall": mat_interior_wall,
        "mat_fluor_warm": mat_fluor_warm,
        "import_gltf_objects": import_gltf_objects,
        "remove_objects": remove_objects,
        "join_objects_to_single_mesh": join_objects_to_single_mesh,
        "decimate_to_target": decimate_to_target,
        "load_single_prop_proto": load_single_prop_proto,
        "make_pbr_material": make_pbr_material,
        "make_box_uv_mesh": make_box_uv_mesh,
        "tune_glass_material": tune_glass_material,
        "tune_emissive_lamp_material": tune_emissive_lamp_material,
        "place_instance": place_instance,
        "sample_terrain_y": sample_terrain_y,
    })


# ===========================================================================
# 3. BUILD OFFICIAL NVIDIA ORCA SPEEDTREE FOREST, SHRUBS, CLIFFS, BOULDERS & DEADWOOD
# ===========================================================================
print("[assemble-frontier] 3/5 Loading official NVIDIA ORCA SpeedTree mixed forest, flowering Azaleas, cliffs & boulders...")
nature_col = bpy.data.collections.new("Nature")
root_col.children.link(nature_col)

# 3A. 6 Pacific Northwest Forest Tree Species (2 Towering Conifers + 4 Official NVIDIA ORCA SpeedTree Broadleaves!)
TREE_PROTOS = {}  # proto_name -> (trunk_me, canopy_me)
IMPOSTOR_SPECIES = []

# 3A-1. Towering Pacific Northwest Alpine Conifers (Poly Haven CC0 `fir_tree_01` & `pine_tree_01`)
fir_objs = import_gltf_objects("fir_tree_01")
fir_by_name = {o.name: o for o in fir_objs}
t_fir, c_fir = split_and_optimize_conifer(
    fir_by_name["fir_tree_01_c_LOD0"],
    proto_name="ph_fir_tall_a",
    model_id="fir_tree_01",
    target_height_m=22.5,
    target_canopy_tris=36000,
    sprig_scale=2.55,
    trunk_max_tris=12000,
    twig_rgba_path=TEX_OVERRIDES["firTallTwigRgba"],
    twig_tint=(0.46, 0.58, 0.42),
    bark_tint=(0.64, 0.58, 0.52),
    alpha_cutoff=0.34,
    sss_color=(0.18, 0.38, 0.10),
    sss_weight=0.34,
    sink_m=0.55,
)
TREE_PROTOS["ph_fir_tall_a"] = (t_fir, c_fir)
IMPOSTOR_SPECIES.append(("ph_fir_tall_a", t_fir, c_fir, 0.34))
remove_objects(fir_objs)

pine_objs = import_gltf_objects("pine_tree_01")
pine_by_name = {o.name: o for o in pine_objs}
t_pine, c_pine = split_and_optimize_conifer(
    pine_by_name["pine_tree_01_b_LOD0"],
    proto_name="ph_pine_tall_c",
    model_id="pine_tree_01",
    target_height_m=19.5,
    target_canopy_tris=34000,
    sprig_scale=2.65,
    trunk_max_tris=12000,
    twig_rgba_path=TEX_OVERRIDES["pineTallTwigRgba"],
    twig_tint=(0.42, 0.54, 0.38),
    bark_tint=(0.62, 0.54, 0.46),
    alpha_cutoff=0.34,
    sss_color=(0.18, 0.36, 0.09),
    sss_weight=0.34,
    sink_m=0.55,
)
TREE_PROTOS["ph_pine_tall_c"] = (t_pine, c_pine)
IMPOSTOR_SPECIES.append(("ph_pine_tall_c", t_pine, c_pine, 0.34))
remove_objects(pine_objs)

# 3A-2. 4 Official NVIDIA ORCA SpeedTree HighPoly Broadleaves (weathered dark mossy bark, zero leaf decimation!)
SPEEDTREE_TREE_SPECS = [
    {
        "proto": "st_white_oak",
        "sp_key": "white_oak",
        "height_m": 14.2,
        # Rich deep Pacific Northwest old-growth emerald + weathered dark mossy bark (zero chalk-white roots!)
        "leaf_tint": (0.52, 0.64, 0.46),
        "bark_tint": (0.56, 0.54, 0.48),
        "leaf_roughness": 0.60,
        "alpha_cutoff": 0.34,
        "sss_color": (0.22, 0.44, 0.10),
        "sss_weight": 0.36,
        "sink_m": 0.52,
    },
    {
        "proto": "st_european_linden",
        "sp_key": "european_linden",
        "height_m": 11.8,
        "leaf_tint": (0.42, 0.54, 0.38),
        "bark_tint": (0.60, 0.58, 0.54),
        "leaf_roughness": 0.60,
        "alpha_cutoff": 0.34,
        "sss_color": (0.20, 0.40, 0.10),
        "sss_weight": 0.36,
        "sink_m": 0.40,
    },
    {
        "proto": "st_red_maple",
        "sp_key": "red_maple",
        "height_m": 9.2,
        # Authentic Pacific Northwest autumn amber-russet + dark weathered mossy bark!
        "leaf_tint": (0.86, 0.45, 0.22),
        "bark_tint": (0.54, 0.50, 0.45),
        "leaf_roughness": 0.56,
        "alpha_cutoff": 0.34,
        "sss_color": (0.64, 0.30, 0.10),
        "sss_weight": 0.42,
        "sink_m": 0.48,
    },
    {
        "proto": "st_japanese_maple",
        "sp_key": "japanese_maple",
        "height_m": 6.4,
        # Vivid deep crimson Japanese maple framing Maple Hollow & Mirror Lake coves!
        "leaf_tint": (0.84, 0.30, 0.19),
        "bark_tint": (0.62, 0.56, 0.50),
        "leaf_roughness": 0.54,
        "alpha_cutoff": 0.34,
        "sss_color": (0.66, 0.20, 0.10),
        "sss_weight": 0.44,
        "sink_m": 0.36,
    },
]

for spec in SPEEDTREE_TREE_SPECS:
    pkey = spec["proto"]
    t_me, c_me = load_speedtree_tree_proto(
        spec["sp_key"],
        pkey,
        target_height_m=spec["height_m"],
        leaf_tint=spec["leaf_tint"],
        bark_tint=spec["bark_tint"],
        leaf_roughness=spec["leaf_roughness"],
        alpha_cutoff=spec["alpha_cutoff"],
        sss_color=spec["sss_color"],
        sss_weight=spec["sss_weight"],
        sink_m=spec["sink_m"],
    )
    TREE_PROTOS[pkey] = (t_me, c_me)
    IMPOSTOR_SPECIES.append((pkey, t_me, c_me, spec["alpha_cutoff"]))

# 3B. Official NVIDIA SpeedTree Wild Flowering Azalea (`st_azalea`) + 4 Poly Haven Woodland Shrubs (`shrub_02_a/b/c/d`)
shrub_objs = import_gltf_objects("shrub_02")
for m in bpy.data.materials:
    if "shrub_02" in m.name.lower():
        replace_material_diffuse_with_rgba(m, TEX_OVERRIDES["shrub02Rgba"], double_sided=True)
SHRUB_PROTOS = {}
for o in shrub_objs:
    if o.name not in ("shrub_02_a", "shrub_02_b", "shrub_02_c", "shrub_02_d"):
        continue
    me, _, _ = bake_world_transform_into_mesh(o, recenter_xy=True, ground_z=True)
    me = decimate_to_target(me, 4500, o.name)
    me.name = f"proto_{o.name}"
    SHRUB_PROTOS[o.name] = me
remove_objects(shrub_objs)
SHRUB_PROTOS["st_azalea"] = load_speedtree_shrub_proto("azalea", "st_azalea", target_height_m=1.05)

# 3C. Compact Photogrammetry Crags, Real Scanned Shoreline Shoals & 4 Iconic Mossy Boulders
rface_objs = import_gltf_objects("rock_face_01")
rface_me = join_objects_to_single_mesh(rface_objs, "proto_rock_face_01", True, True)
rface_me = decimate_to_target(rface_me, 5500, "rock_face_01", use_weld=True)
remove_objects(rface_objs)

rface2_objs = import_gltf_objects("rock_face_02")
rface2_me = join_objects_to_single_mesh(rface2_objs, "proto_rock_face_02", True, True)
rface2_me = decimate_to_target(rface2_me, 5500, "rock_face_02", use_weld=True)
remove_objects(rface2_objs)

mside_objs = import_gltf_objects("mountainside")
mside_me = join_objects_to_single_mesh(mside_objs, "proto_mountainside", True, True)
mside_me = decimate_to_target(mside_me, 9000, "mountainside", use_weld=True)
remove_objects(mside_objs)

CLIFF_PROTOS = {
    "mountainside": mside_me,
    "rock_face_01": rface_me,
    "rock_face_02": rface2_me,
}

# Real studio-scanned rocky lake shoreline shoals (`coast_line_01`, `coast_line_02`)
SHORE_PROTOS = {}
for sc_id in ("coast_line_01", "coast_line_02"):
    sc_objs = import_gltf_objects(sc_id)
    sc_me = join_objects_to_single_mesh(sc_objs, f"proto_{sc_id}", True, True)
    sc_me = decimate_to_target(sc_me, 9500, sc_id, use_weld=True)
    remove_objects(sc_objs)
    SHORE_PROTOS[sc_id] = sc_me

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

# --- Emit 1 Prototype Anchor Node Per Species/Prop for Ultra-Fast EXT_mesh_gpu_instancing in prepare.mjs! ---
# (Avoids 35,000+ Blender object export overhead; prepare.mjs injects all 18,000+ exact transforms in <0.1s!)
SCATTER = CFG["scatter"]
if CFG.get("useGpuInstancing", False):
    for pkey, (t_me, c_me) in TREE_PROTOS.items():
        place_instance(f"gpu_inst_anchor_tree_trk_{pkey}", t_me, 0.0, -250.0, 0.0, col=nature_col)
        place_instance(f"gpu_inst_anchor_tree_cnp_{pkey}", c_me, 0.0, -250.0, 0.0, col=nature_col)
    for pkey, s_me in SHRUB_PROTOS.items():
        place_instance(f"gpu_inst_anchor_shrub_{pkey}", s_me, 0.0, -250.0, 0.0, col=nature_col)
    for pkey, b_me in BOULDER_PROTOS.items():
        place_instance(f"gpu_inst_anchor_boulder_{pkey}", b_me, 0.0, -250.0, 0.0, col=nature_col)
    for pkey, sr_me in SHORE_PROTOS.items():
        place_instance(f"gpu_inst_anchor_shore_{pkey}", sr_me, 0.0, -250.0, 0.0, col=nature_col)
    for pkey, cl_me in CLIFF_PROTOS.items():
        place_instance(f"gpu_inst_anchor_cliff_{pkey}", cl_me, 0.0, -250.0, 0.0, col=nature_col)
    for pkey, dw_me in DEADWOOD_PROTOS.items():
        place_instance(f"gpu_inst_anchor_deadwood_{pkey}", dw_me, 0.0, -250.0, 0.0, col=nature_col)
else:
    for i, pl in enumerate(SCATTER.get("shoreRocks", [])):
        place_instance(f"shore_{i}", SHORE_PROTOS[pl["proto"]], pl["x"], pl["y"], pl["z"], pl["yaw"], pl["pitch"], pl["roll"], pl["scale"], col=nature_col)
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

# 4A. Impostor sources (4 official SpeedTree species -> per-material submeshes with 1:1 PBR parity!)
imp_packer = BinaryPacker()
imp_items = []
for layer_idx, (pkey, t_me, c_me, sp_alpha_cutoff) in enumerate(IMPOSTOR_SPECIES):
    submeshes = []
    for sub_me in (t_me, c_me):
        for mat_slot_idx, mat in enumerate(sub_me.materials):
            if mat is None:
                continue
            pos, nrm, uv, idx = extract_mesh_yup_arrays(sub_me, flip_uv_v=True, material_index_filter=mat_slot_idx)
            if len(idx) == 0:
                continue
            meta_m = MAT_EXPORT_META.get(mat.name, {})
            po, pb = imp_packer.append(pos.tobytes())
            no, nb = imp_packer.append(nrm.tobytes())
            uo, ub = imp_packer.append(uv.tobytes())
            io, ib = imp_packer.append(idx.tobytes())
            submeshes.append({
                "name": f"{sub_me.name}_{mat.name}",
                "isFoliage": bool(meta_m.get("isFoliage", False)),
                "albedoPath": meta_m.get("albedoPath"),
                "normalPath": meta_m.get("normalPath"),
                "ormPath": meta_m.get("ormPath"),
                "baseColorFactor": meta_m.get("baseColorFactor", [1.0, 1.0, 1.0, 1.0]),
                "roughness": float(meta_m.get("roughness", 0.58 if meta_m.get("isFoliage") else 0.86)),
                "alphaCutoff": float(meta_m.get("alphaCutoff", sp_alpha_cutoff)),
                "sssColor": meta_m.get("sssColor", [0.36, 0.64, 0.14]),
                "sssWeight": float(meta_m.get("sssWeight", 0.46 if meta_m.get("isFoliage") else 0.0)),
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
        "alphaCutoff": float(sp_alpha_cutoff),
        "submeshes": submeshes,
    })

imp_packer.write(CFG["impostorBinOut"])
with open(CFG["impostorJsonOut"], "w", encoding="utf-8") as f:
    json.dump({"impostors": imp_items}, f, indent=2)

# 4B. Channel-B 3D PBR GroundCover Meshes (Hybrid SpeedTree Boston Fern + Backyard Grass & Poly Haven Understory!)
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

# 1: Official NVIDIA SpeedTree Boston Fern (`Boston_Fern_LowPoly.fbx`, 696 tris, 2x2 atlas with leaflets+stems+fiddleheads!)
st_fern_me, st_fern_alb, st_fern_nrm = load_speedtree_gc_atlas_mesh("boston_fern", target_height_m=0.58)
pack_gc_mesh("st_boston_fern", st_fern_me, st_fern_alb, None, st_fern_nrm, 0.32)
bpy.data.meshes.remove(st_fern_me)

# 2-3: Poly Haven Sword Ferns (`fern_02_b`, `fern_02_c`) complementing SpeedTree Boston Fern
fern_objs = import_gltf_objects("fern_02")
fern_map = {o.name: o for o in fern_objs}
f_dir = model_tex_dir("fern_02")
f_diff = os.path.join(f_dir, "fern_02_diff_1k.jpg")
f_alpha = MANIFEST["models"]["fern_02"]["alphaMaps"].get("alpha")
f_norm = os.path.join(f_dir, "fern_02_nor_gl_1k.jpg")
for fkey, oname in [("fern_b", "fern_02_b"), ("fern_c", "fern_02_c")]:
    me, _, _ = bake_world_transform_into_mesh(fern_map[oname], True, True)
    pack_gc_mesh(fkey, me, f_diff, f_alpha, f_norm, 0.30)
remove_objects(fern_objs)

# 4: Official NVIDIA SpeedTree Backyard Grass Clump (`Backyard_Grass.fbx`, 540 tris, 2x2 multi-blade atlas!)
st_grass_me, st_grass_alb, st_grass_nrm = load_speedtree_gc_atlas_mesh("backyard_grass", target_height_m=0.38)
pack_gc_mesh("st_backyard_grass", st_grass_me, st_grass_alb, None, st_grass_nrm, 0.32)
bpy.data.meshes.remove(st_grass_me)

# 5: Poly Haven 3D Meadow Grass Clump (`grass_medium_01_mid_a_LOD0`)
grass_objs = import_gltf_objects("grass_medium_01")
grass_map = {o.name: o for o in grass_objs}
g_dir = model_tex_dir("grass_medium_01")
g_diff = os.path.join(g_dir, "grass_medium_01_diff_1k.jpg")
g_alpha = MANIFEST["models"]["grass_medium_01"]["alphaMaps"].get("alpha")
g_norm = os.path.join(g_dir, "grass_medium_01_nor_gl_1k.jpg")
for gkey, oname in [("grass_tuft_mid", "grass_medium_01_mid_a_LOD0")]:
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
        "shoreRocks": len(SCATTER.get("shoreRocks", [])),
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
