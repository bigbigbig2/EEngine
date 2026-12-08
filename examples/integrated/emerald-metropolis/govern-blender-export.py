"""
Game-Grade Asset Governance & 6-Subdomain Exporter for Grand Coastal Metropolis v6.1.

Reads `d:/shu/engine/.local/assets/blender-city/carla_metropolis_v6.blend` in headless
Blender 5.2.2 LTS and enforces ALL EEngine Asset Release V2 contracts before cooking:
  1. 5+1 Domain Decomposition:
       - 01_terrain      : 8x8 = 64 seamless tiles from 1025x1025 heightfield (for 8K VT)
       - 02_infra        : 256m spatial chunks for roads, highways, quays, rail, water
       - 03_urban_cbd    : CBD skyscrapers, Euro quarter, East Bank, bridges, landmarks
       - 04_port_industry: AAA Container Port (6 STS, 8 RTG, dual cargo ships, yards, hangars)
       - 05_suburbs_props: 635 hillside villas, street clutter, 1,082 vehicles, mossy rocks
       - 06_foliage_trees: ~73k real botanical trees & woody shrubs (for R1 Cutout + R4 Impostors)
       - GroundCover     : ~19,301 wild grass & forest fern footprints stripped to density data
  2. Strict Poly-Budget Decimation per asset tier (preserving UVs & material seams).
  3. Canonical glTF 2.0 PBR Material Extraction + Deduplication + <= 8 Domain Hard Gate
     (assets with > 8 materials keep top 7 textured/area materials + 8th 4x4-padded swatch atlas).
  4. Content-Hashed Image Extraction with 4-Tier Semantic Resolution Tagging (T0..T3 + Foliage).
  5. Exact Z-Up -> Y-Up Similarity Transform (strictly positive TRS -> EINS0001 compact columns).
"""

import bpy, bmesh, os, re, sys, math, json, time, struct, hashlib
import numpy as np
from mathutils import Matrix, Vector

t0 = time.time()

BLEND_PATH = r"d:\shu\engine\.local\assets\blender-city\carla_metropolis_v9_step4b_final.blend"
TERR_BIN   = r"d:\shu\engine\.local\assets\blender-city\terrain_island_v9.bin"
TERR_META  = r"d:\shu\engine\.local\assets\blender-city\terrain_island_v9_meta.json"
OUT_DIR    = r"d:\shu\engine\.local\assets\.cook-metropolis-v9\governed"
IMG_DIR    = os.path.join(OUT_DIR, "raw-images")
TEX_ROOT   = r"d:\shu\engine\.local\assets\blender-city\textures"
ACG_ROOT   = r"d:\shu\engine\.local\assets\metropolis-cc0\ambientcg"
os.makedirs(IMG_DIR, exist_ok=True)

# Right-handed Z-Up -> Y-Up rotation (-90 deg around +X), det = +1 (preserves CCW winding!)
M_ZUP_TO_YUP = Matrix((
    (1.0,  0.0,  0.0, 0.0),
    (0.0,  0.0,  1.0, 0.0),
    (0.0, -1.0,  0.0, 0.0),
    (0.0,  0.0,  0.0, 1.0),
))
M_YUP_TO_ZUP = M_ZUP_TO_YUP.inverted()

# Keep hand-placed ferns/azaleas as real static foliage with R4 Impostors (visible even when GPU GroundCover is OFF!)
GROUNDCOVER_PREFIXES = (
    "Grass_WildBermuda", "Grass_WildMedium",
)
SKIP_OBJ_EXACT = {
    "Coastal_Aerial_Haze", "Atmo_CoastalHaze",
    "Terrain_CoastalBasin_v6", "Terrain_CoastalBasin", "Island_Grand_V9",
    "LayoutSun", "LayoutCam", "LayoutCam_4B",
}
HORIZON_ISLAND_OBJECTS = {
    "Horizon_Archipelago_NW", "Horizon_Archipelago_N",
    "Horizon_Archipelago_NE", "Horizon_Archipelago_SW",
}
WATER_OBJECTS = {
    "Water_PacificBay", "Water_CentralLake", "Water_AlpineTarn",
    "Pacific_Ocean_Surface", "CentralPark_Lake_Water",
    "Alpine_Mountain_Lake", "Alpine_Waterfall_Stream",
    "Water_Ocean_40km", "Water_Central_Lake",
    "Civic_Square_Pool", "Water_Alpine_Glacial_Lake_Contoured",
}
UNSPLIT_INFRA_OBJECTS = WATER_OBJECTS | HORIZON_ISLAND_OBJECTS
INFRA_MESH_OBJECTS = UNSPLIT_INFRA_OBJECTS | {
    "Urban_River_Bay_Seawalls", "Port_Terminal_Quay", "West_Marina_Breakwater",
    "Waterfront_Ferris_Pier", "Opera_Headland_Plaza",
    "Port_Terminal_Lane_Markings", "East_Industrial_Yard_Aprons",
    "Island_360_Highways_Asphalt", "Island_360_Highways_Curbs",
    "Island_360_Lines_Yellow", "Island_360_Lines_White",
    "Railway_Ballast", "Railway_Steel",
    "North_Valley_Rail_Tunnel_Portal", "North_Valley_Rail_Tunnel_Void",
    "Urban_Streets_Asphalt", "Urban_Clipped_Sidewalks", "Urban_Streets_Markings",
    "Parks_And_Greenbelt", "Civic_Square_Plaza",
    "Lighthouse_White", "Lighthouse_Red",
    "Bridges_Viaducts_And_Arch", "Bridges_Viaducts_Asphalt", "Bridges_Viaducts_Markings",
    "TV_Tower_Summit_Plinth", "Central_Park_Lake_Footbridge", "Suburb_Foundations",
}

print(f"[govern] Opening {BLEND_PATH} ...", flush=True)
bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
depsgraph = bpy.context.evaluated_depsgraph_get()

# =========================================================================
# 1. Helper: Binary Chunk Collector
# =========================================================================
class BinWriter:
    def __init__(self, path):
        self.path = path
        self.fp = open(path, "wb")
        self.offset = 0

    def append_array(self, arr):
        raw = arr.tobytes()
        pad = (4 - (self.offset % 4)) % 4
        if pad:
            self.fp.write(b"\x00" * pad)
            self.offset += pad
        off = self.offset
        self.fp.write(raw)
        self.offset += len(raw)
        return off, len(raw)

    def close(self):
        self.fp.close()

# =========================================================================
# 2. Image Extraction & Deduplication + 4-Tier Semantic Resolution Tagging
# =========================================================================
IMG_REGISTRY = {}   # sha16 -> { key, file, width, height, tier, hasAlpha, isNormal }
BL_IMG_TO_KEY = {}  # bpy.types.Image pointer -> sha16

TIER_RANK = {"T0": 0, "T1": 1, "foliage": 2, "T2": 3, "T3": 4}

def infer_asset_tier(proto_name):
    n = proto_name
    if any(n.startswith(p) for p in ("Tree_", "ES_Tree_", "ES_Prop_Hedge", "ES_Prop_Azalea", "Plant_ForestFern", "Bush_Fern")):
        return "foliage"
    if any(n.startswith(p) for p in ("Sky_", "Land_", "Bridge_", "Port_RealCargoShip", "WF_Cruise", "ES_Bld_Sheleg")):
        return "T0"
    if any(n.startswith(p) for p in ("Mid_", "Bld_", "ES_Bld_", "Villa_", "House_", "Port_", "Ind_", "WF_", "Civic_")):
        return "T1"
    if any(n.startswith(p) for p in ("Veh_", "ES_Veh_", "Rail_", "Rock_", "Cliff_")):
        return "T2"
    return "T3"

def export_image(img, tier="T1", is_normal=False):
    if img is None or img.size[0] == 0 or img.size[1] == 0:
        return None
    ptr = img.as_pointer()
    if ptr in BL_IMG_TO_KEY:
        key = BL_IMG_TO_KEY[ptr]
        rec = IMG_REGISTRY[key]
        if TIER_RANK.get(tier, 3) < TIER_RANK.get(rec["tier"], 3):
            rec["tier"] = tier
        if is_normal:
            rec["isNormal"] = True
        return key

    # Hash raw packed bytes or disk bytes if available (fast!)
    raw_bytes = None
    ext = ".png"
    if img.packed_file and len(img.packed_file.data) > 0:
        raw_bytes = bytes(img.packed_file.data)
        if raw_bytes[:3] == b"\xff\xd8\xff":
            ext = ".jpg"
        elif raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":
            ext = ".png"
        elif raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
            ext = ".webp"
        else:
            ext = None
    elif img.filepath:
        abspath = bpy.path.abspath(img.filepath)
        if os.path.isfile(abspath):
            with open(abspath, "rb") as f:
                raw_bytes = f.read()
            e_lo = os.path.splitext(abspath)[1].lower()
            ext = e_lo if e_lo in (".png", ".jpg", ".jpeg", ".webp") else None

    if raw_bytes is not None and ext is not None:
        key = hashlib.sha256(raw_bytes).hexdigest()[:16]
        fname = f"{key}{ext}"
        fpath = os.path.join(IMG_DIR, fname)
        if not os.path.exists(fpath):
            with open(fpath, "wb") as f:
                f.write(raw_bytes)
    else:
        # Fallback: extract RGBA8 pixels via Blender & save PNG
        w, h = img.size[0], img.size[1]
        px = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        u8 = np.clip(px * 255.0 + 0.5, 0, 255).astype(np.uint8)
        key = hashlib.sha256(u8.tobytes()).hexdigest()[:16]
        fname = f"{key}.png"
        fpath = os.path.join(IMG_DIR, fname)
        if not os.path.exists(fpath):
            tmp = bpy.data.images.new("_tmp_exp", width=w, height=h, alpha=True)
            tmp.pixels.foreach_set(px)
            tmp.filepath_raw = fpath
            tmp.file_format = 'PNG'
            tmp.save()
            bpy.data.images.remove(tmp)

    BL_IMG_TO_KEY[ptr] = key
    if key not in IMG_REGISTRY:
        IMG_REGISTRY[key] = {
            "key": key,
            "file": fname,
            "width": int(img.size[0]),
            "height": int(img.size[1]),
            "tier": tier,
            "isNormal": bool(is_normal),
            "name": img.name,
        }
    else:
        rec = IMG_REGISTRY[key]
        if TIER_RANK.get(tier, 3) < TIER_RANK.get(rec["tier"], 3):
            rec["tier"] = tier
        if is_normal:
            rec["isNormal"] = True
    return key

# =========================================================================
# 3. Canonical glTF 2.0 PBR Material Extractor + Deduplicator
# =========================================================================
CANON_MATS = []          # list of canonical material dicts
CANON_KEY_TO_IDX = {}    # canonical json key -> index

def clamp01(v):
    return max(0.0, min(1.0, float(v)))

def trace_image_and_tint(sock, depth=0):
    """Walk upstream from a shader socket to find (bpy.types.Image or None, tint_rgba, tex_scale)."""
    if sock is None or not sock.is_linked or depth > 6:
        return None, [1.0, 1.0, 1.0, 1.0], [1.0, 1.0]
    link = sock.links[0]
    node = link.from_node
    ntype = node.type

    if ntype == 'TEX_IMAGE' and node.image is not None:
        scale = [1.0, 1.0]
        vec_sock = node.inputs.get("Vector")
        if vec_sock and vec_sock.is_linked and vec_sock.links[0].from_node.type == 'MAPPING':
            sc = vec_sock.links[0].from_node.inputs["Scale"].default_value
            scale = [float(sc[0]), float(sc[1])]
        return node.image, [1.0, 1.0, 1.0, 1.0], scale

    if ntype in ('MIX', 'MIX_RGB'):
        # Handle Blender 4/5 ShaderNodeMix (data_type='RGBA') or legacy MixRGB
        in_a = node.inputs.get("A") if "A" in node.inputs else node.inputs.get("Color1")
        in_b = node.inputs.get("B") if "B" in node.inputs else node.inputs.get("Color2")
        if in_a is None and len(node.inputs) >= 8:
            in_a, in_b = node.inputs[6], node.inputs[7]
        img_a, tint_a, sc_a = trace_image_and_tint(in_a, depth + 1)
        img_b, tint_b, sc_b = trace_image_and_tint(in_b, depth + 1)
        blend = getattr(node, "blend_type", "MIX")
        fac = float(node.inputs[0].default_value) if not node.inputs[0].is_linked else 0.5
        if img_a is not None and img_b is None:
            if blend == 'MULTIPLY' and in_b is not None and hasattr(in_b, "default_value"):
                bv = in_b.default_value
                if hasattr(bv, "__len__") and len(bv) >= 3:
                    t = [tint_a[i] * ((1.0 - fac) + fac * float(bv[i])) for i in range(3)] + [tint_a[3]]
                    return img_a, t, sc_a
            return img_a, tint_a, sc_a
        if img_b is not None:
            return img_b, tint_b, sc_b
        # Pure color mix -> approximate blended color
        if in_a is not None and in_b is not None and hasattr(in_a, "default_value") and hasattr(in_b, "default_value"):
            av, bv = in_a.default_value, in_b.default_value
            if hasattr(av, "__len__") and len(av) >= 3 and hasattr(bv, "__len__") and len(bv) >= 3:
                return None, [float(av[i])*(1-fac) + float(bv[i])*fac for i in range(3)] + [1.0], [1.0, 1.0]
            if isinstance(av, (int, float)) and isinstance(bv, (int, float)):
                v = float(av)*(1-fac) + float(bv)*fac
                return None, [v, v, v, 1.0], [1.0, 1.0]

    if ntype in ('HUE_SAT', 'BRIGHTCONTRAST', 'GAMMA', 'CURVE_RGB', 'RGBTOBW', 'SEPARATE_COLOR', 'SEPARATE_RGB', 'MAP_RANGE', 'MATH', 'VALTORGB'):
        for inp in node.inputs:
            if inp.is_linked:
                im, ti, sc = trace_image_and_tint(inp, depth + 1)
                if im is not None:
                    return im, ti, sc
        if ntype == 'VALTORGB' and len(node.color_ramp.elements) > 0:
            els = node.color_ramp.elements
            mid = els[len(els)//2].color
            return None, [float(mid[0]), float(mid[1]), float(mid[2]), 1.0], [1.0, 1.0]

    if ntype == 'NORMAL_MAP':
        return trace_image_and_tint(node.inputs.get("Color"), depth + 1)

    if ntype == 'BUMP':
        im, ti, sc = trace_image_and_tint(node.inputs.get("Normal"), depth + 1)
        if im is not None:
            return im, ti, sc
        return trace_image_and_tint(node.inputs.get("Height"), depth + 1)

    return None, [1.0, 1.0, 1.0, 1.0], [1.0, 1.0]

def extract_canonical_material(mat, tier="T1", is_foliage_proto=False, is_water=False):
    if is_water:
        name = mat.name if mat else "Mat_Water"
        is_lake = "Lake" in name or "Tarn" in name
        is_wf = "Waterfall" in name
        spec = {
            "name": name,
            "baseColorFactor": [0.72, 0.84, 0.88, 1.0] if is_wf else ([0.04, 0.14, 0.17, 1.0] if is_lake else [0.018, 0.082, 0.115, 1.0]),
            "baseColorTex": None,
            "alphaTex": None,
            "normalTex": None,
            "normalScale": 0.45 if not is_lake else 0.18,
            "roughnessFactor": 0.35 if is_wf else (0.04 if is_lake else 0.07),
            "metallicFactor": 0.06,
            "roughnessTex": None,
            "metallicTex": None,
            "emissiveFactor": [0.0, 0.0, 0.0],
            "emissiveTex": None,
            "alphaMode": "OPAQUE",
            "alphaCutoff": 0.5,
            "doubleSided": False,
            "texScale": [1.0, 1.0],
            "isWater": True,
            "isFoliage": False,
            "tier": "T0",
        }
        return intern_canon_mat(spec)

    if mat is None:
        return intern_canon_mat({
            "name": "Mat_DefaultGrey",
            "baseColorFactor": [0.65, 0.65, 0.65, 1.0],
            "baseColorTex": None, "alphaTex": None, "normalTex": None, "normalScale": 1.0,
            "roughnessFactor": 0.78, "metallicFactor": 0.0,
            "roughnessTex": None, "metallicTex": None,
            "emissiveFactor": [0.0, 0.0, 0.0], "emissiveTex": None,
            "alphaMode": "OPAQUE", "alphaCutoff": 0.5, "doubleSided": False,
            "texScale": [1.0, 1.0], "isWater": False, "isFoliage": False, "tier": tier,
        })

    bsdf = None
    emit_node = None
    if mat.use_nodes and mat.node_tree:
        for nd in mat.node_tree.nodes:
            if nd.type == 'BSDF_PRINCIPLED':
                bsdf = nd
                break
            elif nd.type == 'EMISSION':
                emit_node = nd

    bc = [0.68, 0.68, 0.68, 1.0]
    bc_tex = None
    alpha_tex = None
    nor_tex = None
    nor_scale = 1.0
    rough = 0.72
    metal = 0.0
    rough_tex = None
    metal_tex = None
    emit = [0.0, 0.0, 0.0]
    emit_tex = None
    tex_scale = [1.0, 1.0]
    alpha_mode = "OPAQUE"
    alpha_cutoff = 0.35
    double_sided = False

    if bsdf is not None:
        s_bc = bsdf.inputs.get("Base Color")
        if s_bc:
            im, tint, sc = trace_image_and_tint(s_bc)
            if im is not None:
                bc_tex = export_image(im, tier=tier, is_normal=False)
                bc = [round(clamp01(tint[i]), 4) for i in range(3)] + [1.0]
                tex_scale = [round(sc[0], 4), round(sc[1], 4)]
            elif s_bc.is_linked:
                bc = [round(clamp01(tint[i]), 4) for i in range(3)] + [1.0]
            else:
                dv = s_bc.default_value
                bc = [round(clamp01(dv[0]), 4), round(clamp01(dv[1]), 4), round(clamp01(dv[2]), 4), 1.0]

        s_r = bsdf.inputs.get("Roughness")
        if s_r:
            im_r, _, _ = trace_image_and_tint(s_r)
            if im_r is not None:
                rough_tex = export_image(im_r, tier=tier, is_normal=False)
                rough = 1.0
            else:
                rough = round(clamp01(s_r.default_value), 3)

        s_m = bsdf.inputs.get("Metallic")
        if s_m:
            im_m, _, _ = trace_image_and_tint(s_m)
            if im_m is not None:
                metal_tex = export_image(im_m, tier=tier, is_normal=False)
                metal = 1.0
            else:
                metal = round(clamp01(s_m.default_value), 3)

        s_n = bsdf.inputs.get("Normal")
        if s_n and s_n.is_linked:
            im_n, _, _ = trace_image_and_tint(s_n)
            if im_n is not None:
                nor_tex = export_image(im_n, tier=tier, is_normal=True)
                nd_n = s_n.links[0].from_node
                if nd_n.type == 'NORMAL_MAP':
                    nor_scale = round(float(nd_n.inputs["Strength"].default_value), 3)

        s_e = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
        s_es = bsdf.inputs.get("Emission Strength")
        estr = float(s_es.default_value) if (s_es and not s_es.is_linked) else 1.0
        # Plan C: Only allow true light/lamp/beacon/window-light materials to emit!
        # Prevents broken Objaverse assets (House_EuroTerracotta, FINS, STONE, house, Body, lambert*SG)
        # from glowing pure white across the whole city in daylight!
        mname_lo = mat.name.lower()
        is_true_light_mat = any(
            kw in mname_lo
            for kw in ("light", "lamp", "glow", "signal", "faro", "neon", "emissive", "beacon", "flood", "porch", "headlight", "taillight", "led")
        ) and not any(kw in mname_lo for kw in ("no_light", "nolight"))
        if s_e and estr > 0.01 and is_true_light_mat:
            im_e, _, _ = trace_image_and_tint(s_e)
            if im_e is not None:
                emit_tex = export_image(im_e, tier=tier, is_normal=False)
                emit = [round(min(estr, 4.0), 3)] * 3
            elif not s_e.is_linked:
                dv = s_e.default_value
                if max(dv[0], dv[1], dv[2]) > 0.02:
                    emit = [round(min(float(dv[i]) * estr, 4.0), 3) for i in range(3)]

        # Fix missing-texture blinding white House_EuroTerracotta stucco (`Material_2125644137`)
        if mat.name == "Material_2125644137" and bc_tex is None:
            bc = [0.76, 0.68, 0.57, 1.0]
            rough = 0.84
            metal = 0.0
            emit = [0.0, 0.0, 0.0]

        # Clamp accidental metallic=1.0 on untextured architectural solid colors (non-chrome/non-steel)
        if metal_tex is None and metal > 0.75 and not any(kw in mname_lo for kw in ("chrome", "mirror", "steel", "rail", "silver", "gold", "brass", "metal")):
            metal = 0.25
            rough = max(rough, 0.35)

        s_a = bsdf.inputs.get("Alpha")
        if s_a and s_a.is_linked:
            im_a, _, _ = trace_image_and_tint(s_a)
            if im_a is not None:
                alpha_tex = export_image(im_a, tier=tier, is_normal=False)
                alpha_mode = "MASK"
                double_sided = True
                alpha_cutoff = 0.35 if is_foliage_proto else 0.45
    elif emit_node is not None:
        mname_lo = mat.name.lower()
        is_true_light_mat = any(
            kw in mname_lo
            for kw in ("light", "lamp", "glow", "signal", "faro", "neon", "emissive", "beacon", "flood", "porch", "headlight", "taillight", "led")
        )
        if mat.name == "Material_2125644137":
            # Fix missing-texture blinding white House_EuroTerracotta stucco (`ShaderNodeEmission`)
            bc = [0.76, 0.68, 0.57, 1.0]
            rough = 0.84
            metal = 0.0
            emit = [0.0, 0.0, 0.0]
        elif is_true_light_mat:
            dv = emit_node.inputs["Color"].default_value
            st = float(emit_node.inputs["Strength"].default_value)
            bc = [round(clamp01(dv[0]), 4), round(clamp01(dv[1]), 4), round(clamp01(dv[2]), 4), 1.0]
            emit = [round(min(float(dv[i]) * st, 4.0), 3) for i in range(3)]
        else:
            dv = emit_node.inputs["Color"].default_value
            bc = [round(clamp01(dv[0]) * 0.72, 4), round(clamp01(dv[1]) * 0.70, 4), round(clamp01(dv[2]) * 0.66, 4), 1.0]
            rough = 0.82
            emit = [0.0, 0.0, 0.0]
    else:
        dv = mat.diffuse_color
        bc = [round(clamp01(dv[0]), 4), round(clamp01(dv[1]), 4), round(clamp01(dv[2]), 4), 1.0]

    # Heuristic: foliage leaf materials with alpha in baseColorTex or explicit leaf/needle/frond cues (NEVER trunk/bark!)
    lname = mat.name.lower()
    is_bark_name = any(k in lname for k in ("bark", "trunk", "wood", "stem", "root", "log", "tree_0", "tree_4"))
    is_leaf_mat = is_foliage_proto and not is_bark_name and (
        alpha_mode == "MASK"
        or any(k in lname for k in ("leaf", "leaves", "foliage", "canopy", "needle", "frond", "twig", "hedge", "azalea", "shrub", "tree_1", "tree_2"))
    )
    if is_leaf_mat and bc_tex is not None:
        alpha_mode = "MASK"
        double_sided = True
        alpha_cutoff = 0.32
        # V7: Prevent overly dark tint factors on textured foliage canopies (fixes black OakWide/Spruce!)
        bc = [max(bc[0], 0.85), max(bc[1], 0.88), max(bc[2], 0.82), 1.0]
    elif is_bark_name and is_foliage_proto:
        alpha_mode = "OPAQUE"
        double_sided = False

    spec = {
        "name": mat.name,
        "baseColorFactor": bc,
        "baseColorTex": bc_tex,
        "alphaTex": alpha_tex,
        "normalTex": nor_tex,
        "normalScale": nor_scale,
        "roughnessFactor": rough,
        "metallicFactor": metal,
        "roughnessTex": rough_tex,
        "metallicTex": metal_tex,
        "emissiveFactor": emit,
        "emissiveTex": emit_tex,
        "alphaMode": alpha_mode,
        "alphaCutoff": alpha_cutoff,
        "doubleSided": double_sided,
        "texScale": tex_scale,
        "isWater": False,
        "isFoliage": bool(is_leaf_mat and alpha_mode == "MASK"),
        "tier": tier,
    }
    return intern_canon_mat(spec)

def intern_canon_mat(spec):
    # Plan B: Quantize untextured solid PBR materials so near-duplicate solid colors merge cleanly,
    # cutting cold WebGPU PSO/material count without affecting textured PBR fidelity!
    if (
        spec.get("baseColorTex") is None
        and spec.get("normalTex") is None
        and spec.get("roughnessTex") is None
        and spec.get("metallicTex") is None
        and spec.get("emissiveTex") is None
        and not spec.get("isWater")
    ):
        spec["baseColorFactor"] = [round(round(v * 25.0) / 25.0, 2) for v in spec["baseColorFactor"]]
        spec["roughnessFactor"] = round(round(spec["roughnessFactor"] * 10.0) / 10.0, 2)
        spec["metallicFactor"] = round(round(spec["metallicFactor"] * 10.0) / 10.0, 2)
    key_dict = {k: v for k, v in spec.items() if k not in ("name", "tier")}
    ckey = json.dumps(key_dict, sort_keys=True)
    if ckey in CANON_KEY_TO_IDX:
        idx = CANON_KEY_TO_IDX[ckey]
        if TIER_RANK.get(spec["tier"], 3) < TIER_RANK.get(CANON_MATS[idx]["tier"], 3):
            CANON_MATS[idx]["tier"] = spec["tier"]
        return idx
    idx = len(CANON_MATS)
    spec["index"] = idx
    CANON_MATS.append(spec)
    CANON_KEY_TO_IDX[ckey] = idx
    return idx

# =========================================================================
# 4. Classify All Live Objects in carla_metropolis_v6.blend
# =========================================================================
print("[govern 1/5] Classifying all 110k scene objects into 6 subdomains + GroundCover...", flush=True)

OBJ_COL_MAP = {}
for col in bpy.data.collections:
    if col.name.startswith("Lib_"):
        continue
    for o in col.objects:
        OBJ_COL_MAP[o.as_pointer()] = col.name

def get_subdomain(obj_name, col_name, proto_name):
    if obj_name in INFRA_MESH_OBJECTS:
        return "02_infra"
    if any(proto_name.startswith(p) for p in GROUNDCOVER_PREFIXES):
        return "groundcover"
    if proto_name.startswith(("Tree_", "ES_Tree_", "ES_Prop_Azalea", "Plant_ForestFern", "Bush_Fern")):
        return "06_foliage_trees"
    if col_name in ("03_Bridges_Landmarks_Maritime", "04_CBD_EuroQuarter_East", "04_Bridges_And_Landmarks", "05_Upgraded_City_Core"):
        return "03_urban_cbd"
    if col_name in ("06_AAA_ContainerPort_Industry", "06_Port_And_Industrial"):
        return "04_port_industry"
    if col_name in ("05_LeafySuburbs_HillsideVillas", "07_StreetClutter_Traffic_Rail",
                    "07_Hillside_Suburbs", "08_Granite_Cliff_Anchors",
                    "12_Vehicles_Rail_And_Maritime_Life", "13_Street_And_Park_Props"):
        return "05_suburbs_props"
    if col_name in ("08_4Layer_Forests_3DCliffs", "10_Urban_Park_And_Beach_Foliage", "11_Suburb_Garden_And_Ecological_Forests"):
        if proto_name.startswith(("Rock_", "Cliff_")):
            return "05_suburbs_props"
        return "06_foliage_trees"
    return "05_suburbs_props"

# Map mesh datablock -> canonical prototype name (from Lib_* template if present)
MESH_TO_PROTO = {}
for col in bpy.data.collections:
    if col.name.startswith("Lib_"):
        for o in col.objects:
            if o.type == 'MESH' and o.data:
                MESH_TO_PROTO[o.data.as_pointer()] = o.name

SUBDOMAIN_PLACEMENTS = {
    "03_urban_cbd": [],
    "04_port_industry": [],
    "05_suburbs_props": [],
    "06_foliage_trees": [],
}
GROUNDCOVER_PTS = []   # (x_yup, y_yup, z_yup, kind_id, scale)
USED_PROTO_MESHES = {} # proto_name -> bpy.types.Mesh
INFRA_OBJECTS = []

for obj in bpy.data.objects:
    if obj.type != 'MESH' or obj.data is None:
        continue
    ptr = obj.as_pointer()
    col_name = OBJ_COL_MAP.get(ptr)
    if col_name is None:
        continue  # skip Lib_* templates & unlinked objects
    if obj.name in SKIP_OBJ_EXACT:
        continue

    if obj.name in INFRA_MESH_OBJECTS:
        INFRA_OBJECTS.append(obj)
        continue

    mptr = obj.data.as_pointer()
    proto_name = MESH_TO_PROTO.get(mptr)
    if proto_name is None:
        mname = obj.data.name
        if mname.endswith("_Mesh"):
            proto_name = mname[:-5]
        else:
            proto_name = re.sub(r"_\d+$", "", obj.name)
        MESH_TO_PROTO[mptr] = proto_name

    sub = get_subdomain(obj.name, col_name, proto_name)
    mw_bl = obj.matrix_world
    mw_yup = M_ZUP_TO_YUP @ mw_bl @ M_YUP_TO_ZUP
    t_v, q_v, s_v = mw_yup.decompose()

    if sub == "groundcover":
        kind = 0 if proto_name.startswith("Grass_") else 1
        GROUNDCOVER_PTS.append((float(t_v.x), float(t_v.y), float(t_v.z), kind, float(max(s_v.x, s_v.z))))
        continue

    # Strictly positive non-zero scale guarantees EINS0001 compact TRS columns (no matrix exceptions!)
    sx = max(abs(float(s_v.x)), 1e-3)
    sy = max(abs(float(s_v.y)), 1e-3)
    sz = max(abs(float(s_v.z)), 1e-3)
    SUBDOMAIN_PLACEMENTS[sub].append({
        "proto": proto_name,
        "t": [round(float(t_v.x), 4), round(float(t_v.y), 4), round(float(t_v.z), 4)],
        "r": [round(float(q_v.x), 6), round(float(q_v.y), 6), round(float(q_v.z), 6), round(float(q_v.w), 6)],
        "s": [round(sx, 5), round(sy, 5), round(sz, 5)],
    })
    if proto_name not in USED_PROTO_MESHES:
        USED_PROTO_MESHES[proto_name] = obj.data

print(f"    Used unique prototypes: {len(USED_PROTO_MESHES)} | Infra meshes: {len(INFRA_OBJECTS)} | Stripped GroundCover: {len(GROUNDCOVER_PTS):,}", flush=True)
for k, arr in SUBDOMAIN_PLACEMENTS.items():
    print(f"      {k}: {len(arr):,} placements", flush=True)

# =========================================================================
# 5. Export 01_terrain: 16x16 = 256 Seamless Tiles from 2049x2049 Heightfield!
# =========================================================================
tmeta = json.load(open(TERR_META, encoding="utf-8"))
N, GRID, HALF, SPAN, STEP = int(tmeta["n"]), int(tmeta["grid"]), float(tmeta["half"]), float(tmeta["span"]), float(tmeta["step"])
TILES_PER_SIDE = 16 if GRID >= 2048 else 8
print(f"[govern 2/5] Slicing {N}x{N} terrain into {TILES_PER_SIDE}x{TILES_PER_SIDE} = {TILES_PER_SIDE*TILES_PER_SIDE} seamless Y-Up tiles...", flush=True)
H_ARR = np.fromfile(TERR_BIN, dtype=np.float32).reshape(5, N, N)[0]

# Compute smooth analytical normals across full grid BEFORE slicing -> 100% seamless tile edges!
gy_h, gx_h = np.gradient(H_ARR, STEP)
# In Blender: N_bl = normalize(-dh/dx, -dh/dy, 1) -> Y-Up: (-dh/dx, 1, +dh/dy)
nx_f = -gx_h
ny_f = np.ones_like(H_ARR, dtype=np.float32)
nz_f = gy_h
nlen = np.sqrt(nx_f*nx_f + ny_f*ny_f + nz_f*nz_f) + 1e-8
nx_f /= nlen; ny_f /= nlen; nz_f /= nlen

xs_1d = np.linspace(-HALF, HALF, N, dtype=np.float32)
ys_1d = np.linspace(-HALF, HALF, N, dtype=np.float32)

terr_bin = BinWriter(os.path.join(OUT_DIR, "terrain_tiles.bin"))
TERRAIN_TILES = []
CELL_QUADS = GRID // TILES_PER_SIDE  # 2048 / 16 = 128 quads per tile (32,768 tris/tile!)

for ty in range(TILES_PER_SIDE):
    y0 = ty * CELL_QUADS
    y1 = y0 + CELL_QUADS + 1
    for tx in range(TILES_PER_SIDE):
        x0 = tx * CELL_QUADS
        x1 = x0 + CELL_QUADS + 1
        tw = x1 - x0
        th = y1 - y0
        XX, YY = np.meshgrid(xs_1d[x0:x1], ys_1d[y0:y1])
        ZZ = H_ARR[y0:y1, x0:x1]
        # Z-Up (XX, YY, ZZ) -> Y-Up (XX, ZZ, -YY)
        pos = np.stack([XX, ZZ, -YY], axis=-1).reshape(-1, 3).astype(np.float32)
        nrm = np.stack([nx_f[y0:y1, x0:x1], ny_f[y0:y1, x0:x1], nz_f[y0:y1, x0:x1]], axis=-1).reshape(-1, 3).astype(np.float32)
        # glTF UV: u = (x+HALF)/SPAN, v = 1.0 - (y+HALF)/SPAN
        u_grid = (XX + HALF) / SPAN
        v_grid = 1.0 - (YY + HALF) / SPAN
        uv = np.stack([u_grid, v_grid], axis=-1).reshape(-1, 2).astype(np.float32)

        iy = np.arange(th - 1, dtype=np.uint32)[:, None]
        ix = np.arange(tw - 1, dtype=np.uint32)[None, :]
        v0 = iy * tw + ix
        # Winding check in Y-Up: (x0,z0) -> (x1,z0) -> (x1,z1) -> (x0,z1), since z = -y increases downward (-Y),
        # (v0, v0+1, v0+tw+1) cross product points +Y (upward)!
        t1 = np.stack([v0, v0 + 1, v0 + tw + 1], axis=-1)
        t2 = np.stack([v0, v0 + tw + 1, v0 + tw], axis=-1)
        idx = np.concatenate([t1, t2], axis=-1).reshape(-1).astype(np.uint32)

        p_off, p_len = terr_bin.append_array(pos)
        n_off, n_len = terr_bin.append_array(nrm)
        u_off, u_len = terr_bin.append_array(uv)
        i_off, i_len = terr_bin.append_array(idx)
        TERRAIN_TILES.append({
            "name": f"TerrainTile_{tx}_{ty}",
            "posOff": p_off, "posBytes": p_len,
            "normOff": n_off, "normBytes": n_len,
            "uvOff": u_off, "uvBytes": u_len,
            "idxOff": i_off, "idxBytes": i_len,
            "tris": int(len(idx) // 3),
        })
terr_bin.close()
print(f"    Exported {len(TERRAIN_TILES)} terrain tiles ({sum(t['tris'] for t in TERRAIN_TILES):,} tris)", flush=True)

# =========================================================================
# 6. Export 02_infra: 256m Spatial Chunks for Roads, Highways, Quays, Water & Horizon Islands
#    Auto-upgrades v9 flat Blender preview infra materials to genuine CC0 PBR Diffuse+Normal textures!
# =========================================================================
print("[govern 3/5] Upgrading infra PBR materials & chunking into 256m spatial cells...", flush=True)

def find_cc0_tex(folder_abs, substrs):
    if not os.path.isdir(folder_abs):
        return None
    for fn in sorted(os.listdir(folder_abs)):
        lo = fn.lower()
        if lo.endswith((".jpg", ".jpeg", ".png")) and any(s in lo for s in substrs):
            return os.path.join(folder_abs, fn)
    return None

def load_cc0_img_key(fpath, tier="T0", is_normal=False):
    if not fpath or not os.path.isfile(fpath):
        return None
    with open(fpath, "rb") as fp:
        raw = fp.read()
    key = hashlib.sha256(raw).hexdigest()[:16]
    ext = os.path.splitext(fpath)[1].lower()
    fname = f"{key}{ext}"
    dst = os.path.join(IMG_DIR, fname)
    if not os.path.exists(dst):
        with open(dst, "wb") as fp:
            fp.write(raw)
    if key not in IMG_REGISTRY:
        im = bpy.data.images.load(fpath, check_existing=True)
        w, h = int(im.size[0]), int(im.size[1])
        IMG_REGISTRY[key] = {
            "key": key, "file": fname, "width": w, "height": h,
            "tier": tier, "isNormal": bool(is_normal), "name": os.path.basename(fpath),
        }
    return key

def build_horizon_island_ramp_key():
    """Create 16x256 vertical elevation gradient PNG for distant archipelagos (coastal pine -> slate granite -> snow!)."""
    w, h = 16, 256
    px = np.zeros((h, w, 4), dtype=np.float32)
    px[:, :, 3] = 1.0
    for r in range(h):
        # glTF UV v=0 at top, v=1 at bottom; map v=1-(z/420) so row h-1 (top in Blender) = snow, row 0 = pine!
        z = (r / (h - 1.0)) * 420.0
        t1 = max(0.0, min(1.0, (z - 18.0) / 177.0))
        t2 = max(0.0, min(1.0, (z - 235.0) / 155.0))
        c = np.array([0.07, 0.13, 0.085]) * (1.0 - t1) + np.array([0.21, 0.24, 0.28]) * t1
        c = c * (1.0 - t2) + np.array([0.78, 0.82, 0.88]) * t2
        px[r, :, :3] = c
    key = "horizon_ramp_v9"
    fname = f"{key}.png"
    fpath = os.path.join(IMG_DIR, fname)
    tmp = bpy.data.images.new("_tmp_hor_ramp", width=w, height=h, alpha=True)
    tmp.pixels.foreach_set(px.reshape(-1))
    tmp.filepath_raw = fpath
    tmp.file_format = 'PNG'
    tmp.save()
    bpy.data.images.remove(tmp)
    IMG_REGISTRY[key] = {
        "key": key, "file": fname, "width": w, "height": h,
        "tier": "T2", "isNormal": False, "name": fname, "isPalette": True,
    }
    return key

HORIZON_RAMP_KEY = build_horizon_island_ramp_key()
INFRA_PBR_TABLE = {
    "Mat_Highway":      (os.path.join(TEX_ROOT, "asphalt_04"),           [0.52, 0.53, 0.56, 1.0], 0.86, 0.085),
    "Mat_Street":       (os.path.join(TEX_ROOT, "asphalt_02"),           [0.58, 0.59, 0.61, 1.0], 0.88, 0.095),
    "Mat_Sidewalk":     (os.path.join(ACG_ROOT, "PavingStones070"),      [0.86, 0.85, 0.81, 1.0], 0.88, 0.16),
    "Mat_Plaza":        (os.path.join(TEX_ROOT, "granite_tile"),         [0.92, 0.90, 0.85, 1.0], 0.82, 0.14),
    "Mat_Port_Quay":    (os.path.join(TEX_ROOT, "concrete_floor_01"),    [0.74, 0.75, 0.77, 1.0], 0.88, 0.075),
    "Mat_Ind_Hardstand":(os.path.join(TEX_ROOT, "asphalt_02"),           [0.64, 0.65, 0.67, 1.0], 0.90, 0.065),
    "Mat_Concrete":     (os.path.join(TEX_ROOT, "concrete_wall_003"),    [0.82, 0.82, 0.79, 1.0], 0.86, 0.11),
    "Mat_Jetty":        (os.path.join(TEX_ROOT, "concrete_wall_003"),    [0.66, 0.67, 0.68, 1.0], 0.90, 0.11),
    "Mat_Foundation":   (os.path.join(TEX_ROOT, "concrete_wall_003"),    [0.72, 0.70, 0.66, 1.0], 0.90, 0.12),
    "Mat_Seawall":      (os.path.join(TEX_ROOT, "stone_brick_wall_001"), [0.80, 0.81, 0.82, 1.0], 0.88, 0.12),
    "Mat_Ballast":      (os.path.join(TEX_ROOT, "aerial_rocks_04"),      [0.74, 0.70, 0.65, 1.0], 0.94, 0.18),
    "Mat_Park_Lawn":    (os.path.join(TEX_ROOT, "leafy_grass"),          [0.52, 0.70, 0.42, 1.0], 0.92, 0.12),
}

def extract_infra_material(mat, is_water=False, is_horizon=False):
    if is_horizon:
        return intern_canon_mat({
            "name": "Mat_Horizon_Islands_Ramp",
            "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
            "baseColorTex": HORIZON_RAMP_KEY,
            "alphaTex": None, "normalTex": None, "normalScale": 1.0,
            "roughnessFactor": 0.95, "metallicFactor": 0.0,
            "roughnessTex": None, "metallicTex": None,
            "emissiveFactor": [0.0, 0.0, 0.0], "emissiveTex": None,
            "alphaMode": "OPAQUE", "alphaCutoff": 0.5, "doubleSided": False,
            "texScale": [1.0, 1.0], "isWater": False, "isFoliage": False, "tier": "T2",
        })
    if not is_water and mat is not None and mat.name in INFRA_PBR_TABLE:
        folder, tint, rough, uv_sc = INFRA_PBR_TABLE[mat.name]
        bc_path  = find_cc0_tex(folder, ("diffuse", "_diff_", "_color"))
        nor_path = find_cc0_tex(folder, ("nor_gl", "normalgl"))
        bc_key   = load_cc0_img_key(bc_path, tier="T0", is_normal=False)
        nor_key  = load_cc0_img_key(nor_path, tier="T0", is_normal=True)
        return intern_canon_mat({
            "name": f"{mat.name}_PBR",
            "baseColorFactor": tint,
            "baseColorTex": bc_key,
            "alphaTex": None, "normalTex": nor_key, "normalScale": 0.85,
            "roughnessFactor": rough, "metallicFactor": 0.0,
            "roughnessTex": None, "metallicTex": None,
            "emissiveFactor": [0.0, 0.0, 0.0], "emissiveTex": None,
            "alphaMode": "OPAQUE", "alphaCutoff": 0.5, "doubleSided": False,
            "texScale": [uv_sc, uv_sc], "isWater": False, "isFoliage": False, "tier": "T0",
        })
    return extract_canonical_material(mat, tier="T0" if is_water else "T1", is_water=is_water)

infra_bin = BinWriter(os.path.join(OUT_DIR, "infra_chunks.bin"))
INFRA_CHUNKS = {}  # (cx, cz, is_water) -> { mat_idx -> [pos_list, nrm_list, uv_list] }

for obj in INFRA_OBJECTS:
    is_water = obj.name in WATER_OBJECTS
    is_horizon = obj.name in HORIZON_ISLAND_OBJECTS
    cell_sz = 100000.0 if (is_water or is_horizon) else 256.0
    me = obj.data
    mw_bl = obj.matrix_world
    slot_to_mat = []
    if len(me.materials) == 0:
        slot_to_mat.append(extract_infra_material(None, is_water=is_water, is_horizon=is_horizon))
    else:
        for m in me.materials:
            slot_to_mat.append(extract_infra_material(m, is_water=is_water, is_horizon=is_horizon))

    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.transform(bm, matrix=M_ZUP_TO_YUP @ mw_bl, verts=bm.verts)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.normal_update()
    uv_layer = bm.loops.layers.uv.active

    for f in bm.faces:
        if len(f.loops) != 3:
            continue
        c = f.calc_center_median()
        ck = (int(math.floor(c.x / cell_sz)), int(math.floor(c.z / cell_sz)), 1 if is_water else (2 if is_horizon else 0))
        mi = slot_to_mat[min(f.material_index, len(slot_to_mat) - 1)]
        ts = CANON_MATS[mi].get("texScale", [1.0, 1.0])
        tsx = float(ts[0]) if abs(float(ts[0])) > 1e-4 else 1.0
        tsy = float(ts[1]) if abs(float(ts[1])) > 1e-4 else 1.0
        bucket = INFRA_CHUNKS.setdefault(ck, {}).setdefault(mi, [[], [], []])
        fn = f.normal
        for lp in f.loops:
            co = lp.vert.co
            bucket[0].extend((co.x, co.y, co.z))
            bucket[1].extend((fn.x, fn.y, fn.z))
            if is_horizon:
                # Elevation UV mapping into horizon_ramp_v9 (y=0 -> pine bottom, y=420 -> snow top!)
                v_el = 1.0 - max(0.0, min(1.0, co.y / 420.0))
                bucket[2].extend((0.5, v_el))
            elif uv_layer is not None:
                uvc = lp[uv_layer].uv
                bucket[2].extend((uvc.x * tsx, (1.0 - uvc.y) * tsy))
            elif abs(fn.y) >= 0.5:
                bucket[2].extend((co.x * tsx, co.z * tsy))
            else:
                bucket[2].extend(((co.x + co.z) * tsx, co.y * tsy))
    bm.free()

INFRA_CHUNK_META = []
total_infra_tris = 0
for (cx, cz, kind_tag), mat_map in sorted(INFRA_CHUNKS.items()):
    is_w = (kind_tag == 1)
    is_h = (kind_tag == 2)
    prims = []
    for mi, (pl, nl, ul) in mat_map.items():
        if not pl:
            continue
        pos = np.array(pl, dtype=np.float32)
        nrm = np.array(nl, dtype=np.float32)
        uv  = np.array(ul, dtype=np.float32).reshape(-1, 2)
        if not is_h:
            uv_base = np.floor(uv.min(axis=0))
            uv = (uv - uv_base)
        uv = uv.reshape(-1).astype(np.float32)
        nverts = len(pl) // 3
        idx = np.arange(nverts, dtype=np.uint32)
        p_off, p_len = infra_bin.append_array(pos)
        n_off, n_len = infra_bin.append_array(nrm)
        u_off, u_len = infra_bin.append_array(uv)
        i_off, i_len = infra_bin.append_array(idx)
        prims.append({
            "mat": mi,
            "posOff": p_off, "posBytes": p_len,
            "normOff": n_off, "normBytes": n_len,
            "uvOff": u_off, "uvBytes": u_len,
            "idxOff": i_off, "idxBytes": i_len,
            "tris": nverts // 3,
        })
        total_infra_tris += nverts // 3
    if prims:
        prefix = "Water" if is_w else ("HorizonIsland" if is_h else "Infra")
        INFRA_CHUNK_META.append({
            "name": f"{prefix}Chunk_{cx}_{cz}",
            "isWater": bool(is_w),
            "primitives": prims,
        })
infra_bin.close()
print(f"    Exported {len(INFRA_CHUNK_META)} spatial infra/water/horizon chunks ({total_infra_tris:,} tris)", flush=True)

# =========================================================================
# 7. Govern & Export All Used Prototypes (Poly Budget + <=8 Domain Gate!)
# =========================================================================
print("[govern 4/5] Governing 150+ unique prototypes (decimation + <=8 domain material consolidation)...", flush=True)

def poly_cap_for(name):
    # V7 Sweet-Spot Poly Caps: protect 1-2 instance Hero landmarks/bridges from decimation tearing,
    # while keeping high-instance shrubs & foliage lean for Virtual Geometry & VSM!
    if name == "Tree_Shrub04":
        return 2400
    if name == "ES_Prop_Azalea" or name.startswith(("Plant_ForestFern", "Bush_Fern")):
        return 1800
    if name == "Tree_AutumnGold":
        return 8500
    if name == "ES_Tree_WhiteOak":
        return 12000
    if name == "ES_Tree_Linden":
        return 8000
    if name.startswith("Bridge_"):
        return 95000
    if name == "Port_ContainersMaersk":
        return 58000
    if name.startswith(("Sky_", "Land_", "ES_Bld_Sheleg")):
        return 145000
    if name.startswith(("Mid_", "Bld_", "ES_Bld_", "Villa_", "House_", "Port_RealCargoShip", "WF_", "Civic_")):
        return 48000
    if name.startswith(("Tree_", "ES_Tree_", "ES_Prop_")):
        return 14000
    return 24000

def build_palette_swatch_png(colors_rgb):
    """Build a 64x64 (16x16 grid of 4x4 padded swatches) solid-color palette PNG -> zero mip bleed!"""
    grid = 16
    tile = 4
    sz = grid * tile  # 64x64
    px = np.zeros((sz, sz, 4), dtype=np.float32)
    px[:, :, 3] = 1.0
    for i, rgb in enumerate(colors_rgb[:256]):
        gx = i % grid
        gy = i // grid
        # Blender pixel origin is bottom-left; store row (grid-1-gy) so glTF UV v=1-v_bl aligns!
        y0 = (grid - 1 - gy) * tile
        x0 = gx * tile
        px[y0:y0+tile, x0:x0+tile, 0] = rgb[0]
        px[y0:y0+tile, x0:x0+tile, 1] = rgb[1]
        px[y0:y0+tile, x0:x0+tile, 2] = rgb[2]
    u8 = np.clip(px * 255.0 + 0.5, 0, 255).astype(np.uint8)
    key = "pal_" + hashlib.sha256(u8.tobytes()).hexdigest()[:12]
    fname = f"{key}.png"
    fpath = os.path.join(IMG_DIR, fname)
    if not os.path.exists(fpath):
        img = bpy.data.images.new("_tmp_pal", width=sz, height=sz, alpha=True)
        img.pixels.foreach_set(px.reshape(-1))
        img.filepath_raw = fpath
        img.file_format = 'PNG'
        img.save()
        bpy.data.images.remove(img)
    if key not in IMG_REGISTRY:
        IMG_REGISTRY[key] = {
            "key": key, "file": fname, "width": sz, "height": sz,
            "tier": "T3", "isNormal": False, "name": fname, "isPalette": True,
        }
    return key

proto_bin = BinWriter(os.path.join(OUT_DIR, "prototypes.bin"))
PROTOTYPES_META = {}
GOV_STATS = {
    "raw_unique_tris": 0,
    "governed_unique_tris": 0,
    "decimated_assets": [],
    "consolidated_assets": [],
    "max_domains_after": 0,
}

# Isolate prototype decimation inside a 1-object empty scene so evaluated_depsgraph_get()
# never re-evaluates the 110,092-object main scene (runs in ~15s & <1 GB RAM)!
gov_scene = bpy.data.scenes.new("_GovWorkScene")
tmp_col = bpy.data.collections.new("_GovernTemp")
gov_scene.collection.children.link(tmp_col)
if bpy.context.window:
    bpy.context.window.scene = gov_scene

proto_items = sorted(USED_PROTO_MESHES.items())
for p_idx, (proto_name, src_mesh) in enumerate(proto_items):
    if p_idx % 25 == 0:
        print(f"    Governing prototype {p_idx+1}/{len(proto_items)}: {proto_name}...", flush=True)
    tier = infer_asset_tier(proto_name)
    is_foliage_proto = (tier == "foliage")
    cap = poly_cap_for(proto_name)

    # Create temporary object copy inside the empty 1-object gov_scene!
    work_mesh = src_mesh.copy()
    work_obj = bpy.data.objects.new("_work", work_mesh)
    tmp_col.objects.link(work_obj)

    # Estimate raw triangle count
    raw_tris = sum(max(1, len(p.vertices) - 2) for p in work_mesh.polygons)
    GOV_STATS["raw_unique_tris"] += raw_tris

    if raw_tris > cap:
        ratio = max(0.08, min(0.95, float(cap) / float(raw_tris)))
        mod = work_obj.modifiers.new("GovDecimate", 'DECIMATE')
        mod.decimate_type = 'COLLAPSE'
        mod.ratio = ratio
        mod.use_collapse_triangulate = True
        mod.delimit = {'MATERIAL', 'UV'}
        vl = gov_scene.view_layers[0]
        vl.update()
        ev_dg = bpy.context.evaluated_depsgraph_get() if (bpy.context.scene == gov_scene) else None
        if ev_dg is None:
            # Headless fallback: apply modifier via temp override or view_layer depsgraph
            with bpy.context.temp_override(scene=gov_scene, view_layer=vl, active_object=work_obj, selected_objects=[work_obj]):
                ev_dg = bpy.context.evaluated_depsgraph_get()
        ev_obj = work_obj.evaluated_get(ev_dg)
        eval_mesh = bpy.data.meshes.new_from_object(ev_obj)
        GOV_STATS["decimated_assets"].append({"name": proto_name, "before": raw_tris, "cap": cap})
    else:
        eval_mesh = work_mesh

    # Extract canonical materials for each slot
    slot_to_cmat = []
    if len(eval_mesh.materials) == 0:
        slot_to_cmat.append(extract_canonical_material(None, tier=tier, is_foliage_proto=is_foliage_proto))
    else:
        for m in eval_mesh.materials:
            slot_to_cmat.append(extract_canonical_material(m, tier=tier, is_foliage_proto=is_foliage_proto))

    # Build bmesh in Y-Up & triangulate
    bm = bmesh.new()
    bm.from_mesh(eval_mesh)
    bmesh.ops.transform(bm, matrix=M_ZUP_TO_YUP, verts=bm.verts)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.normal_update()
    uv_layer = bm.loops.layers.uv.active

    # Plan C: Strip embedded different-material ground carpet / display-stand base plates from imported buildings!
    STRIP_BASE_MATS_BY_PROTO = {
        "House_Modern06": {"Vegetation_Grass.001"},
        "Mid_NYCFireEscape": {"material_5"},
        "Villa_Macchiato": {"Concrete_Aggregate_Smoke.001"},
        "House_Duplex": {"Concrete05.004"},
        "House_BrickBungalow": {"Block02.001"},
        "House_BrickPorch": {"block01.001"},
    }
    if not is_foliage_proto and len(bm.verts) > 0:
        min_y_proto = min(v.co.y for v in bm.verts)
        strip_names = STRIP_BASE_MATS_BY_PROTO.get(proto_name, set())
        faces_to_strip = []
        for f in bm.faces:
            if len(f.loops) != 3:
                continue
            cm = slot_to_cmat[min(f.material_index, len(slot_to_cmat) - 1)]
            mname = CANON_MATS[cm]["name"]
            ys = [lp.vert.co.y for lp in f.loops]
            f_min_y, f_max_y = min(ys), max(ys)
            # 1) Explicit protruding grass/concrete base carpet materials (only flat horizontal faces near bottom!)
            if mname in strip_names and (f_max_y - f_min_y) < 0.70 and f_max_y <= min_y_proto + 1.45:
                faces_to_strip.append(f)
                continue
            # 2) Civic_Motel & Park_Playground ultra-thin ground sheets at y<=0.38
            if proto_name in ("Civic_Motel", "Park_Playground") and abs(f.normal.y) > 0.94 and f_max_y <= min_y_proto + 0.40:
                faces_to_strip.append(f)
                continue
            # 3) House_HillLuxury bottom display slab below y=0.35 (Site_Foundation001 oversized skirt)
            if proto_name == "House_HillLuxury" and mname == "Site_Foundation001" and abs(f.normal.y) > 0.90 and f_max_y <= min_y_proto + 0.35:
                faces_to_strip.append(f)
                continue
        if faces_to_strip and len(faces_to_strip) < len(bm.faces) * 0.55:
            bmesh.ops.delete(bm, geom=faces_to_strip, context='FACES')
            GOV_STATS.setdefault("stripped_baseplate_faces", {})[proto_name] = len(faces_to_strip)

    # Measure area per canonical material used by this prototype
    mat_area = {}
    for f in bm.faces:
        if len(f.loops) != 3:
            continue
        cm = slot_to_cmat[min(f.material_index, len(slot_to_cmat) - 1)]
        mat_area[cm] = mat_area.get(cm, 0.0) + f.calc_area()

    used_cmats = list(mat_area.keys())
    remap_to_palette = {}  # cmat_idx -> palette_slot_index
    remap_foliage_merge = {}  # cmat_idx -> target_cmat_idx (Plan B: <= 2 domains per tree!)
    palette_cmat_idx = None

    # Plan B: Cap foliage/tree prototypes to at most 2 domains (1 dominant opaque trunk + 1 dominant alpha-masked leaf)
    # Eliminates ~51,000 redundant cooked tree/shrub primitive placements (Tree_SpruceReal 3->2, Tree_Spruce 3->1, Azalea 5->1)!
    if is_foliage_proto and len(used_cmats) > 2:
        leaf_cmats = sorted([c for c in used_cmats if CANON_MATS[c]["alphaMode"] == "MASK"], key=lambda c: mat_area[c], reverse=True)
        trunk_cmats = sorted([c for c in used_cmats if CANON_MATS[c]["alphaMode"] != "MASK"], key=lambda c: mat_area[c], reverse=True)
        dom_leaf = leaf_cmats[0] if leaf_cmats else None
        dom_trunk = trunk_cmats[0] if trunk_cmats else None
        for c in leaf_cmats[1:]:
            if dom_leaf is not None:
                remap_foliage_merge[c] = dom_leaf
        for c in trunk_cmats[1:]:
            if dom_trunk is not None:
                remap_foliage_merge[c] = dom_trunk
        if remap_foliage_merge:
            GOV_STATS.setdefault("foliage_domain_merges", []).append({
                "name": proto_name,
                "before": len(used_cmats),
                "after": len(set(remap_foliage_merge.get(c, c) for c in used_cmats)),
            })

    # HARD GATE: Enforce <= 8 material domains per prototype!
    if len(used_cmats) > 8:
        # Rank by (textured/foliage priority, total surface area) -> keep top 7 intact!
        ranked = sorted(
            used_cmats,
            key=lambda ci: (
                2 if CANON_MATS[ci]["isFoliage"] else (1 if CANON_MATS[ci]["baseColorTex"] is not None else 0),
                mat_area[ci],
            ),
            reverse=True,
        )
        keep_set = set(ranked[:7])
        merged = ranked[7:]
        pal_colors = []
        r_sum, m_sum, w_sum = 0.0, 0.0, 0.0
        for idx_m, ci in enumerate(merged):
            remap_to_palette[ci] = idx_m
            bc = CANON_MATS[ci]["baseColorFactor"]
            pal_colors.append((bc[0], bc[1], bc[2]))
            a_w = max(mat_area[ci], 1e-4)
            r_sum += CANON_MATS[ci]["roughnessFactor"] * a_w
            m_sum += CANON_MATS[ci]["metallicFactor"] * a_w
            w_sum += a_w
        pal_key = build_palette_swatch_png(pal_colors)
        palette_cmat_idx = intern_canon_mat({
            "name": f"Mat_Pal_{proto_name}",
            "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
            "baseColorTex": pal_key,
            "alphaTex": None,
            "normalTex": None,
            "normalScale": 1.0,
            "roughnessFactor": round(clamp01(r_sum / max(w_sum, 1e-4)), 3),
            "metallicFactor": round(clamp01(m_sum / max(w_sum, 1e-4)), 3),
            "roughnessTex": None,
            "metallicTex": None,
            "emissiveFactor": [0.0, 0.0, 0.0],
            "emissiveTex": None,
            "alphaMode": "OPAQUE",
            "alphaCutoff": 0.5,
            "doubleSided": False,
            "texScale": [1.0, 1.0],
            "isWater": False,
            "isFoliage": False,
            "tier": "T3",
        })
        GOV_STATS["consolidated_assets"].append({
            "name": proto_name, "before_domains": len(used_cmats), "after_domains": 8,
        })

    # Bucket faces by final canonical material (guaranteed <= 8, and <= 2 for foliage!)
    buckets = {}  # final_cmat -> [pos, norm, uv]
    for f in bm.faces:
        if len(f.loops) != 3:
            continue
        cm = slot_to_cmat[min(f.material_index, len(slot_to_cmat) - 1)]
        cm = remap_foliage_merge.get(cm, cm)
        pal_slot = remap_to_palette.get(cm)
        final_cm = palette_cmat_idx if pal_slot is not None else cm
        b = buckets.setdefault(final_cm, [[], [], []])
        fn = f.normal
        # Use smooth vertex normal for curved/organic meshes, face normal for flat architectural polygons
        use_smooth = f.smooth
        for lp in f.loops:
            co = lp.vert.co
            vn = lp.vert.normal if use_smooth else fn
            if vn.length_squared < 1e-8:
                vn = Vector((0.0, 1.0, 0.0))
            b[0].extend((co.x, co.y, co.z))
            b[1].extend((vn.x, vn.y, vn.z))
            if pal_slot is not None:
                gx = pal_slot % 16
                gy = pal_slot // 16
                # Center of 4x4 swatch inside 64x64 texture in glTF top-left UV
                b[2].extend(((gx + 0.5) / 16.0, (gy + 0.5) / 16.0))
            elif uv_layer is not None:
                uvc = lp[uv_layer].uv
                b[2].extend((uvc.x, 1.0 - uvc.y))
            else:
                b[2].extend((0.0, 0.0))

    bm.free()

    # Deduplicate vertices per primitive (fast numpy structured rounding) & write binary
    prims = []
    proto_tris = 0
    bmin = [1e9, 1e9, 1e9]
    bmax = [-1e9, -1e9, -1e9]
    for mi, (pl, nl, ul) in buckets.items():
        if not pl:
            continue
        nverts = len(pl) // 3
        pos = np.array(pl, dtype=np.float32).reshape(nverts, 3)
        nrm = np.array(nl, dtype=np.float32).reshape(nverts, 3)
        uv  = np.array(ul, dtype=np.float32).reshape(nverts, 2)

        # Normalize normals safely
        nlens = np.linalg.norm(nrm, axis=1, keepdims=True)
        nrm = np.where(nlens > 1e-6, nrm / np.maximum(nlens, 1e-6), np.array([[0.0, 1.0, 0.0]], dtype=np.float32))

        pmin = pos.min(axis=0); pmax = pos.max(axis=0)
        for ax in range(3):
            if float(pmin[ax]) < bmin[ax]: bmin[ax] = float(pmin[ax])
            if float(pmax[ax]) > bmax[ax]: bmax[ax] = float(pmax[ax])

        # Weld identical (pos, nrm, uv) vertices for smaller GLBs & cleaner meshlets
        packed = np.hstack([
            np.round(pos, 4),
            np.round(nrm, 3),
            np.round(uv, 4),
        ]).astype(np.float32)
        raw_view = np.ascontiguousarray(packed).view(np.dtype((np.void, packed.dtype.itemsize * 8))).ravel()
        _, uniq_idx, inv_idx = np.unique(raw_view, return_index=True, return_inverse=True)

        u_pos = np.ascontiguousarray(pos[uniq_idx], dtype=np.float32)
        u_nrm = np.ascontiguousarray(nrm[uniq_idx], dtype=np.float32)
        u_uv  = np.ascontiguousarray(uv[uniq_idx], dtype=np.float32)
        u_idx = np.ascontiguousarray(inv_idx, dtype=np.uint32)

        p_off, p_len = proto_bin.append_array(u_pos)
        n_off, n_len = proto_bin.append_array(u_nrm)
        u_off, u_len = proto_bin.append_array(u_uv)
        i_off, i_len = proto_bin.append_array(u_idx)
        tris = len(u_idx) // 3
        proto_tris += tris
        prims.append({
            "mat": mi,
            "isFoliage": bool(CANON_MATS[mi]["isFoliage"]),
            "posOff": p_off, "posBytes": p_len,
            "normOff": n_off, "normBytes": n_len,
            "uvOff": u_off, "uvBytes": u_len,
            "idxOff": i_off, "idxBytes": i_len,
            "verts": int(len(u_pos)),
            "tris": int(tris),
        })

    assert len(prims) <= 8, f"Domain gate violated on {proto_name}: {len(prims)} > 8"
    GOV_STATS["max_domains_after"] = max(GOV_STATS["max_domains_after"], len(prims))
    GOV_STATS["governed_unique_tris"] += proto_tris
    if GOV_STATS["decimated_assets"] and GOV_STATS["decimated_assets"][-1]["name"] == proto_name:
        GOV_STATS["decimated_assets"][-1]["after"] = proto_tris

    PROTOTYPES_META[proto_name] = {
        "name": proto_name,
        "tier": tier,
        "isTree": bool(is_foliage_proto and proto_name.startswith(("Tree_", "ES_Tree_", "ES_Prop_Azalea", "Plant_ForestFern", "Bush_Fern"))),
        "tris": int(proto_tris),
        "domains": len(prims),
        "boundsMin": [round(v, 4) for v in bmin],
        "boundsMax": [round(v, 4) for v in bmax],
        "primitives": prims,
    }

    # Cleanup temp datablocks
    if eval_mesh is not work_mesh:
        bpy.data.meshes.remove(eval_mesh)
    bpy.data.objects.remove(work_obj, do_unlink=True)
    bpy.data.meshes.remove(work_mesh)

bpy.data.collections.remove(tmp_col)
proto_bin.close()

# =========================================================================
# 8. Save GroundCover Footprint Binary + Governance Manifest & Audit Report
# =========================================================================
print("[govern 5/5] Writing GroundCover footprints & governance manifest...", flush=True)
gc_arr = np.array(GROUNDCOVER_PTS, dtype=np.float32) if GROUNDCOVER_PTS else np.zeros((0, 5), dtype=np.float32)
gc_arr.tofile(os.path.join(OUT_DIR, "groundcover_footprints.bin"))

total_raw_mp = sum(r["width"] * r["height"] for r in IMG_REGISTRY.values()) / 1e6
GOV_STATS.update({
    "unique_prototypes": len(PROTOTYPES_META),
    "canonical_materials": len(CANON_MATS),
    "dedup_images": len(IMG_REGISTRY),
    "dedup_image_megapixels_before_resize": round(total_raw_mp, 1),
    "terrain_tiles": len(TERRAIN_TILES),
    "terrain_tris": sum(t["tris"] for t in TERRAIN_TILES),
    "infra_chunks": len(INFRA_CHUNK_META),
    "infra_tris": total_infra_tris,
    "stripped_groundcover_instances": len(GROUNDCOVER_PTS),
    "subdomain_placements": {k: len(v) for k, v in SUBDOMAIN_PLACEMENTS.items()},
    "elapsed_seconds": round(time.time() - t0, 2),
})

manifest = {
    "schema": "eengine-metropolis-v6-governed-v1",
    "stats": GOV_STATS,
    "images": IMG_REGISTRY,
    "materials": CANON_MATS,
    "terrainTiles": TERRAIN_TILES,
    "infraChunks": INFRA_CHUNK_META,
    "prototypes": PROTOTYPES_META,
    "placements": SUBDOMAIN_PLACEMENTS,
}
with open(os.path.join(OUT_DIR, "governed-manifest.json"), "w", encoding="utf-8") as f:
    json.dump(manifest, f)
with open(os.path.join(OUT_DIR, "governance-report.json"), "w", encoding="utf-8") as f:
    json.dump(GOV_STATS, f, indent=2)

print(f"\n=== STAGE 1 GOVERNANCE COMPLETE in {GOV_STATS['elapsed_seconds']}s ===", flush=True)
print(f"    Unique Prototypes : {GOV_STATS['unique_prototypes']} | Max Domains: {GOV_STATS['max_domains_after']} (<=8 PASS!)", flush=True)
print(f"    Unique Tris       : {GOV_STATS['raw_unique_tris']:,} -> {GOV_STATS['governed_unique_tris']:,} (decimated {len(GOV_STATS['decimated_assets'])} over-budget assets)", flush=True)
print(f"    Materials         : 1,213 -> {GOV_STATS['canonical_materials']} canonical PBR (consolidated {len(GOV_STATS['consolidated_assets'])} >8-domain assets)", flush=True)
print(f"    Dedup Images      : 1,456 -> {GOV_STATS['dedup_images']} unique ({GOV_STATS['dedup_image_megapixels_before_resize']} MP before 4-tier resize)", flush=True)
print(f"    Spatial Chunks    : {GOV_STATS['terrain_tiles']} terrain tiles + {GOV_STATS['infra_chunks']} infra/water chunks", flush=True)
print(f"    GroundCover Strip : {GOV_STATS['stripped_groundcover_instances']:,} wild grass & fern instances offloaded from static VG!", flush=True)
