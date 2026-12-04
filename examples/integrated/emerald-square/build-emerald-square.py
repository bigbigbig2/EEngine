"""
Emerald Square 6x6 Open-World City Builder (Blender 5.2 LTS headless)
---------------------------------------------------------------------
Reads NVIDIA ORCA `EmeraldSquare_Dusk.fbx` and produces:
  1. Geometry-only GLB (`emerald-square-geom.glb`) with:
     - All 222 FBX materials collapsed to ~108 canonical texture-signature materials
     - `Grass_HighPoly_24` (1,615,992 tris) removed (replaced by EEngine GPU GroundCover)
     - Cross-block duplicate meshes merged into single shared data-blocks
     - Targeted decimation on bloated high-poly props (Light_Lamppost, Hedge, Sconce, Azalea, Steel_Bench)
     - All canonical meshes normalized to real-world meters (scale = 1.0)
     - Exact 6x6 city assembly (2 central Park blocks + 34 rotated architectural blocks
       + 24 EndCap edge strips + 4 EndCapCorner = 537.25 m x 537.25 m) via pure mesh instancing
  2. Metadata JSON (`emerald-raw-meta.json`) containing:
     - Canonical material -> DDS filenames mapping
     - World-space lamp fixture anchors (EEngine Y-Up meters) for dynamic Local Light VSM pool
     - Central Park `Grass_Patterned` lawn triangles (EEngine Y-Up XZ) for exact GPU GroundCover baking
     - Tree species mesh names + canonical bounding spheres for Octahedral Impostor baking
"""

import bpy
import bmesh
import json
import math
import os
import sys
import hashlib
import numpy as np
import mathutils

BLOCK_SIZE = 76.75

# Hand-crafted 6x6 Manhattan-style layout: (block_type, rot_deg)
# gx in 0..5 (West -> East), gy in 0..5 (South -> North in Blender XY; gy+ is -Z in EEngine Y-Up)
# Central Park Plaza occupies (2,2) and (3,2): 153.5 m x 76.75 m framed by staggered Sheleg skyscrapers.
CITY_GRID_6X6 = [
    # gy = 0 (South row)
    [("KwowCoffee", 0),   ("ToyHotel", 90),    ("Sheleg", 180),     ("KwowCoffee", 270), ("ToyHotel", 0),     ("Sheleg", 90)],
    # gy = 1
    [("ToyHotel", 270),   ("Sheleg", 90),      ("KwowCoffee", 180), ("ToyHotel", 270),   ("KwowCoffee", 0),   ("ToyHotel", 180)],
    # gy = 2 (Central Emerald Park row: (2,2) & (3,2) are Park!)
    [("Sheleg", 0),       ("KwowCoffee", 90),  ("Park", 0),         ("Park", 180),       ("ToyHotel", 90),    ("KwowCoffee", 270)],
    # gy = 3 (North of Park: iconic skyline with Sheleg towers flanking open mid-rise)
    [("KwowCoffee", 180), ("ToyHotel", 0),     ("Sheleg", 270),     ("KwowCoffee", 90),  ("Sheleg", 0),       ("ToyHotel", 90)],
    # gy = 4
    [("ToyHotel", 90),    ("Sheleg", 180),     ("ToyHotel", 270),   ("Sheleg", 90),      ("KwowCoffee", 180), ("Sheleg", 270)],
    # gy = 5 (North row)
    [("Sheleg", 270),     ("KwowCoffee", 0),   ("KwowCoffee", 270), ("ToyHotel", 180),   ("Sheleg", 90),      ("KwowCoffee", 0)],
]

# Targeted high-poly prop decimation ratios (hero buildings remain 100% untouched!)
DECIMATE_RULES = [
    ("Light_Lamppost", 0.15),      # 26,748 -> ~4,000 tris
    ("Hedge", 0.30),               # 13,396 -> ~4,000 tris
    ("Light_Lamp_Sconce", 0.22),   # 11,840 -> ~2,600 tris
    ("Azalea", 0.40),              # 14,631 -> ~5,800 tris
    ("Steel_Bench", 0.28),         # 7,936  -> ~2,200 tris
]

TREE_SPECIES_PREFIXES = {
    "Japanese_Maple": "Japanese_Maple",
    "White_Oak": "White_Oak",
    "European_Linden": "European_Linden",
    "Red_Maple_Young": "Red_Maple_Young",
}


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1:]
    else:
        argv = []
    opts = {}
    i = 0
    while i < len(argv):
        if argv[i].startswith("--") and i + 1 < len(argv):
            opts[argv[i][2:]] = argv[i + 1]
            i += 2
        else:
            i += 1
    return opts


def get_material_dds_files(mat):
    """Extract exact DDS filenames referenced by a Blender FBX material."""
    files = {"baseColor": None, "normal": None, "specular": None, "emissive": None}
    if not mat or not mat.node_tree:
        return files
    for node in mat.node_tree.nodes:
        if node.type == "TEX_IMAGE" and node.image:
            bn = os.path.basename(node.image.filepath or node.image.name)
            if not bn.lower().endswith(".dds"):
                continue
            if "_BaseColor" in bn:
                files["baseColor"] = bn
            elif "_Normal" in bn:
                files["normal"] = bn
            elif "_Specular" in bn:
                files["specular"] = bn
            elif "_Emissive" in bn:
                files["emissive"] = bn
    return files


def canonical_material_name(dds_files, orig_name):
    """Derive a clean, deterministic canonical material name from its BaseColor or Emissive DDS."""
    for key in ("baseColor", "emissive", "normal", "specular"):
        fn = dds_files.get(key)
        if fn:
            base = fn
            for suffix in ("_BaseColor.dds", "_Normal.dds", "_Specular.dds", "_Emissive.dds"):
                if base.endswith(suffix):
                    base = base[:-len(suffix)]
                    break
            return base
    return orig_name


def root_of(obj):
    cur = obj
    while cur.parent:
        cur = cur.parent
    return cur


def mesh_geometry_fingerprint(mesh):
    """Exact local geometry + canonical material signature for lossless cross-block mesh merging."""
    n_verts = len(mesh.vertices)
    n_polys = len(mesh.polygons)
    if n_verts == 0 or n_polys == 0:
        return None, None
    coords = np.empty(n_verts * 3, dtype=np.float32)
    mesh.vertices.foreach_get("co", coords)
    pts = coords.reshape((n_verts, 3))
    bmin = pts.min(axis=0)
    bmax = pts.max(axis=0)
    center = 0.5 * (bmin + bmax)
    size = bmax - bmin
    # Shift relative to bbox center & quantize to 1mm (in raw FBX cm units: 0.1 cm) so identical
    # meshes with different origins still match, while recording the exact shift delta!
    shifted = np.round((pts - center) * 10.0).astype(np.int32)
    # Sample up to 256 deterministic vertices across the mesh to hash geometry rapidly
    step = max(1, n_verts // 256)
    sample = shifted[::step]
    h = hashlib.sha256(sample.tobytes()).hexdigest()[:16]
    mats = tuple(m.name if m else "" for m in mesh.materials)
    sig = (
        n_verts,
        n_polys,
        mats,
        int(round(float(size[0]) * 10.0)),
        int(round(float(size[1]) * 10.0)),
        int(round(float(size[2]) * 10.0)),
        h,
    )
    return sig, mathutils.Vector((float(center[0]), float(center[1]), float(center[2])))


def decimate_mesh_inplace(mesh, ratio, label):
    """Apply Blender Collapse Decimate modifier safely on a single temporary object."""
    before = len(mesh.polygons)
    tmp_obj = bpy.data.objects.new(f"__decim_{label}", mesh)
    bpy.context.scene.collection.objects.link(tmp_obj)
    mod = tmp_obj.modifiers.new(name="Decimate", type="DECIMATE")
    mod.decimate_type = "COLLAPSE"
    mod.ratio = ratio
    mod.use_collapse_triangulate = True
    depsgraph = bpy.context.evaluated_depsgraph_get()
    eval_obj = tmp_obj.evaluated_get(depsgraph)
    new_mesh = bpy.data.meshes.new_from_object(eval_obj)
    # Copy evaluated geometry back into original mesh data-block cleanly
    bm = bmesh.new()
    bm.from_mesh(new_mesh)
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    bpy.data.meshes.remove(new_mesh)
    bpy.data.objects.remove(tmp_obj, do_unlink=True)
    after = len(mesh.polygons)
    print(f"  [decimate] {label}: {before} -> {after} tris (ratio={ratio:.2f})")


def blender_to_eengine_point(v):
    """Convert Blender Z-Up (x, y, z) to glTF/EEngine Y-Up (x, z, -y)."""
    return [round(float(v.x), 4), round(float(v.z), 4), round(float(-v.y), 4)]


def classify_lamp_fixture(obj_name):
    low = obj_name.lower()
    if "lamppost" in low:
        return "lamppost"
    if "sconce" in low:
        return "sconce"
    if "light_tube" in low:
        return "tube"
    if "building_ground_spot" in low or "building_up_light" in low or "building_spot" in low:
        return "spot"
    if "signal" in low:
        return "signal"
    return None


def main():
    opts = parse_args()
    fbx_path = opts.get("fbx", r"d:\shu\engine\.local\assets\emerald-square-src\EmeraldSquare_Dusk.fbx")
    out_glb = opts.get("out-glb", r"d:\shu\engine\.local\assets\.cook-emerald-square\emerald-square-geom.glb")
    out_meta = opts.get("out-meta", r"d:\shu\engine\.local\assets\.cook-emerald-square\emerald-raw-meta.json")
    os.makedirs(os.path.dirname(os.path.abspath(out_glb)), exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(out_meta)), exist_ok=True)

    # Start from a completely empty scene
    bpy.ops.wm.read_factory_settings(use_empty=True)
    print(f"[build-emerald-square] Importing {fbx_path} ...")
    bpy.ops.import_scene.fbx(filepath=fbx_path)

    # Drop cameras / lights / stray root meshes not belonging to the 6 block roots
    valid_roots = {"Sheleg", "KwowCoffee", "ToyHotel", "Park", "EndCap", "EndCapCorner"}
    for obj in list(bpy.data.objects):
        r = root_of(obj)
        if r.name not in valid_roots or obj.type in ("CAMERA", "LIGHT"):
            if obj.type != "EMPTY" or obj.name not in valid_roots:
                bpy.data.objects.remove(obj, do_unlink=True)

    # 1. Collapse 222 FBX materials into ~111 canonical texture-signature materials
    #    Rename all imported FBX materials first so Blender never appends `.001` to canonical names!
    orig_fbx_mats = [m for m in list(bpy.data.materials) if m.users > 0]
    orig_mat_names = {}
    for idx_m, mat in enumerate(orig_fbx_mats):
        orig_mat_names[mat] = mat.name
        mat.name = f"__fbx_tmp_{idx_m}"

    sig_to_mat = {}
    canonical_mat_table = {}
    old_to_new_mat = {}
    used_names = set()

    for mat in orig_fbx_mats:
        orig_name = orig_mat_names[mat]
        dds = get_material_dds_files(mat)
        double_sided = ".DoubleSided" in orig_name
        sig = (dds["baseColor"], dds["normal"], dds["specular"], dds["emissive"], double_sided)
        if sig not in sig_to_mat:
            base_name = canonical_material_name(dds, orig_name)
            name = f"{base_name}_DS" if double_sided and not base_name.endswith("_DS") else base_name
            suffix = 2
            final_name = name
            while final_name in used_names:
                final_name = f"{name}_{suffix}"
                suffix += 1
            used_names.add(final_name)
            clean_mat = bpy.data.materials.new(name=final_name)
            assert clean_mat.name == final_name, f"Blender renamed {final_name} -> {clean_mat.name}"
            # Minimal stub Principled BSDF (real PBR textures patched in Node.js prepare.mjs)
            bsdf = clean_mat.node_tree.nodes.get("Principled BSDF") if clean_mat.node_tree else None
            if bsdf:
                bsdf.inputs["Metallic"].default_value = 0.0
                bsdf.inputs["Roughness"].default_value = 0.8
            sig_to_mat[sig] = clean_mat
            canonical_mat_table[final_name] = {
                "baseColor": dds["baseColor"],
                "normal": dds["normal"],
                "specular": dds["specular"],
                "emissive": dds["emissive"],
                "doubleSided": double_sided,
            }
        old_to_new_mat[mat] = sig_to_mat[sig]

    # Rebind all meshes to canonical deduplicated materials and delete old __fbx_tmp_* materials
    for mesh in bpy.data.meshes:
        for i, m in enumerate(mesh.materials):
            if m in old_to_new_mat:
                mesh.materials[i] = old_to_new_mat[m]
    for mat in orig_fbx_mats:
        if mat.users == 0:
            bpy.data.materials.remove(mat)

    print(f"[build-emerald-square] Materials collapsed: {len(old_to_new_mat)} -> {len(canonical_mat_table)}")

    # 2. Remove Grass_HighPoly_24 (1,615,992 tris -> replaced by GPU GroundCover)
    removed_grass = 0
    for obj in list(bpy.data.objects):
        if obj.type == "MESH" and ("Grass_HighPoly" in obj.name or len(obj.data.polygons) > 500_000):
            print(f"[build-emerald-square] Removing high-poly grass: {obj.name} ({len(obj.data.polygons)} tris)")
            bpy.data.objects.remove(obj, do_unlink=True)
            removed_grass += 1

    # Remove unused orphan meshes/materials before dedup
    for mesh in list(bpy.data.meshes):
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)

    # 3. Extract ParkGrass_2 `Grass_Patterned` triangles in canonical Park local meter space [-38.375, +38.375]^2
    #    Park original center in Blender world meters is (-38.375, -38.375, 0)
    park_origin = mathutils.Vector((-38.375, -38.375, 0.0))
    park_lawn_tris_local = []
    for obj in bpy.data.objects:
        if obj.type == "MESH" and obj.name.startswith("ParkGrass"):
            mw = obj.matrix_world
            mesh = obj.data
            mats = [m.name if m else "" for m in mesh.materials]
            for poly in mesh.polygons:
                mname = mats[poly.material_index] if poly.material_index < len(mats) else ""
                if "Grass_Patterned" not in mname:
                    continue
                verts = [mw @ mesh.vertices[vi].co - park_origin for vi in poly.vertices]
                for k in range(1, len(verts) - 1):
                    v0, v1, v2 = verts[0], verts[k], verts[k + 1]
                    park_lawn_tris_local.append([
                        round(v0.x, 3), round(v0.y, 3),
                        round(v1.x, 3), round(v1.y, 3),
                        round(v2.x, 3), round(v2.y, 3),
                    ])
    print(f"[build-emerald-square] Extracted {len(park_lawn_tris_local)} ParkGrass_2 Grass_Patterned lawn triangles")

    # 4. Cross-block duplicate mesh merging (handles identical geometry even across different pivot offsets)
    #    First normalize all meshes so their coordinates are in exact real-world meters (bake Root_M = rotX(90) @ scale(0.01))!
    sample_root = bpy.data.objects["Park"]
    root_m = sample_root.matrix_world.copy()
    root_m_inv = root_m.inverted()

    # Verify all 6 roots share identical transform (up to 1e-4)
    for rname in valid_roots:
        rm = bpy.data.objects[rname].matrix_world
        diff = max(abs(rm[i][j] - root_m[i][j]) for i in range(4) for j in range(4))
        assert diff < 1e-4, f"Root {rname} transform differs by {diff}"

    # Capture every mesh object's exact world transform AND true world bbox center BEFORE mutating meshes
    obj_world_mats = {}
    obj_world_centers = {}
    for obj in bpy.data.objects:
        if obj.type == "MESH":
            mw = obj.matrix_world.copy()
            obj_world_mats[obj] = mw
            pts = [mw @ mathutils.Vector(c) for c in obj.bound_box]
            obj_world_centers[obj] = (
                0.5 * (min(p.x for p in pts) + max(p.x for p in pts)),
                0.5 * (min(p.y for p in pts) + max(p.y for p in pts)),
                0.5 * (min(p.z for p in pts) + max(p.z for p in pts)),
            )

    # Record a representative object name for each mesh (for naming, decimation rules, tree species, lamp types)
    mesh_rep_name = {}
    for obj in bpy.data.objects:
        if obj.type == "MESH" and obj.data not in mesh_rep_name:
            mesh_rep_name[obj.data] = obj.name

    # Merge identical meshes BEFORE baking meters (in raw FBX local space)
    sig_to_canonical = {}  # sig -> (canonical_mesh, canonical_center)
    mesh_remap = {}        # old_mesh -> (canonical_mesh, delta_center_local)
    merged_mesh_count = 0
    merged_tris_saved = 0

    for mesh in list(bpy.data.meshes):
        if mesh.users == 0:
            continue
        sig, center = mesh_geometry_fingerprint(mesh)
        if sig is None:
            continue
        if sig not in sig_to_canonical:
            sig_to_canonical[sig] = (mesh, center)
            mesh_remap[mesh] = (mesh, mathutils.Vector((0.0, 0.0, 0.0)))
        else:
            canon_mesh, canon_center = sig_to_canonical[sig]
            delta = center - canon_center  # v_old = v_canon + delta
            mesh_remap[mesh] = (canon_mesh, delta)
            merged_mesh_count += 1
            merged_tris_saved += len(mesh.polygons)

    for obj, mw in list(obj_world_mats.items()):
        old_mesh = obj.data
        if old_mesh in mesh_remap:
            canon_mesh, delta = mesh_remap[old_mesh]
            if canon_mesh is not old_mesh:
                obj.data = canon_mesh
                # Compensate pivot offset: mw @ (v_canon + delta) = (mw @ T(delta)) @ v_canon
                obj_world_mats[obj] = mw @ mathutils.Matrix.Translation(delta)

    # Remove orphaned duplicate meshes
    for mesh in list(bpy.data.meshes):
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)

    print(f"[build-emerald-square] Merged {merged_mesh_count} duplicate meshes, saved {merged_tris_saved:,} unique tris")

    # 5. Apply targeted high-poly prop decimation on canonical meshes
    for mesh in list(bpy.data.meshes):
        rep = mesh_rep_name.get(mesh, mesh.name)
        for prefix, ratio in DECIMATE_RULES:
            if rep.startswith(prefix) and len(mesh.polygons) >= 4000:
                decimate_mesh_inplace(mesh, ratio, f"{rep} ({mesh.name})")
                break

    # 6. Bake real-world meters (Root_M = rotX(+90) @ scale(0.01)) into every canonical mesh
    #    and for SpeedTree upright trees (Japanese_Maple, etc.), ALSO bake their representative
    #    non-yaw local orientation + scale into the canonical mesh so every tree instance has
    #    upright Z-Up geometry & scale ~ (1, 1, 1) (required for Octahedral Impostor lockstep!).
    mesh_extra_bake = {}
    for obj, mw in obj_world_mats.items():
        mesh = obj.data
        if mesh in mesh_extra_bake:
            continue
        rep = mesh_rep_name.get(mesh, mesh.name)
        if any(rep.startswith(p) for p in TREE_SPECIES_PREFIXES):
            # After root_m baking, instance matrix is mw @ root_m_inv. Decompose its 3x3 linear part
            # and keep only yaw around Z on instances, baking pitch/roll + scale into canonical mesh!
            m_meter = mw @ root_m_inv
            _t, rot_q, scl = m_meter.decompose()
            eul = rot_q.to_euler("XYZ")
            yaw_only = mathutils.Euler((0.0, 0.0, eul.z), "XYZ").to_matrix().to_4x4()
            # Residual linear transform to bake into mesh: yaw_only^-1 @ R @ S
            lin_full = rot_q.to_matrix().to_4x4() @ mathutils.Matrix.Diagonal((scl.x, scl.y, scl.z, 1.0))
            bake_lin = yaw_only.inverted() @ lin_full
            mesh_extra_bake[mesh] = bake_lin

    for mesh in bpy.data.meshes:
        extra = mesh_extra_bake.get(mesh)
        total_bake = (extra @ root_m) if extra is not None else root_m
        mesh.transform(total_bake)
        mesh.update()
        # Give mesh a clean descriptive name
        rep = mesh_rep_name.get(mesh, mesh.name)
        clean = "".join(c if c.isalnum() or c == "_" else "_" for c in rep)
        mesh.name = f"M_{clean[:40]}"

    for obj in list(obj_world_mats.keys()):
        extra = mesh_extra_bake.get(obj.data)
        total_bake_inv = (root_m_inv @ extra.inverted()) if extra is not None else root_m_inv
        obj_world_mats[obj] = obj_world_mats[obj] @ total_bake_inv

    # 7. Extract canonical block templates as lists of (mesh, local_matrix_in_block, orig_obj_name)
    block_centers = {
        "Sheleg":     mathutils.Vector(( 38.375,  38.365, 0.0)),  # fixes -0.01m Y offset!
        "KwowCoffee": mathutils.Vector((-38.375,  38.375, 0.0)),
        "ToyHotel":   mathutils.Vector(( 38.375, -38.375, 0.0)),
        "Park":       mathutils.Vector((-38.375, -38.375, 0.0)),
    }
    templates = {k: [] for k in ("Sheleg", "KwowCoffee", "ToyHotel", "Park", "EndCap", "EndCapCorner")}

    endcap_seen = []   # dedup overlapping copies inside canonical EndCap strip
    corner_seen = []

    for obj, mw in obj_world_mats.items():
        rname = root_of(obj).name
        if rname in block_centers:
            shift = mathutils.Matrix.Translation(-block_centers[rname])
            templates[rname].append((obj.data, shift @ mw, obj.name))
        elif rname == "EndCap":
            # Canonical clean West-South strip: X < -76.5, Y in [-77.2, 0.4]
            cx, cy, cz = obj_world_centers[obj]
            if cx < -76.5 and -77.2 <= cy <= 0.4:
                # Guard against duplicate overlapping props (e.g. duplicate maples/roads)
                dup = False
                for smesh, sx, sy, sz in endcap_seen:
                    if smesh == obj.data and math.hypot(cx - sx, cy - sy) < 0.2 and abs(cz - sz) < 0.2:
                        dup = True
                        break
                if not dup:
                    endcap_seen.append((obj.data, cx, cy, cz))
                    shift = mathutils.Matrix.Translation(mathutils.Vector((76.75, 38.375, 0.0)))
                    templates["EndCap"].append((obj.data, shift @ mw, obj.name))
        elif rname == "EndCapCorner":
            # Canonical SW corner: X < -76.5, Y < -76.5
            cx, cy, cz = obj_world_centers[obj]
            if cx < -76.5 and cy < -76.5:
                dup = False
                for smesh, sx, sy, sz in corner_seen:
                    if smesh == obj.data and math.hypot(cx - sx, cy - sy) < 0.2 and abs(cz - sz) < 0.2:
                        dup = True
                        break
                if not dup:
                    corner_seen.append((obj.data, cx, cy, cz))
                    shift = mathutils.Matrix.Translation(mathutils.Vector((76.75, 76.75, 0.0)))
                    templates["EndCapCorner"].append((obj.data, shift @ mw, obj.name))

    for k, items in templates.items():
        print(f"  [template] {k:13s}: {len(items):3d} objects")
    assert len(templates["EndCap"]) >= 10, f"Unexpected EndCap template count: {len(templates['EndCap'])}"
    assert len(templates["EndCapCorner"]) >= 3, f"Unexpected EndCapCorner template count: {len(templates['EndCapCorner'])}"

    # Compute local-space bbox / bounding sphere for every unique mesh (for tree impostors & lamp anchors)
    mesh_local_bounds = {}
    for mesh in bpy.data.meshes:
        n_v = len(mesh.vertices)
        if n_v == 0:
            continue
        coords = np.empty(n_v * 3, dtype=np.float32)
        mesh.vertices.foreach_get("co", coords)
        pts = coords.reshape((n_v, 3))
        bmin = pts.min(axis=0)
        bmax = pts.max(axis=0)
        c = 0.5 * (bmin + bmax)
        r = float(np.sqrt(((pts - c) ** 2).sum(axis=1)).max())
        mesh_local_bounds[mesh] = {
            "min": [float(bmin[0]), float(bmin[1]), float(bmin[2])],
            "max": [float(bmax[0]), float(bmax[1]), float(bmax[2])],
            "center": [float(c[0]), float(c[1]), float(c[2])],
            "radius": r,
            # Top-lamp emission anchor (85% up height, centered in XY)
            "lampAnchorLocal": mathutils.Vector((float(c[0]), float(c[1]), float(bmin[2] + 0.88 * (bmax[2] - bmin[2])))),
        }

    # Clear all original 2x2 objects from scene; keep canonical meshes & materials alive
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)

    # 8. Assemble full 6x6 city + 24 EndCap + 4 EndCapCorner via pure instancing!
    collection = bpy.context.scene.collection
    lamp_anchors = []          # EEngine Y-Up meters
    park_lawn_tris_world = []  # EEngine Y-Up (x, z) triangles across BOTH central Park blocks
    inst_count = 0
    used_meshes = set()

    def place_template(tmpl_name, tx, ty, rot_deg, tag):
        nonlocal inst_count
        block_m = (
            mathutils.Matrix.Translation(mathutils.Vector((tx, ty, 0.0)))
            @ mathutils.Matrix.Rotation(math.radians(rot_deg), 4, "Z")
        )
        for idx, (mesh, local_m, orig_name) in enumerate(templates[tmpl_name]):
            mw = block_m @ local_m
            obj = bpy.data.objects.new(f"{tag}_{idx}", mesh)
            obj.matrix_world = mw
            collection.objects.link(obj)
            used_meshes.add(mesh)
            inst_count += 1
            lamp_kind = classify_lamp_fixture(orig_name)
            if lamp_kind and mesh in mesh_local_bounds:
                p_world = mw @ mesh_local_bounds[mesh]["lampAnchorLocal"]
                lamp_anchors.append({
                    "kind": lamp_kind,
                    "pos": blender_to_eengine_point(p_world),
                })

        if tmpl_name == "Park":
            rot_m = mathutils.Matrix.Rotation(math.radians(rot_deg), 4, "Z")
            for tri in park_lawn_tris_local:
                pts_ee = []
                for k in range(0, 6, 2):
                    p = block_m @ mathutils.Vector((tri[k], tri[k + 1], 0.0))
                    # EEngine XZ = (p.x, -p.y)
                    pts_ee.extend([round(float(p.x), 3), round(float(-p.y), 3)])
                park_lawn_tris_world.append(pts_ee)

    # 36 core city blocks
    for gy in range(6):
        for gx in range(6):
            btype, rot_deg = CITY_GRID_6X6[gy][gx]
            tx = (gx - 2.5) * BLOCK_SIZE
            ty = (gy - 2.5) * BLOCK_SIZE
            place_template(btype, tx, ty, rot_deg, f"B{gx}_{gy}_{btype[:3]}")

    # 24 EndCap edge strips (6 West, 6 East, 6 South, 6 North)
    half_grid = 3.0 * BLOCK_SIZE  # 230.25 m
    for g in range(6):
        coord = (g - 2.5) * BLOCK_SIZE
        place_template("EndCap", -half_grid, coord, 0,    f"EC_W{g}")
        place_template("EndCap",  half_grid, coord, 180,  f"EC_E{g}")
        place_template("EndCap",  coord, -half_grid, 90,  f"EC_S{g}")
        place_template("EndCap",  coord,  half_grid, -90, f"EC_N{g}")

    # 4 EndCapCorner modules
    place_template("EndCapCorner", -half_grid, -half_grid, 0,   "ECC_SW")
    place_template("EndCapCorner",  half_grid, -half_grid, 90,  "ECC_SE")
    place_template("EndCapCorner",  half_grid,  half_grid, 180, "ECC_NE")
    place_template("EndCapCorner", -half_grid,  half_grid, -90, "ECC_NW")

    # Purge any unused meshes/materials before export
    for mesh in list(bpy.data.meshes):
        if mesh not in used_meshes:
            bpy.data.meshes.remove(mesh)
    active_mats = set()
    for mesh in used_meshes:
        for m in mesh.materials:
            if m:
                active_mats.add(m.name)

    unique_tris = sum(len(m.polygons) for m in used_meshes)
    instanced_tris = sum(len(o.data.polygons) for o in collection.objects if o.type == "MESH")
    print(f"[build-emerald-square] 6x6 city assembled:")
    print(f"  Unique meshes:      {len(used_meshes)}")
    print(f"  Total instances:    {inst_count}")
    print(f"  Unique triangles:   {unique_tris:,}")
    print(f"  Instanced tris:     {instanced_tris:,}")
    print(f"  Active materials:   {len(active_mats)}")
    print(f"  Lamp anchors:       {len(lamp_anchors)}")
    print(f"  Park lawn tris:     {len(park_lawn_tris_world)}")

    # Identify tree species meshes for Octahedral Impostor baking
    tree_meshes = {}
    for mesh in used_meshes:
        rep = mesh_rep_name.get(mesh, mesh.name)
        for prefix, sp_name in TREE_SPECIES_PREFIXES.items():
            if rep.startswith(prefix):
                b = mesh_local_bounds[mesh]
                # Convert Blender local center to EEngine Y-Up local center
                c_b = mathutils.Vector(b["center"])
                tree_meshes[mesh.name] = {
                    "species": sp_name,
                    "repName": rep,
                    "tris": len(mesh.polygons),
                    "centerEE": blender_to_eengine_point(c_b),
                    "radius": round(b["radius"], 4),
                    "materials": [m.name if m else "" for m in mesh.materials],
                }
                break

    # 9. Export geometry-only GLB (materials are stubs; Node.js prepare.mjs injects exact PBR + PNGs)
    print(f"[build-emerald-square] Exporting GLB -> {out_glb}")
    bpy.ops.export_scene.gltf(
        filepath=out_glb,
        export_format="GLB",
        use_selection=False,
        export_apply=False,
        export_texcoords=True,
        export_normals=True,
        export_tangents=False,       # EEngine cooker computes MikkTSpace tangents deterministically
        export_vertex_color="NONE",
        export_materials="EXPORT",
        export_image_format="NONE",
        export_yup=True,
        export_cameras=False,
        export_lights=False,
        export_animations=False,
    )

    # Save metadata JSON
    meta = {
        "schema": "eengine-emerald-square-raw-meta-v1",
        "blockSizeMeters": BLOCK_SIZE,
        "gridDims": [6, 6],
        "worldSizeMeters": round(6 * BLOCK_SIZE + 2 * 38.375, 2),
        "cityGrid": CITY_GRID_6X6,
        "stats": {
            "uniqueMeshes": len(used_meshes),
            "totalInstances": inst_count,
            "uniqueTriangles": unique_tris,
            "instancedTriangles": instanced_tris,
            "activeMaterials": len(active_mats),
            "mergedDuplicateMeshes": merged_mesh_count,
            "mergedTrianglesSaved": merged_tris_saved,
            "removedHighPolyGrassObjects": removed_grass,
        },
        "canonicalMaterials": {k: v for k, v in canonical_mat_table.items() if k in active_mats},
        "treeMeshes": tree_meshes,
        "lampAnchors": lamp_anchors,
        "parkLawnBoundsEE": {
            "minX": -76.75,
            "maxX": 76.75,
            "minZ": 0.0,
            "maxZ": 76.75,
        },
        "parkLawnTrianglesEE": park_lawn_tris_world,
    }
    with open(out_meta, "w", encoding="utf-8") as f:
        json.dump(meta, f)
    print(f"[build-emerald-square] Wrote metadata -> {out_meta} ({os.path.getsize(out_meta) / 1024:.1f} KiB)")


if __name__ == "__main__":
    main()
