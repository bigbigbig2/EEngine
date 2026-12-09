"""
Pure-Photogrammetry Open-World Zone Builder for Procedural Frontier 2.0 (1,024m Alpine Lake Valley).

ZERO whitebox primitive landmarks (no cube dams, no ping-pong radomes, no empty concrete pads):
  1. Zone 1B · Outpost North Logistics Annex (`modular_factory_facade` + `large_iron_gate`)
  2. Zone 2  · Mirror Lake Waterfront Boathouse (`modular_factory_facade`), Real 29m Timber Pier
               with T-Head (`modular_wooden_pier`), Glowing Lanterns (`wooden_lantern_01`) &
               Dark Ink-Emerald Glossy Lake + Sloped Glacial Creek Water Surfaces
  3. Zone 3  · Old Stone Bastion Lookout Ruin (`modular_fort_01` round stone keep, arched gate,
               curtain walls, stone walkway & stairs overlooking Mirror Lake)
  4. Zone 4  · Maple Hollow Two-Story Alpine Ranger Lodge (`modular_urban_apartments_facade`)
               & Double-Wide Glacial Creek Timber Trestle Bridge (`modular_wooden_pier`)
  5. Outer Vista Cascade Mountain Ring (`r = 505m -> 1,880m`) seamlessly stitched to the 1,024m
               eroded terrain perimeter with ridged granite peaks + dedicated alpine rock/snow PBR map.
"""

import math
import bpy
import bmesh
import numpy as np
from mathutils import Vector, Matrix, Euler


def _ensure_upward_triangles(verts_bl, tris):
    """Guarantees every triangle normal points +Z (Blender Up = glTF +Y) so opaque water is NEVER backface-culled!"""
    fixed = []
    for a, b, c in tris:
        va = verts_bl[a]
        vb = verts_bl[b]
        vc = verts_bl[c]
        nz = (vb[0] - va[0]) * (vc[1] - va[1]) - (vb[1] - va[1]) * (vc[0] - va[0])
        if nz < 0.0:
            fixed.append((a, c, b))
        else:
            fixed.append((a, b, c))
    return fixed


def _build_indexed_mesh(name, verts_bl, tris, uvs_per_vert, mat, smooth=True):
    me = bpy.data.meshes.new(name)
    me.vertices.add(len(verts_bl))
    me.vertices.foreach_set("co", np.asarray(verts_bl, dtype=np.float32).ravel())
    flat_idx = np.asarray(tris, dtype=np.int32).ravel()
    me.loops.add(len(flat_idx))
    me.loops.foreach_set("vertex_index", flat_idx)
    me.polygons.add(len(tris))
    me.polygons.foreach_set("loop_start", np.arange(0, len(flat_idx), 3, dtype=np.int32))
    me.polygons.foreach_set("loop_total", np.full(len(tris), 3, dtype=np.int32))
    me.polygons.foreach_set("use_smooth", np.full(len(tris), bool(smooth), dtype=bool))
    uv_l = me.uv_layers.new(name="UVMap")
    uv_arr = np.asarray(uvs_per_vert, dtype=np.float32)
    uv_l.data.foreach_set("uv", uv_arr[flat_idx].ravel())
    me.materials.append(mat)
    me.update()
    return me


def _local_to_world_xz(cx, cz, lx, lz, yaw):
    """Exact inverse of Blender Euler((0,0,yaw)) on w2b(x,y,z)=(x,-z,y): local +Z maps to (+sin, +cos)."""
    c = math.cos(yaw)
    s = math.sin(yaw)
    return cx + lx * c + lz * s, cz - lx * s + lz * c


def _extract_facade_protos(ctx, model_id, piece_names, prefix, glass_substr=None):
    objs = ctx["import_gltf_objects"](model_id)
    by_name = {o.name: o for o in objs}
    if glass_substr:
        for m in bpy.data.materials:
            if glass_substr in m.name.lower():
                ctx["tune_glass_material"](m, tint=(0.03, 0.045, 0.058, 1.0), alpha=0.38, roughness=0.05, metallic=0.08)
    protos = {}
    for pname in piece_names:
        src = by_name.get(pname)
        assert src is not None, f"Missing {model_id} piece '{pname}'"
        me = src.data.copy()
        me.name = f"{prefix}_{pname}"
        _, rot, scl = src.matrix_world.decompose()
        rs_mat = rot.to_matrix().to_4x4() @ Matrix.Diagonal((scl.x, scl.y, scl.z, 1.0))
        me.transform(rs_mat)
        me.update()
        protos[pname] = me
    ctx["remove_objects"](objs)
    return protos


def _build_modular_building(
    ctx,
    col,
    tag,
    cx,
    base_y,
    cz,
    yaw,
    nx_bays,
    nz_bays,
    floors,
    protos,
    bay_map,
    mat_foundation,
    mat_roof,
    mat_interior,
    mat_fluor,
    has_dado=False,
    gabled_roof=False,
    mat_trim=None,
):
    """
    Assembles a 100% watertight, 4-walled, roofed, enclosed-interior, warm-lit building from
    Poly Haven 3m x 3m modular facade kits (`modular_factory_facade` or `modular_urban_apartments_facade`)
    oriented cleanly at arbitrary world `yaw` with a deep retaining concrete foundation plinth!
    """
    place = ctx["place_instance"]
    make_box = ctx["make_box_uv_mesh"]
    W = nx_bays * 3.0
    D = nz_bays * 3.0
    H = floors * 3.0
    hx = W * 0.5
    hz = D * 0.5

    # Deep retaining foundation plinth (-2.2m below floor) so zero corners ever float on sloped terrain!
    plinth_me = make_box(f"{tag}_plinth", W + 0.9, D + 0.9, 2.30, mat_foundation, uv_tile=2.5, bevel_w=0.04)
    place(f"{tag}_plinth", plinth_me, cx, base_y - 2.24, cz, yaw=yaw, col=col)

    def place_bay(piece_key, lx, ly, lz, local_yaw_deg, suffix):
        pname = bay_map.get(piece_key, piece_key)
        me = protos.get(pname)
        if me is None:
            return
        wx, wz = _local_to_world_xz(cx, cz, lx, lz, yaw)
        place(f"{tag}_{suffix}", me, wx, base_y + ly, wz, yaw=yaw + math.radians(local_yaw_deg), col=col)

    # Emit 4 exterior walls per floor
    for fl in range(floors):
        ly = fl * 3.0
        # South wall (lz = +hz, local yaw 0)
        for i in range(nx_bays):
            lx = -hx + (i + 1) * 3.0
            is_door = fl == 0 and i == bay_map.get("front_door_bay", 0)
            is_garage = fl == 0 and bay_map.get("garage_bay") is not None and i == bay_map["garage_bay"]
            skip_garage_left = fl == 0 and bay_map.get("garage_bay") is not None and i == bay_map["garage_bay"] - 1
            if skip_garage_left:
                pass
            elif is_garage:
                place_bay("wall_garage", lx, ly, hz, 0, f"s{fl}_{i}_wg")
                place_bay("door_garage", lx, ly, hz, 0, f"s{fl}_{i}_dg")
            elif is_door:
                place_bay("wall_door", lx, ly, hz, 0, f"s{fl}_{i}_wd")
                place_bay("door", lx, ly, hz, 0, f"s{fl}_{i}_dd")
                if has_dado:
                    place_bay("dado_door", lx, ly, hz, 0, f"s{fl}_{i}_dadd")
            else:
                wkey = "wall_win_dbl" if (fl == 1 and 0 < i < nx_bays - 1 and "wall_win_dbl" in bay_map) else "wall_win"
                pkey = "win_dbl" if wkey == "wall_win_dbl" else "win"
                place_bay(wkey, lx, ly, hz, 0, f"s{fl}_{i}_w")
                place_bay(pkey, lx, ly, hz, 0, f"s{fl}_{i}_p")
                if fl == 0:
                    place_bay("base", lx, ly, hz, 0, f"s{fl}_{i}_b")
                    if has_dado:
                        place_bay("dado", lx, ly, hz, 0, f"s{fl}_{i}_da")
            if fl == floors - 1:
                if fl > 0:
                    place_bay("cornice", lx, ly, hz, 0, f"s_c_{i}")
                place_bay("crown", lx, H, hz, 0, f"s_cr_{i}")

        # East wall (lx = +hx, local yaw +90)
        for i in range(nz_bays):
            lz = -hz + i * 3.0
            use_solid = fl == 0 and (i % 2 == 1) and nz_bays >= 3
            if use_solid:
                place_bay("wall_solid", hx, ly, lz, 90, f"e{fl}_{i}_ws")
            else:
                place_bay("wall_win", hx, ly, lz, 90, f"e{fl}_{i}_w")
                place_bay("win", hx, ly, lz, 90, f"e{fl}_{i}_p")
            if fl == 0:
                place_bay("base", hx, ly, lz, 90, f"e{fl}_{i}_b")
                if has_dado:
                    place_bay("dado", hx, ly, lz, 90, f"e{fl}_{i}_da")
            if fl == floors - 1:
                if fl > 0:
                    place_bay("cornice", hx, ly, lz, 90, f"e_c_{i}")
                place_bay("crown", hx, H, lz, 90, f"e_cr_{i}")

        # North wall (lz = -hz, local yaw 180)
        for i in range(nx_bays):
            lx = -hx + i * 3.0
            if fl == 0 and (i == 0 or i == nx_bays - 1):
                place_bay("wall_solid", lx, ly, -hz, 180, f"n{fl}_{i}_ws")
            else:
                place_bay("wall_win", lx, ly, -hz, 180, f"n{fl}_{i}_w")
                place_bay("win", lx, ly, -hz, 180, f"n{fl}_{i}_p")
            if fl == 0:
                place_bay("base", lx, ly, -hz, 180, f"n{fl}_{i}_b")
                if has_dado:
                    place_bay("dado", lx, ly, -hz, 180, f"n{fl}_{i}_da")
            if fl == floors - 1:
                if fl > 0:
                    place_bay("cornice", lx, ly, -hz, 180, f"n_c_{i}")
                place_bay("crown", lx, H, -hz, 180, f"n_cr_{i}")

        # West wall (lx = -hx, local yaw -90)
        for i in range(nz_bays):
            lz = -hz + (i + 1) * 3.0
            place_bay("wall_win", -hx, ly, lz, -90, f"w{fl}_{i}_w")
            place_bay("win", -hx, ly, lz, -90, f"w{fl}_{i}_p")
            if fl == 0:
                place_bay("base", -hx, ly, lz, -90, f"w{fl}_{i}_b")
                if has_dado:
                    place_bay("dado", -hx, ly, lz, -90, f"w{fl}_{i}_da")
            if fl == floors - 1:
                if fl > 0:
                    place_bay("cornice", -hx, ly, lz, -90, f"w_c_{i}")
                place_bay("crown", -hx, H, lz, -90, f"w_cr_{i}")

        # 4 Corner pilasters sealing every vertical seam cleanly!
        for ci, (clx, clz, cyaw) in enumerate([
            (hx, hz, 0),
            (hx, -hz, 90),
            (-hx, -hz, 180),
            (-hx, hz, -90),
        ]):
            place_bay("pier_corner", clx, ly, clz, cyaw, f"cp{fl}_{ci}")

    # Interior floor slabs, FULL enclosed dark room core (zero diagonal see-through out back windows!) & roof
    if floors >= 2:
        fl2_me = make_box(f"{tag}_floor2", W - 0.45, D - 0.45, 0.22, mat_interior, uv_tile=3.0)
        place(f"{tag}_floor2", fl2_me, cx, base_y + 2.86, cz, yaw=yaw, col=col)

    # Full enclosed dark room core recessed 0.72m inside the glazing so windows have real dark interior depth from ALL angles!
    core_me = make_box(f"{tag}_interior_core", max(1.0, W - 1.45), max(1.0, D - 1.45), H - 0.36, mat_interior, uv_tile=3.0)
    place(f"{tag}_interior_core", core_me, cx, base_y + 0.06, cz, yaw=yaw, col=col)

    if gabled_roof:
        # Authentic Pacific Northwest pitched corrugated metal lodge roof + deep overhanging eaves + stone chimney!
        trim_mat = mat_trim or mat_interior
        eave_x = W + 1.55
        eave_z = D + 1.45
        ridge_h = 2.45
        half_ex = eave_x * 0.5
        half_ez = eave_z * 0.5
        slope_len = math.hypot(half_ez, ridge_h)
        slope_ang = math.atan2(ridge_h, half_ez)
        # Flat attic ceiling cap sealing top of crown wall
        cap_me = make_box(f"{tag}_attic_cap", W + 0.20, D + 0.20, 0.24, trim_mat, uv_tile=2.5)
        place(f"{tag}_attic_cap", cap_me, cx, base_y + H - 0.14, cz, yaw=yaw, col=col)
        # Two pitched roof slopes (South +Z and North -Z slopes)
        for side_tag, side_s in (("s", 1.0), ("n", -1.0)):
            panel_me = make_box(f"{tag}_gable_roof_{side_tag}", eave_x, slope_len + 0.20, 0.16, mat_roof, uv_tile=3.2, bevel_w=0.02)
            # Local midpoint of slope panel in glTF (lx=0, ly=H + ridge_h*0.5, lz=side_s*half_ez*0.5)
            wx_r, wz_r = _local_to_world_xz(cx, cz, 0.0, side_s * half_ez * 0.5, yaw)
            place(
                f"{tag}_gable_roof_{side_tag}",
                panel_me,
                wx_r,
                base_y + H + ridge_h * 0.50 - 0.08,
                wz_r,
                yaw=yaw,
                pitch=side_s * slope_ang,
                col=col,
            )
        # Ridge cap beam & gable-end triangular infill walls (East +X and West -X)
        ridge_me = make_box(f"{tag}_ridge_cap", eave_x + 0.12, 0.32, 0.22, trim_mat, uv_tile=2.0, bevel_w=0.02)
        place(f"{tag}_ridge_cap", ridge_me, cx, base_y + H + ridge_h - 0.04, cz, yaw=yaw, col=col)
        # Triangular gable end walls closing East & West attic ends cleanly
        for end_tag, gx_loc in (("e", hx - 0.18), ("w", -hx + 0.18)):
            g_verts = [
                (gx_loc, -hz, 0.0),
                (gx_loc, hz, 0.0),
                (gx_loc, 0.0, ridge_h),
                (gx_loc - (0.36 if gx_loc > 0 else -0.36), -hz, 0.0),
                (gx_loc - (0.36 if gx_loc > 0 else -0.36), hz, 0.0),
                (gx_loc - (0.36 if gx_loc > 0 else -0.36), 0.0, ridge_h),
            ]
            # Convert to Blender local coords (x, -z, y) -> already centered at (0,0,0), place at (cx, base_y+H, cz)
            g_tris = [(0, 1, 2), (3, 5, 4), (0, 2, 5), (0, 5, 3), (1, 4, 5), (1, 5, 2)]
            g_uvs = [(0.0, 0.0), (2.5, 0.0), (1.25, 1.0), (0.0, 0.0), (2.5, 0.0), (1.25, 1.0)]
            g_me = _build_indexed_mesh(f"{tag}_gable_end_{end_tag}", g_verts, g_tris, g_uvs, trim_mat, smooth=False)
            place(f"{tag}_gable_end_{end_tag}", g_me, cx, base_y + H + 0.04, cz, yaw=yaw, col=col)
        # Sturdy stone/concrete lodge chimney rising cleanly above the pitched roof!
        ch_wx, ch_wz = _local_to_world_xz(cx, cz, -hx + 2.2, -hz * 0.42, yaw)
        chim_me = make_box(f"{tag}_chimney", 1.05, 1.05, ridge_h + 1.35, mat_foundation, uv_tile=1.4, bevel_w=0.04)
        place(f"{tag}_chimney", chim_me, ch_wx, base_y + H, ch_wz, yaw=yaw, col=col)
        chim_cap = make_box(f"{tag}_chimney_cap", 1.24, 1.24, 0.14, trim_mat, uv_tile=1.2, bevel_w=0.02)
        place(f"{tag}_chimney_cap", chim_cap, ch_wx, base_y + H + ridge_h + 1.35, ch_wz, yaw=yaw, col=col)
    else:
        roof_me = make_box(f"{tag}_roof_deck", W - 0.20, D - 0.20, 0.30, mat_roof, uv_tile=3.5)
        place(f"{tag}_roof_deck", roof_me, cx, base_y + H - 0.26, cz, yaw=yaw, col=col)

    # Warm interior ceiling strips visible cleanly between glazing and interior core!
    n_lights = max(2, nx_bays - 1)
    for fi in range(n_lights):
        lx = -hx + (fi + 1) * (W / (n_lights + 1))
        wx, wz = _local_to_world_xz(cx, cz, lx, hz - 0.42, yaw)
        fl_me = make_box(f"{tag}_fluor_{fi}", 1.5, 0.14, 0.08, mat_fluor, uv_tile=1.0)
        place(f"{tag}_fluor_{fi}", fl_me, wx, base_y + H - 0.44, wz, yaw=yaw, col=col)


def _strip_inner_bridge_bollards(src_me, name, strip_side):
    """
    Creates a clean double-wide bridge lane half from a `modular_wooden_pier_section` by removing
    ONLY the above-deck mooring bollards (`z > 0.03`) along the inner roadway seam (`strip_side > 0`
    removes `x > +0.35` for the Left lane; `strip_side < 0` removes `x < -0.35` for the Right lane).
    Keeps 100% of underwater supporting pilings AND outer guard posts intact!
    """
    me = src_me.copy()
    me.name = name
    pole_slots = {i for i, m in enumerate(me.materials) if m and "pole" in m.name.lower()}
    if not pole_slots:
        return me
    bm = bmesh.new()
    bm.from_mesh(me)
    del_faces = []
    for f in bm.faces:
        if f.material_index not in pole_slots:
            continue
        c = f.calc_center_median()
        if c.z > 0.03 and ((strip_side > 0 and c.x > 0.35) or (strip_side < 0 and c.x < -0.35)):
            del_faces.append(f)
    if del_faces:
        bmesh.ops.delete(bm, geom=del_faces, context="FACES")
    bm.to_mesh(me)
    bm.free()
    me.update()
    return me


def _build_flat_deck_only(src_me, name):
    """Extracts ONLY the weathered horizontal timber plank deck & joists (`z in [-0.45, +0.08]`) for ramps & boardwalks."""
    me = src_me.copy()
    me.name = name
    pole_slots = {i for i, m in enumerate(me.materials) if m and "pole" in m.name.lower()}
    bm = bmesh.new()
    bm.from_mesh(me)
    del_faces = [f for f in bm.faces if f.material_index in pole_slots or f.calc_center_median().z > 0.08]
    if del_faces:
        bmesh.ops.delete(bm, geom=del_faces, context="FACES")
    bm.to_mesh(me)
    bm.free()
    me.update()
    return me


def _load_pier_sections(ctx):
    """
    Loads Poly Haven `modular_wooden_pier` 2K kit and normalizes every modular deck bay so:
      - Centerline X = 0 (width 2.50m)
      - Walking deck top = local Blender Z = 0.0
      - Underwater pilings extend deep down to -7.8m so Mirror Lake's main pier & T-head wings
        NEVER float above deep lakebed water!
      - Also builds bollard-free Left/Right double-wide bridge halves (`bridge_L_*`, `bridge_R_*`)
        and flat timber plank ramps (`deck_only`) for obstacle-free roadways & boathouse approaches!
    """
    objs = ctx["import_gltf_objects"]("modular_wooden_pier")
    by_name = {o.name: o for o in objs}
    sections = {}
    for key in ("modular_wooden_pier_section_01", "modular_wooden_pier_section_02", "modular_wooden_pier_section_03", "modular_wooden_pier_section_04"):
        src = by_name.get(key)
        assert src is not None, f"Missing modular_wooden_pier piece {key}"
        me = src.data.copy()
        me.name = f"proto_{key}"
        _, rot, scl = src.matrix_world.decompose()
        rs_mat = rot.to_matrix().to_4x4() @ Matrix.Diagonal((scl.x, scl.y, scl.z, 1.0))
        me.transform(rs_mat)
        n_v = len(me.vertices)
        co = np.empty(n_v * 3, dtype=np.float32)
        me.vertices.foreach_get("co", co)
        pts = co.reshape((n_v, 3))
        mn, mx = pts.min(axis=0), pts.max(axis=0)
        # Center X & Y around bay midpoint, and put wooden plank walking surface at EXACT Blender Z = 0.0!
        pts[:, 0] -= 0.5 * (mn[0] + mx[0])
        pts[:, 1] -= 0.5 * (mn[1] + mx[1])
        pts[:, 2] -= 2.65
        # Extend deep underwater piling bottom vertices down by -4.4m so pier & T-head wings anchor solidly into lakebed!
        deep_mask = pts[:, 2] < -2.35
        pts[deep_mask, 2] -= 4.4
        me.vertices.foreach_set("co", pts.ravel())
        me.update()
        me = ctx["decimate_to_target"](me, 7500, key)
        sections[key] = me

    # Build obstacle-free double-wide Timber Creek Bridge halves (ZERO center bollards!) + flat plank ramp
    for idx_k, base_k in enumerate(("modular_wooden_pier_section_01", "modular_wooden_pier_section_02", "modular_wooden_pier_section_03")):
        sections[f"bridge_L_{idx_k}"] = _strip_inner_bridge_bollards(sections[base_k], f"proto_bridge_L_{idx_k}", +1)
        sections[f"bridge_R_{idx_k}"] = _strip_inner_bridge_bollards(sections[base_k], f"proto_bridge_R_{idx_k}", -1)
    sections["deck_only"] = _build_flat_deck_only(sections["modular_wooden_pier_section_01"], "proto_pier_deck_only")

    ctx["remove_objects"](objs)
    return sections


def _load_clean_props(ctx):
    """Loads the newly downloaded lakeside, bastion & lodge storytelling photogrammetry props."""
    props = {}
    load_prop = ctx["load_single_prop_proto"]

    # Glowing wooden lantern (`wooden_lantern_01`) — make inner glass warm emissive amber!
    lan_objs = ctx["import_gltf_objects"]("wooden_lantern_01")
    for m in bpy.data.materials:
        ln = m.name.lower()
        if "wooden_lantern" in ln and ("glass" in ln or "candle" in ln or "lamp" in ln):
            ctx["tune_emissive_lamp_material"](m, color=(1.0, 0.72, 0.30), strength=14.0)
    lan_me = ctx["join_objects_to_single_mesh"](lan_objs, "proto_wooden_lantern_01", recenter_xy=True, ground_z=True)
    ctx["remove_objects"](lan_objs)
    props["wooden_lantern"] = ctx["decimate_to_target"](lan_me, 3500, "wooden_lantern_01")

    # Intact wooden barrels ONLY (skip broken scattered staves `piece01..17`!)
    bar_objs = ctx["import_gltf_objects"]("wooden_barrels_01")
    intact_b = [o for o in bar_objs if "barrel01" in o.name.lower()]
    if not intact_b:
        intact_b = bar_objs[:1]
    bar_me = ctx["join_objects_to_single_mesh"](intact_b, "proto_wooden_barrel_01", recenter_xy=True, ground_z=True)
    ctx["remove_objects"](bar_objs)
    props["wooden_barrel"] = ctx["decimate_to_target"](bar_me, 3500, "wooden_barrel_01")

    props["wooden_crate"] = load_prop("wooden_crate_01", "wooden_crate_01", max_tris=2500)
    props["picnic_table"] = load_prop("wooden_picnic_table", "wooden_picnic_table", max_tris=4000)
    props["lifebuoy"] = load_prop("lifebuoy", "lifebuoy", max_tris=2500)
    props["barrel_stove"] = load_prop("barrel_stove", "barrel_stove", max_tris=4500)

    # Wall street lantern (`street_lamp_02`) — tune glass warm glowing amber!
    sl2_objs = ctx["import_gltf_objects"]("street_lamp_02")
    for m in bpy.data.materials:
        ln = m.name.lower()
        if "street_lamp_02" in ln and ("glass" in ln or "bulb" in ln or "lamp" in ln):
            ctx["tune_emissive_lamp_material"](m, color=(1.0, 0.76, 0.38), strength=12.0)
    sl2_me = ctx["join_objects_to_single_mesh"](sl2_objs, "proto_street_lamp_02", recenter_xy=True, ground_z=True)
    ctx["remove_objects"](sl2_objs)
    props["street_lamp_02"] = ctx["decimate_to_target"](sl2_me, 3500, "street_lamp_02")

    props["large_iron_gate"] = load_prop("large_iron_gate", "large_iron_gate", max_tris=4500)
    return props


def _build_mirror_lake_and_creek_water(ctx, zones_col):
    """
    Builds photorealistic depth-absorbing Pacific Northwest water surfaces with firefly-free SSSR roughness:
      1. Mirror Lake (`mirror_lake_water`, y = 0.0m, 48x48 [0,1] UV grid carrying baked Beer-Lambert
         shallow-to-deep color & shoreline foam + dual-scale world ripples in main.ts; roughness = 0.082
         crosses SSSR's temporal firefly clamp threshold r >= 0.07!).
      2. Glacial Mountain Creek (`glacial_creek_water`, sloped ribbon flowing downhill from +5.4m into Mirror Lake 0.0m).
    Every single triangle is verified upward-facing (+Z Blender = +Y glTF) so single-sided SSSR water NEVER backface-culls!
    """
    tex_ov = ctx["TEX_OVERRIDES"]
    mat_lake_water = ctx["make_pbr_material"](
        "mirror_lake_water",
        diffuse_path=tex_ov["waterLakeAlbedo"],
        normal_path=tex_ov["waterNormal"],
        base_color=(1.0, 1.0, 1.0, 1.0),
        roughness=0.082,
        metallic=0.02,
        double_sided=False,
    )
    mat_creek_water = ctx["make_pbr_material"](
        "glacial_creek_water",
        normal_path=tex_ov["waterNormal"],
        base_color=(0.008, 0.024, 0.024, 1.0),
        roughness=0.086,
        metallic=0.02,
        double_sided=False,
    )

    # 1. Mirror Lake Water Plane (covers x in [52, 325], z in [-295, -25] at exact LAKE_WATER_Y = 0.0m)
    lake_y = float(ctx["CFG"].get("lakeWaterY", 0.0))
    nx, nz = 48, 48
    x0, x1 = 52.0, 325.0
    z0, z1 = -295.0, -25.0
    verts = []
    uvs = []
    for iz in range(nz + 1):
        vz = iz / nz
        wz = z0 + (z1 - z0) * vz
        for ix in range(nx + 1):
            vx = ix / nx
            wx = x0 + (x1 - x0) * vx
            verts.append((wx, -wz, lake_y))
            # Exact [0,1] UV matching `mirror-lake-water-albedo-1024.png` (flip V for Blender bottom-left -> image top-left!)
            uvs.append((vx, 1.0 - vz))
    tris = []
    for iz in range(nz):
        for ix in range(nx):
            i00 = iz * (nx + 1) + ix
            i10 = i00 + 1
            i01 = i00 + (nx + 1)
            i11 = i01 + 1
            tris.append((i00, i01, i10))
            tris.append((i10, i01, i11))
    tris = _ensure_upward_triangles(verts, tris)
    lake_me = _build_indexed_mesh("mirror_lake_water_surface", verts, tris, uvs, mat_lake_water, smooth=True)
    lake_obj = bpy.data.objects.new("mirror_lake_water_surface", lake_me)
    zones_col.objects.link(lake_obj)

    # 2. Sloped Glacial Creek Water Ribbon flowing physically DOWNHILL into Mirror Lake!
    creek_pts = ctx["CFG"].get("creekSamples", [])
    if len(creek_pts) >= 2:
        c_verts = []
        c_uvs = []
        c_tris = []
        dist_acc = 0.0
        for i, p in enumerate(creek_pts):
            px, pz, py, pw = float(p[0]), float(p[1]), float(p[2]), float(p[3])
            if i > 0:
                prev = creek_pts[i - 1]
                dist_acc += math.hypot(px - float(prev[0]), pz - float(prev[1]))
            nxt = creek_pts[min(len(creek_pts) - 1, i + 1)]
            prv = creek_pts[max(0, i - 1)]
            dx = float(nxt[0]) - float(prv[0])
            dz = float(nxt[1]) - float(prv[1])
            ln = max(1e-4, math.hypot(dx, dz))
            nx_v, nz_v = -dz / ln, dx / ln
            half_w = pw * 0.92
            for side_idx, side in enumerate((-1.0, 0.0, 1.0)):
                wx = px + nx_v * side * half_w
                wz = pz + nz_v * side * half_w
                # Slightly crown center and tuck outer edge 12cm below bank gravel so ribbon NEVER pokes out of hillside!
                wy = py - (0.10 if side != 0.0 else 0.0)
                c_verts.append((wx, -wz, wy))
                c_uvs.append(((side * 0.5 + 0.5) * 1.4, dist_acc * 0.085))
            if i > 0:
                r0 = (i - 1) * 3
                r1 = i * 3
                for s in range(2):
                    c_tris.append((r0 + s, r0 + s + 1, r1 + s))
                    c_tris.append((r0 + s + 1, r1 + s + 1, r1 + s))
        c_tris = _ensure_upward_triangles(c_verts, c_tris)
        creek_me = _build_indexed_mesh("glacial_creek_water_surface", c_verts, c_tris, c_uvs, mat_creek_water, smooth=True)
        creek_obj = bpy.data.objects.new("glacial_creek_water_surface", creek_me)
        zones_col.objects.link(creek_obj)


def _build_eroded_vista_mountain_ring(ctx, zones_col):
    """
    Builds a crisp, high-craft Cascade Alpine Outer Mountain Ring (r = 508m -> 1,920m)
    stitched cleanly to the exact perimeter elevations of the 1,024m eroded terrain (ZERO gap!)
    and shaded with a dedicated high-res rocky/gully/crevice-snow PBR texture (albedo + normal map)
    — ZERO smooth white ice-cream mounds!
    """
    tex_ov = ctx["TEX_OVERRIDES"]
    mat_vista = ctx["make_pbr_material"](
        "vista_cascade_mountains",
        diffuse_path=tex_ov["vistaMountainAlbedo"],
        normal_path=tex_ov["vistaMountainNormal"],
        base_color=(1.0, 1.0, 1.0, 1.0),
        roughness=0.92,
        metallic=0.0,
        double_sided=True,
    )

    sample_y = ctx["sample_terrain_y"]
    half_world = ctx["WORLD_SIZE"] * 0.5  # 512.0m
    n_ang = 256
    n_rad = 44

    # Deterministic multi-octave ridged granite peak synthesis for crisp natural Cascade ridgelines (zero pyramid spikes!)
    def hash2(ix, iz):
        v = math.sin(ix * 127.1 + iz * 311.7) * 43758.5453123
        return v - math.floor(v)

    def vnoise(x, z):
        ix, iz = math.floor(x), math.floor(z)
        fx, fz = x - ix, z - iz
        ux = fx * fx * (3.0 - 2.0 * fx)
        uz = fz * fz * (3.0 - 2.0 * fz)
        a = hash2(ix, iz)
        b = hash2(ix + 1, iz)
        c = hash2(ix, iz + 1)
        d = hash2(ix + 1, iz + 1)
        return (a * (1.0 - ux) + b * ux) * (1.0 - uz) + (c * (1.0 - ux) + d * ux) * uz

    def ridged_peaks(x, z):
        amp = 1.0
        freq = 0.00135
        total = 0.0
        norm = 0.0
        wt = 1.0
        for _ in range(5):
            # Softened C1 abs (`sqrt(d^2 + eps)`) eliminates single-vertex geometric pyramid needles!
            d = vnoise(x * freq + 17.3, z * freq - 9.1) * 2.0 - 1.0
            n = 1.0 - math.sqrt(d * d + 0.015)
            n = max(0.0, n)
            n = (n * n) * wt
            wt = max(0.22, min(1.0, n * 1.75))
            total += n * amp
            norm += amp
            freq *= 2.04
            amp *= 0.48
        return total / norm

    # First synthesize (wx, wz, wy) on the polar grid, then apply 2 gentle Laplacian passes on interior rings!
    grid_wx = np.zeros((n_rad + 1, n_ang + 1), dtype=np.float32)
    grid_wz = np.zeros((n_rad + 1, n_ang + 1), dtype=np.float32)
    grid_wy = np.zeros((n_rad + 1, n_ang + 1), dtype=np.float32)

    for ir in range(n_rad + 1):
        tr = ir / n_rad
        t_ease = tr * tr
        for ia in range(n_ang + 1):
            ang = (ia / n_ang) * math.pi * 2.0
            ca, sa = math.cos(ang), math.sin(ang)
            sq_scale = (half_world - 0.8) / max(abs(ca), abs(sa), 1e-4)
            outer_r = 1950.0
            r = sq_scale * (1.0 - t_ease) + outer_r * t_ease
            wx = ca * r
            wz = sa * r

            edge_x = max(-half_world + 1.0, min(half_world - 1.0, ca * sq_scale))
            edge_z = max(-half_world + 1.0, min(half_world - 1.0, sa * sq_scale))
            edge_y = sample_y(edge_x, edge_z)

            if ir == 0:
                wy = edge_y - 0.6
            else:
                north_w = max(0.0, min(1.0, (-sa + 0.35) / 1.15))
                east_w = max(0.0, min(1.0, (ca + 0.20) / 1.10))
                west_w = max(0.0, min(1.0, (-ca + 0.15) / 1.10))
                range_env = 0.28 + 0.72 * max(north_w * 1.08, east_w * 0.88, west_w * 0.82)
                rise = math.sin(min(1.0, tr * 1.15) * math.pi * 0.78)
                ridge = ridged_peaks(wx, wz)
                gully = 1.0 - 0.16 * abs(math.sin(ang * 17.0 + ridge * 5.2))
                peak_h = (60.0 + 340.0 * (ridge ** 1.18) * gully) * range_env * rise
                horizon_taper = 1.0 - 0.38 * max(0.0, (tr - 0.76) / 0.24) ** 2
                wy = edge_y * (1.0 - min(1.0, tr * 2.2)) + (edge_y * 0.45 + peak_h) * min(1.0, tr * 2.2) * horizon_taper
                wy = max(wy, 18.0 * (1.0 - tr))

            grid_wx[ir, ia] = wx
            grid_wz[ir, ia] = wz
            grid_wy[ir, ia] = wy

    # 2 gentle Laplacian passes on rings 2..n_rad-1 to banish any sharp jagged triangle spikes while keeping crisp ridgelines!
    for _ in range(2):
        prev_y = grid_wy.copy()
        for ir in range(2, n_rad):
            for ia in range(n_ang):
                ia_l = (ia - 1) % n_ang
                ia_r = (ia + 1) % n_ang
                grid_wy[ir, ia] = (
                    prev_y[ir, ia] * 0.50
                    + (prev_y[ir - 1, ia] + prev_y[ir + 1, ia] + prev_y[ir, ia_l] + prev_y[ir, ia_r]) * 0.125
                )
            grid_wy[ir, n_ang] = grid_wy[ir, 0]

    verts = []
    uvs = []
    for ir in range(n_rad + 1):
        for ia in range(n_ang + 1):
            wx = float(grid_wx[ir, ia])
            wz = float(grid_wz[ir, ia])
            wy = float(grid_wy[ir, ia])
            verts.append((wx, -wz, wy))
            u = (wx + 2048.0) / 4096.0
            v = 1.0 - (wz + 2048.0) / 4096.0
            uvs.append((max(0.0, min(1.0, u)), max(0.0, min(1.0, v))))

    tris = []
    stride = n_ang + 1
    for ir in range(n_rad):
        for ia in range(n_ang):
            i00 = ir * stride + ia
            i10 = i00 + 1
            i01 = i00 + stride
            i11 = i01 + 1
            tris.append((i00, i10, i11))
            tris.append((i00, i11, i01))
    tris = _ensure_upward_triangles(verts, tris)
    me = _build_indexed_mesh("vista_cascade_mountain_ring", verts, tris, uvs, mat_vista, smooth=True)
    obj = bpy.data.objects.new("vista_cascade_mountain_ring", me)
    zones_col.objects.link(obj)


def build_pure_photogrammetry_zones(ctx):
    """
    Main entry point invoked from `assemble-frontier.py` after Outpost Alpha core is constructed.
    Builds Zones 1B, 2, 3, 4, Mirror Lake + Creek Water, and the Eroded Outer Mountain Ring.
    """
    print("[pure-scan-zones] Building 100% real-photogrammetry valley zones (Annex, Mirror Lake Pier+Boathouse, Stone Bastion, Maple Lodge, Creek Bridge, Vista Peaks)...")
    root_col = ctx["root_col"]
    zones_col = bpy.data.collections.new("ValleyZones")
    root_col.children.link(zones_col)

    place = ctx["place_instance"]
    make_box = ctx["make_box_uv_mesh"]
    sample_y = ctx["sample_terrain_y"]
    lights = ctx["LIGHT_ANCHORS"]
    fac_protos = ctx["fac_protos"]
    mat_asphalt = ctx["mat_asphalt"]
    mat_concrete = ctx["mat_concrete"]
    mat_corrugated = ctx["mat_corrugated"]
    mat_interior = ctx["mat_interior_wall"]
    mat_fluor = ctx["mat_fluor_warm"]

    # Load all newly downloaded studio photogrammetry kits once and reuse!
    pier_secs = _load_pier_sections(ctx)
    props = _load_clean_props(ctx)

    # -----------------------------------------------------------------------
    # ZONE 1B · OUTPOST NORTH LOGISTICS ANNEX (Real `modular_factory_facade` + `large_iron_gate`)
    # -----------------------------------------------------------------------
    poi_annex = ctx["CFG"]["poiSpecs"]["outpostAnnex"]
    ax, az, ay = float(poi_annex["x"]), float(poi_annex["z"]), float(poi_annex["y"])
    # Seamless asphalt apron extending east of Outpost Alpha
    annex_apron = make_box("annex_asphalt_apron", 21.5, 17.5, 0.24, mat_asphalt, uv_tile=4.5, bevel_w=0.04)
    place("annex_asphalt_apron", annex_apron, ax, ay - 0.20, az, col=zones_col)
    annex_skirt = make_box("annex_retaining_skirt", 22.0, 18.0, 1.80, mat_concrete, uv_tile=3.0, bevel_w=0.05)
    place("annex_retaining_skirt", annex_skirt, ax, ay - 1.78, az, col=zones_col)

    fac_bay_map = {
        "wall_solid": "wall_standard_standard_01",
        "wall_win": "wall_window_centered_large_01",
        "win": "window_centered_large_01",
        "wall_win_dbl": "wall_window_centered_double_01",
        "win_dbl": "window_centered_double_01",
        "wall_door": "wall_door_recessed_small_01",
        "door": "door_recessed_small_01",
        "wall_garage": "wall_door_garage_centered_01",
        "door_garage": "door_garage_centered_01",
        "base": "base_standard_standard_01",
        "cornice": "cornice02_standard_standard_01",
        "crown": "crown_standard_standard_01",
        "pier_corner": "wall_pier_corner_01",
        "front_door_bay": 0,
        "garage_bay": 2,
    }
    _build_modular_building(
        ctx, zones_col, "annex_garage",
        cx=ax + 1.0, base_y=ay + 0.08, cz=az - 3.0, yaw=0.0,
        nx_bays=3, nz_bays=2, floors=1,
        protos=fac_protos, bay_map=fac_bay_map,
        mat_foundation=mat_concrete, mat_roof=mat_corrugated,
        mat_interior=mat_interior, mat_fluor=mat_fluor,
    )
    # Fully enclosed perimeter chainlink fence connecting Annex cleanly to Outpost Alpha East fence (x = 14.4)
    # with `large_iron_gate` anchored squarely between two fence runs along the South supply entrance (z = +0.5)!
    build_fence = ctx["build_fence_run"]
    annex_fy = ay + 0.04
    build_fence(14.4, -16.2, 38.4, -16.2, "annex_n", y_base=annex_fy, col=zones_col)
    build_fence(38.4, -16.2, 38.4, 0.5, "annex_e", y_base=annex_fy, col=zones_col)
    build_fence(14.4, -12.8, 14.4, -16.2, "annex_nw_tie", y_base=annex_fy, col=zones_col)
    build_fence(14.4, 0.5, 19.2, 0.5, "annex_sw", y_base=annex_fy, col=zones_col)
    build_fence(24.6, 0.5, 38.4, 0.5, "annex_se", y_base=annex_fy, col=zones_col)
    # Real `large_iron_gate` anchored directly in the 5.4m South entrance gap (x in [19.2, 24.6], z = 0.5)!
    place("annex_iron_gate", props["large_iron_gate"], 21.9, annex_fy, 0.5, yaw=0.0, scale=1.22, col=zones_col)
    # Concrete road barriers & busy industrial loading yard props inside Annex compound
    place("annex_barrier_w", ctx["barrier1_me"], 18.6, annex_fy, 1.4, yaw=math.radians(10), col=zones_col)
    place("annex_barrier_e", ctx["barrier2_me"], 25.4, annex_fy, 1.4, yaw=math.radians(-12), col=zones_col)
    place("annex_generator", ctx["gen_me"], ax - 5.2, annex_fy, az - 2.6, yaw=math.radians(24), scale=1.18, col=zones_col)
    place("annex_barrel_stove", props["barrel_stove"], ax - 4.8, annex_fy, az + 1.8, yaw=0.4, scale=1.15, col=zones_col)
    place("annex_crate_1", props["wooden_crate"], ax + 5.8, annex_fy, az + 1.6, yaw=0.25, scale=1.35, col=zones_col)
    place("annex_crate_2", props["wooden_crate"], ax + 5.9, annex_fy + 0.42, az + 1.65, yaw=0.55, scale=1.25, col=zones_col)
    place("annex_mil_crate_1", ctx["crate_me"], ax - 2.2, annex_fy, az + 2.4, yaw=0.18, scale=1.25, col=zones_col)
    place("annex_mil_crate_2", ctx["crate_me"], ax - 2.15, annex_fy + 0.37, az + 2.42, yaw=-0.12, scale=1.20, col=zones_col)
    place("annex_barrel_1", props["wooden_barrel"], ax + 6.8, annex_fy, az + 0.8, yaw=0.9, scale=1.08, col=zones_col)
    place("annex_drum_1", ctx["barrel1_me"], ax + 7.2, annex_fy, az - 1.4, yaw=0.5, col=zones_col)
    place("annex_drum_2", ctx["barrel2_me"], ax + 7.85, annex_fy, az - 1.1, yaw=1.7, col=zones_col)
    place("annex_drum_3", ctx["barrel1_me"], ax + 7.5, annex_fy, az - 2.0, yaw=2.6, col=zones_col)
    place("annex_wall_lamp", props["street_lamp_02"], ax + 1.0, ay + 2.45, az + 0.15, yaw=0.0, scale=0.85, col=zones_col)
    lights.append({
        "id": "annex_garage_lamp",
        "type": "point",
        "pos": [ax + 1.0, ay + 2.8, az + 0.9],
        "color": [1.0, 0.78, 0.44],
        "intensity": 24.0,
        "range": 16.0,
        "castShadow": False,
    })

    # -----------------------------------------------------------------------
    # ZONE 2 · MIRROR LAKE WATERFRONT BOATHOUSE & REAL 29M TIMBER PIER
    # -----------------------------------------------------------------------
    poi_boat = ctx["CFG"]["poiSpecs"]["lakeBoathouse"]
    bx, bz, by = float(poi_boat["x"]), float(poi_boat["z"]), float(poi_boat["y"])
    byaw = float(poi_boat["yaw"])
    # Place Boathouse slightly back on shore at (64.5, -91.5) facing Mirror Lake (toward pier!)
    bh_x, bh_z = bx - 5.5, bz + 4.5
    bh_y = max(by, sample_y(bh_x, bh_z)) + 0.06
    bh_yaw = math.atan2(165.0 - bh_x, -152.0 - bh_z)  # Front South facade faces straight toward Mirror Lake!
    boathouse_map = dict(fac_bay_map)
    boathouse_map["front_door_bay"] = 0
    boathouse_map["garage_bay"] = 2  # Wide boat-bay door facing the timber pier!
    _build_modular_building(
        ctx, zones_col, "lake_boathouse",
        cx=bh_x, base_y=bh_y, cz=bh_z, yaw=bh_yaw,
        nx_bays=3, nz_bays=2, floors=1,
        protos=fac_protos, bay_map=boathouse_map,
        mat_foundation=mat_concrete, mat_roof=mat_corrugated,
        mat_interior=mat_interior, mat_fluor=mat_fluor,
    )
    # Waterfront shore dressing beside Boathouse
    px_t, pz_t = _local_to_world_xz(bh_x, bh_z, -5.2, 4.8, bh_yaw)
    place("boathouse_picnic_table", props["picnic_table"], px_t, sample_y(px_t, pz_t) - 0.02, pz_t, yaw=bh_yaw + 0.2, scale=0.95, col=zones_col)
    sx_t, sz_t = _local_to_world_xz(bh_x, bh_z, 5.4, 3.8, bh_yaw)
    place("boathouse_barrel_stove", props["barrel_stove"], sx_t, sample_y(sx_t, sz_t) - 0.02, sz_t, yaw=0.7, scale=1.12, col=zones_col)
    lx_t, lz_t = _local_to_world_xz(bh_x, bh_z, 0.0, 3.15, bh_yaw)
    place("boathouse_porch_lamp", props["street_lamp_02"], lx_t, bh_y + 2.45, lz_t, yaw=bh_yaw, scale=0.88, col=zones_col)
    lights.append({
        "id": "boathouse_porch_warm",
        "type": "point",
        "pos": [lx_t + math.sin(bh_yaw) * 0.9, bh_y + 2.85, lz_t + math.cos(bh_yaw) * 0.9],
        "color": [1.0, 0.74, 0.36],
        "intensity": 34.0,
        "range": 22.0,
        "castShadow": False,
    })

    # Real `modular_wooden_pier` extending 29.0m (10 snapped bays @ 2.89m) straight out into Mirror Lake + T-Head!
    # Plus 3 shoreward timber boardwalk/ramp bays cleanly bridging Boathouse front door -> Pier bay 0!
    pier_spec = ctx["CFG"]["pierSpec"]
    px0, pz0, py_deck = float(pier_spec["x"]), float(pier_spec["z"]), float(pier_spec["y"])
    pyaw = float(pier_spec["yaw"])
    dir_x, dir_z = math.sin(pyaw), math.cos(pyaw)
    right_x, right_z = math.cos(pyaw), -math.sin(pyaw)
    bay_step = 2.89
    sec_cycle = [
        pier_secs["modular_wooden_pier_section_01"],
        pier_secs["modular_wooden_pier_section_02"],
        pier_secs["modular_wooden_pier_section_03"],
    ]
    # Shoreward timber boardwalk connecting Boathouse boat-bay directly onto Pier bay 0 (sloped flush to bh_y!)
    for bi_back in (1, 2, 3):
        dist_b = 1.45 - bi_back * bay_step
        wx_b = px0 + dir_x * dist_b
        wz_b = pz0 + dir_z * dist_b
        t_ramp = bi_back / 3.0
        wy_b = py_deck + (bh_y + 0.04 - py_deck) * t_ramp
        pitch_ramp = math.atan2(bh_y + 0.04 - py_deck, 3.0 * bay_step)
        place(
            f"mirror_pier_approach_{bi_back}",
            pier_secs["deck_only"],
            wx_b,
            wy_b,
            wz_b,
            yaw=pyaw,
            pitch=pitch_ramp,
            scale=(1.18, 1.0, 1.04),
            col=zones_col,
        )

    n_bays = 10
    for bi in range(n_bays):
        dist = 1.45 + bi * bay_step
        wx = px0 + dir_x * dist
        wz = pz0 + dir_z * dist
        me_sec = pier_secs["modular_wooden_pier_section_04"] if bi == n_bays - 1 else sec_cycle[bi % 3]
        place(f"mirror_pier_bay_{bi}", me_sec, wx, py_deck, wz, yaw=pyaw, col=zones_col)

    # T-Head Boat Mooring Dock at tip (bay 9 left & right perpendicular wings with deep lakebed-anchored pilings!)
    # Use section_01 + section_04 so outer wing tips always carry dual deep pilings (ZERO floating cantilevers!)
    tip_dist = 1.45 + (n_bays - 1) * bay_step
    tip_x = px0 + dir_x * tip_dist
    tip_z = pz0 + dir_z * tip_dist
    for side_tag, side_s in (("L", -1.0), ("R", 1.0)):
        for wing_i in range(2):
            w_off = side_s * (2.55 + wing_i * bay_step)
            wx = tip_x + right_x * w_off
            wz = tip_z + right_z * w_off
            me_w = pier_secs["modular_wooden_pier_section_01"] if wing_i == 0 else pier_secs["modular_wooden_pier_section_04"]
            place(f"mirror_pier_thead_{side_tag}_{wing_i}", me_w, wx, py_deck, wz, yaw=pyaw + math.radians(90 * side_s), col=zones_col)

    # Storytelling Pier Dressing + 3 Glowing Wooden Lanterns Reflecting Live on Mirror Lake!
    for li, (ldist, lside) in enumerate([(3.8, -0.95), (15.4, 0.95), (tip_dist + 0.4, -3.6), (tip_dist + 0.4, 3.6)]):
        wx = px0 + dir_x * ldist + right_x * lside
        wz = pz0 + dir_z * ldist + right_z * lside
        # Raise lantern onto sturdy pier deck / bollard height
        ly_lan = py_deck + 0.04
        place(f"pier_lantern_{li}", props["wooden_lantern"], wx, ly_lan, wz, yaw=pyaw + li * 0.7, scale=1.55, col=zones_col)
        if li in (0, 2, 3):
            lights.append({
                "id": f"pier_lantern_glow_{li}",
                "type": "point",
                "pos": [wx, ly_lan + 0.55, wz],
                "color": [1.0, 0.68, 0.28],
                "intensity": 26.0,
                "range": 18.0,
                "castShadow": False,
            })

    # Crates, oak barrels & bright maritime lifebuoy along the timber pier!
    for ci, (cdist, cside, cyaw_off) in enumerate([(6.5, 0.78, 0.3), (24.5, -0.82, -0.4), (tip_dist - 0.5, 2.2, 0.5)]):
        wx = px0 + dir_x * cdist + right_x * cside
        wz = pz0 + dir_z * cdist + right_z * cside
        place(f"pier_crate_{ci}", props["wooden_crate"], wx, py_deck + 0.02, wz, yaw=pyaw + cyaw_off, scale=1.22, col=zones_col)
    for bi_p, (bdist, bside) in enumerate([(7.4, 0.80), (tip_dist - 0.3, -2.1), (tip_dist - 0.9, -2.4)]):
        wx = px0 + dir_x * bdist + right_x * bside
        wz = pz0 + dir_z * bdist + right_z * bside
        place(f"pier_barrel_{bi_p}", props["wooden_barrel"], wx, py_deck + 0.02, wz, yaw=bi_p * 1.1, scale=1.02, col=zones_col)
    buoy_x = px0 + dir_x * (tip_dist - 0.2) + right_x * 4.4
    buoy_z = pz0 + dir_z * (tip_dist - 0.2) + right_z * 4.4
    place("pier_lifebuoy", props["lifebuoy"], buoy_x, py_deck + 0.08, buoy_z, yaw=pyaw + 0.4, pitch=math.radians(82), scale=1.15, col=zones_col)

    # -----------------------------------------------------------------------
    # ZONE 3 · OLD STONE BASTION LOOKOUT RUIN (100% Real `modular_fort_01` Mossy Stone!)
    # -----------------------------------------------------------------------
    print("  [pure-scan-zones] Loading modular_fort_01 2K mossy stone bastion kit...")
    fort_objs = ctx["import_gltf_objects"]("modular_fort_01")
    fort_by_name = {o.name: o for o in fort_objs}
    FORT_KEEP = [
        "modular_fort_01_tower_round",
        "modular_fort_01_wall_thick_straight_01",
        "modular_fort_01_wall_thick_straight_02",
        "modular_fort_01_wall_thick_corner_01",
        "modular_fort_01_wall_thick_end_01",
        "modular_fort_01_wall_thin_gate_01",
        "modular_fort_01_wall_walkway_straight_01",
        "modular_fort_01_wall_stairs_straight_01",
    ]
    fort_protos = {}
    for fn in FORT_KEEP:
        src = fort_by_name.get(fn)
        assert src is not None, f"Missing modular_fort_01 piece '{fn}'"
        me = src.data.copy()
        me.name = f"proto_{fn}"
        _, rot, scl = src.matrix_world.decompose()
        rs_mat = rot.to_matrix().to_4x4() @ Matrix.Diagonal((scl.x, scl.y, scl.z, 1.0))
        me.transform(rs_mat)
        # Re-center horizontal footprint while keeping exact stone base Z = 0
        n_v = len(me.vertices)
        co = np.empty(n_v * 3, dtype=np.float32)
        me.vertices.foreach_get("co", co)
        pts = co.reshape((n_v, 3))
        mn, mx = pts.min(axis=0), pts.max(axis=0)
        pts[:, 0] -= 0.5 * (mn[0] + mx[0])
        pts[:, 1] -= 0.5 * (mn[1] + mx[1])
        pts[:, 2] -= mn[2]
        me.vertices.foreach_set("co", pts.ravel())
        me.update()
        target_tris = 14000 if "tower" in fn else 7500
        fort_protos[fn] = ctx["decimate_to_target"](me, target_tris, fn)
    ctx["remove_objects"](fort_objs)

    poi_fort = ctx["CFG"]["poiSpecs"]["stoneBastion"]
    fx, fz, fy = float(poi_fort["x"]), float(poi_fort["z"]), float(poi_fort["y"])
    fyaw = float(poi_fort["yaw"])
    FS = 0.68  # Crisp realistic historic alpine stone watchtower (~10.8m dia x 9.2m tall!)

    def place_fort(key, lx, lz, local_yaw_deg, sink=0.85, suffix=""):
        wx, wz = _local_to_world_xz(fx, fz, lx, lz, fyaw)
        wy = min(fy, sample_y(wx, wz)) - sink
        place(f"bastion_{suffix}", fort_protos[key], wx, wy, wz, yaw=fyaw + math.radians(local_yaw_deg), scale=FS, col=zones_col)

    # Central Round Stone Keep perched on cliff bluff overlooking Mirror Lake (+X, +Z)
    # Tightly interlocked curtain rampart walls (ZERO vertical daylight cracks!) + scenic Mirror Lake overlook opening!
    place_fort("modular_fort_01_tower_round", 0.0, -3.4, 18, sink=1.30, suffix="keep_tower")
    place_fort("modular_fort_01_wall_thick_straight_01", 8.2, -1.2, 0, sink=1.20, suffix="wall_east")
    place_fort("modular_fort_01_wall_thick_straight_02", -8.2, -1.2, 0, sink=1.20, suffix="wall_west")
    place_fort("modular_fort_01_wall_thin_gate_01", -0.4, 7.2, 90, sink=1.05, suffix="south_gate")
    place_fort("modular_fort_01_wall_thick_corner_01", 7.8, 6.2, 0, sink=1.20, suffix="corner_se")
    place_fort("modular_fort_01_wall_thick_end_01", -7.8, 6.2, 180, sink=1.20, suffix="end_sw")
    place_fort("modular_fort_01_wall_walkway_straight_01", 6.2, -1.2, 0, sink=1.10, suffix="walkway_e")
    place_fort("modular_fort_01_wall_stairs_straight_01", -5.8, 2.0, 4, sink=1.00, suffix="stairs_w")

    # Warm survey camp inside the ruined stone bastion courtyard!
    cx_f, cz_f = _local_to_world_xz(fx, fz, 1.5, 2.2, fyaw)
    place("bastion_barrel_stove", props["barrel_stove"], cx_f, sample_y(cx_f, cz_f) - 0.02, cz_f, yaw=0.5, scale=1.2, col=zones_col)
    place("bastion_lantern", props["wooden_lantern"], cx_f + 1.4, sample_y(cx_f + 1.4, cz_f - 0.5) - 0.02, cz_f - 0.5, yaw=1.1, scale=1.6, col=zones_col)
    place("bastion_crate", props["wooden_crate"], cx_f - 1.8, sample_y(cx_f - 1.8, cz_f + 0.8) - 0.02, cz_f + 0.8, yaw=0.3, scale=1.35, col=zones_col)
    place("bastion_barrel", props["wooden_barrel"], cx_f - 2.6, sample_y(cx_f - 2.6, cz_f + 0.4) - 0.02, cz_f + 0.4, yaw=2.1, scale=1.08, col=zones_col)
    lights.append({
        "id": "bastion_camp_fireglow",
        "type": "point",
        "pos": [cx_f, sample_y(cx_f, cz_f) + 1.4, cz_f],
        "color": [1.0, 0.62, 0.24],
        "intensity": 36.0,
        "range": 22.0,
        "castShadow": False,
    })

    # -----------------------------------------------------------------------
    # ZONE 4A · MAPLE HOLLOW ALPINE RANGER LODGE (100% Real `modular_urban_apartments_facade`)
    # -----------------------------------------------------------------------
    print("  [pure-scan-zones] Loading modular_urban_apartments_facade 2K kit for Maple Hollow Ranger Lodge...")
    URBAN_PIECES = [
        "base_standard_01",
        "dado_standard_standard_01",
        "dado_door_centered_large_01",
        "wall_standard_standard_01",
        "wall_window_centered_large_01",
        "window_centered_large_01",
        "wall_window_centered_double_01",
        "window_centered_double_01",
        "wall_door_centered_large_01",
        "door_centered_large_01",
        "cornice_standard_standard_01",
        "crown_standard_standard_01",
        "wall_pier_corner_01",
    ]
    urban_protos = _extract_facade_protos(
        ctx, "modular_urban_apartments_facade", URBAN_PIECES, "urb", glass_substr="glass"
    )
    urban_bay_map = {
        "base": "base_standard_01",
        "dado": "dado_standard_standard_01",
        "dado_door": "dado_door_centered_large_01",
        "wall_solid": "wall_standard_standard_01",
        "wall_win": "wall_window_centered_large_01",
        "win": "window_centered_large_01",
        "wall_win_dbl": "wall_window_centered_double_01",
        "win_dbl": "window_centered_double_01",
        "wall_door": "wall_door_centered_large_01",
        "door": "door_centered_large_01",
        "cornice": "cornice_standard_standard_01",
        "crown": "crown_standard_standard_01",
        "pier_corner": "wall_pier_corner_01",
        "front_door_bay": 1,
        "garage_bay": None,
    }
    poi_lodge = ctx["CFG"]["poiSpecs"]["mapleLodge"]
    lx_m, lz_m, ly_m = float(poi_lodge["x"]), float(poi_lodge["z"]), float(poi_lodge["y"])
    lyaw = float(poi_lodge["yaw"]) + math.radians(22)  # Face SE toward the approaching Maple Hollow trail & camera!

    _build_modular_building(
        ctx, zones_col, "maple_ranger_lodge",
        cx=lx_m, base_y=ly_m + 0.08, cz=lz_m, yaw=lyaw,
        nx_bays=4, nz_bays=3, floors=2,
        protos=urban_protos, bay_map=urban_bay_map,
        mat_foundation=mat_concrete, mat_roof=mat_corrugated,
        mat_interior=mat_interior, mat_fluor=mat_fluor,
        has_dado=False,
        gabled_roof=True,
        mat_trim=ctx["mat_steel_dark"],
    )
    # Lodge yard dressing: parked field car, picnic table, stove, barrels, wall lanterns!
    for tag_p, me_p, lpx, lpz, ly_off, sc in [
        ("lodge_car", ctx["car_me"], 8.6, 5.4, -22, 1.0),
        ("lodge_picnic", props["picnic_table"], -6.8, 6.2, 14, 1.0),
        ("lodge_stove", props["barrel_stove"], -4.4, 5.6, 40, 1.15),
        ("lodge_crate_1", props["wooden_crate"], 4.8, 5.2, 15, 1.3),
        ("lodge_barrel_1", props["wooden_barrel"], 5.8, 4.9, 95, 1.05),
        ("lodge_barrel_2", props["wooden_barrel"], 6.4, 5.5, 190, 1.02),
    ]:
        wx, wz = _local_to_world_xz(lx_m, lz_m, lpx, lpz, lyaw)
        place(tag_p, me_p, wx, sample_y(wx, wz) - 0.02, wz, yaw=lyaw + math.radians(ly_off), scale=sc, col=zones_col)

    for si, s_lx in enumerate((-3.2, 0.2)):
        wx, wz = _local_to_world_xz(lx_m, lz_m, s_lx, 4.65, lyaw)
        place(f"lodge_wall_lamp_{si}", props["street_lamp_02"], wx, ly_m + 2.55, wz, yaw=lyaw, scale=0.88, col=zones_col)
    lm_wx, lm_wz = _local_to_world_xz(lx_m, lz_m, -1.5, 6.0, lyaw)
    lights.append({
        "id": "maple_lodge_porch_warm",
        "type": "point",
        "pos": [lm_wx, ly_m + 3.0, lm_wz],
        "color": [1.0, 0.74, 0.36],
        "intensity": 36.0,
        "range": 22.0,
        "castShadow": False,
    })

    # -----------------------------------------------------------------------
    # ZONE 4B · DOUBLE-WIDE GLACIAL CREEK TIMBER TRESTLE BRIDGE (ZERO CENTER BOLLARDS!)
    # -----------------------------------------------------------------------
    br = ctx["CFG"]["bridgeSpec"]
    br_x, br_z, br_y = float(br["x"]), float(br["z"]), float(br["y"])
    br_yaw = float(br["yaw"])
    b_dx, b_dz = math.sin(br_yaw), math.cos(br_yaw)
    b_rx, b_rz = math.cos(br_yaw), -math.sin(br_yaw)
    n_br_bays = 8
    half_len = (n_br_bays - 1) * 0.5 * bay_step
    for bi in range(n_br_bays):
        s_along = -half_len + bi * bay_step
        # Bollard-free Left & Right bridge halves -> wide-open 4.76m timber vehicle deck with outer guard posts ONLY!
        for lane_tag, lane_off, me_b in (
            ("L", -1.16, pier_secs[f"bridge_L_{bi % 3}"]),
            ("R", 1.16, pier_secs[f"bridge_R_{bi % 3}"]),
        ):
            wx = br_x + b_dx * s_along + b_rx * lane_off
            wz = br_z + b_dz * s_along + b_rz * lane_off
            place(f"creek_bridge_{bi}_{lane_tag}", me_b, wx, br_y, wz, yaw=br_yaw, col=zones_col)

    # Sloped timber approach ramps at BOTH bridgeheads so gravel trail meets bridge planks flush with zero step!
    for end_tag, end_sign in (("start", -1.0), ("end", 1.0)):
        s_ramp = end_sign * (half_len + bay_step * 0.96)
        wx_c = br_x + b_dx * s_ramp
        wz_c = br_z + b_dz * s_ramp
        ground_y = sample_y(wx_c + b_dx * end_sign * 1.4, wz_c + b_dz * end_sign * 1.4)
        dy_r = br_y - min(br_y, ground_y - 0.08)
        pitch_r = end_sign * math.atan2(dy_r, bay_step)
        mid_y = br_y - dy_r * 0.48
        for lane_tag, lane_off in (("L", -1.16), ("R", 1.16)):
            wx = wx_c + b_rx * lane_off
            wz = wz_c + b_rz * lane_off
            place(
                f"creek_bridge_ramp_{end_tag}_{lane_tag}",
                pier_secs["deck_only"],
                wx,
                mid_y,
                wz,
                yaw=br_yaw,
                pitch=pitch_r,
                col=zones_col,
            )

    # Bridgehead glowing wooden lanterns marking both approaches over the creek!
    for li, (s_end, side_off) in enumerate([(-half_len - 0.5, -2.1), (half_len + 0.5, 2.1)]):
        wx = br_x + b_dx * s_end + b_rx * side_off
        wz = br_z + b_dz * s_end + b_rz * side_off
        place(f"bridge_lantern_{li}", props["wooden_lantern"], wx, br_y + 0.05, wz, yaw=br_yaw, scale=1.6, col=zones_col)
        lights.append({
            "id": f"bridge_lantern_glow_{li}",
            "type": "point",
            "pos": [wx, br_y + 0.75, wz],
            "color": [1.0, 0.70, 0.30],
            "intensity": 24.0,
            "range": 18.0,
            "castShadow": False,
        })

    # -----------------------------------------------------------------------
    # WATER SURFACES & HIGH-CRAFT ERODED OUTER VISTA CASCADE MOUNTAINS
    # -----------------------------------------------------------------------
    _build_mirror_lake_and_creek_water(ctx, zones_col)
    _build_eroded_vista_mountain_ring(ctx, zones_col)

    print("[pure-scan-zones] All pure-photogrammetry zones, Mirror Lake & Cascade Vista Mountains assembled cleanly!")
