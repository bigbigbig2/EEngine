"""
Blender 5.2 Headless NVIDIA ORCA SpeedTree v2 DDS -> Clean glTF PBR PNG Converter.

Invoked by `examples/integrated/procedural-frontier/prepare.mjs` Stage 1b:
  D:\blender\blender.exe --background --python-exit-code 1 --python convert_speedtree_textures.py -- <speedtree_v2_root> <out_dir>

Converts NVIDIA ORCA SpeedTree v2 `.dds` textures (Falcor 3.0 DirectX Normal + RGBA BaseColor +
Specular) into clean OpenGL glTF 2.0 PBR PNGs:
  - `*_albedo.png`: sRGB RGBA8 with forced A=255 on opaque bark/caps and 10-pass vectorized RGB
    edge dilation across transparent pixels on masked foliage/flowers (zero dark mip halos).
  - `*_normal_gl.png`: OpenGL (+Y) tangent-space normal map (flips DirectX -Y green channel and
    renormalizes to unit length).
  - `*_orm.png`: Physically calibrated glTF ORM (R=AO, G=Roughness, B=0.0 dielectric metallic),
    avoiding Falcor's uncalibrated glossy 0.01-0.33 specular channel values.
  - Also builds single-texture 2x2 1024px atlases for 3-material SpeedTree `Boston Fern` and
    `Backyard Grass` so Channel-B GPU GroundCover renders stems, fiddleheads, and multi-blade
    grass clumps in a single draw call!
"""

import json
import os
import sys
import time
import bpy
import numpy as np

t0 = time.time()
argv = sys.argv
idx_sep = argv.index("--")
ST_ROOT = os.path.abspath(argv[idx_sep + 1])
OUT_DIR = os.path.abspath(argv[idx_sep + 2])
os.makedirs(OUT_DIR, exist_ok=True)

bpy.ops.wm.read_factory_settings(use_empty=True)


def load_dds_rgba(path):
    """Loads a DDS texture into a float32 (H, W, 4) numpy array in [0, 1] raw file space."""
    if not path or not os.path.exists(path):
        return None
    img = bpy.data.images.load(path, check_existing=False)
    try:
        img.colorspace_settings.name = "Non-Color"
    except Exception:
        pass
    w, h = int(img.size[0]), int(img.size[1])
    if w <= 1 or h <= 1:
        bpy.data.images.remove(img)
        return None
    buf = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(buf)
    bpy.data.images.remove(img)
    return buf.reshape((h, w, 4))


def save_rgba_png(arr, out_path):
    """Saves a float32 (H, W, 4) array in [0, 1] as an 8-bit RGBA PNG without gamma distortion."""
    h, w, _ = arr.shape
    clamped = np.clip(arr, 0.0, 1.0).astype(np.float32)
    img = bpy.data.images.new(os.path.basename(out_path), width=w, height=h, alpha=True, float_buffer=False)
    try:
        img.colorspace_settings.name = "Non-Color"
    except Exception:
        pass
    img.pixels.foreach_set(clamped.ravel())
    img.filepath_raw = out_path
    img.file_format = "PNG"
    img.save()
    bpy.data.images.remove(img)
    return out_path


def resize_nearest_or_box2(arr, target_size):
    """Fast power-of-two downscale by box averaging (handles 1024->512 cleanly)."""
    h, w, c = arr.shape
    if w == target_size and h == target_size:
        return arr
    assert w % target_size == 0 and h % target_size == 0, f"Cannot box-resize {w}x{h} -> {target_size}"
    fy = h // target_size
    fx = w // target_size
    return arr.reshape((target_size, fy, target_size, fx, c)).mean(axis=(1, 3))


def dilate_rgb_over_alpha(rgba, alpha_thresh=0.06, passes=10):
    """Vectorized 3x3 morphological RGB bleed across transparent pixels so mipmaps never bleed black."""
    out = rgba.copy()
    valid = out[:, :, 3] >= alpha_thresh
    if np.all(valid) or not np.any(valid):
        return out
    rgb = out[:, :, :3].copy()
    for _ in range(passes):
        need = ~valid
        if not np.any(need):
            break
        # Pad by 1 pixel on edges
        v_pad = np.pad(valid, 1, mode="edge")
        c_pad = np.pad(rgb, ((1, 1), (1, 1), (0, 0)), mode="edge")
        acc = np.zeros_like(rgb)
        wsum = np.zeros(valid.shape, dtype=np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dx == 0 and dy == 0:
                    continue
                w = 1.0 if (dx == 0 or dy == 0) else 0.7071
                ys = slice(1 + dy, 1 + dy + valid.shape[0])
                xs = slice(1 + dx, 1 + dx + valid.shape[1])
                m = v_pad[ys, xs]
                mw = m.astype(np.float32) * w
                acc += c_pad[ys, xs, :] * mw[:, :, None]
                wsum += mw
        fill = need & (wsum > 0.0)
        if not np.any(fill):
            break
        rgb[fill] = acc[fill] / wsum[fill, None]
        valid[fill] = True
    out[:, :, :3] = rgb
    return out


def convert_dx_normal_to_gl(nrm_rgba):
    """Converts DirectX (-Y) tangent normal map to OpenGL (+Y) unit-length normal map."""
    if nrm_rgba is None:
        return None
    out = nrm_rgba.copy()
    nx = out[:, :, 0] * 2.0 - 1.0
    ny = (1.0 - out[:, :, 1]) * 2.0 - 1.0  # DirectX -Y -> OpenGL +Y!
    nz = np.maximum(0.05, out[:, :, 2] * 2.0 - 1.0)
    inv_len = 1.0 / np.maximum(1e-5, np.sqrt(nx * nx + ny * ny + nz * nz))
    out[:, :, 0] = nx * inv_len * 0.5 + 0.5
    out[:, :, 1] = ny * inv_len * 0.5 + 0.5
    out[:, :, 2] = nz * inv_len * 0.5 + 0.5
    out[:, :, 3] = 1.0
    return out


def build_calibrated_orm(base_rgba, spec_rgba, role):
    """
    Synthesizes physically calibrated glTF ORM (R=AO, G=Roughness, B=Metallic=0.0):
      - role="bark": matte organic bark roughness ~0.86 +/- 0.06, subtle luminance cavity AO
      - role="leaf": botanical satin cuticle ~0.56 +/- 0.06 (dry), drops cleanly under W7 wetness
      - role="waxy_leaf": slightly waxier leaf (Japanese Maple / Azalea) ~0.50 +/- 0.05
      - role="flower": velvety matte petal ~0.68 +/- 0.05
    """
    h, w, _ = base_rgba.shape
    orm = np.zeros((h, w, 4), dtype=np.float32)
    luma = 0.2126 * base_rgba[:, :, 0] + 0.7152 * base_rgba[:, :, 1] + 0.0722 * base_rgba[:, :, 2]

    if spec_rgba is not None and spec_rgba.shape[:2] == (h, w):
        sg = spec_rgba[:, :, 1]
        sg_std = float(np.std(sg))
        var = (sg - float(np.mean(sg))) / max(0.05, sg_std) if sg_std > 0.005 else (luma - float(np.mean(luma))) * 2.0
    else:
        var = (luma - float(np.mean(luma))) * 2.0
    var = np.clip(var, -1.5, 1.5)

    if role == "bark":
        # Dark bark fissures get subtle cavity AO and slightly higher roughness
        orm[:, :, 0] = np.clip(0.76 + 0.28 * luma, 0.72, 1.0)
        orm[:, :, 1] = np.clip(0.86 - 0.04 * var, 0.78, 0.95)
    elif role == "waxy_leaf":
        orm[:, :, 0] = 1.0
        orm[:, :, 1] = np.clip(0.50 - 0.04 * var, 0.44, 0.62)
    elif role == "flower":
        orm[:, :, 0] = 1.0
        orm[:, :, 1] = np.clip(0.68 - 0.04 * var, 0.60, 0.78)
    else:  # "leaf"
        orm[:, :, 0] = 1.0
        orm[:, :, 1] = np.clip(0.56 - 0.04 * var, 0.48, 0.68)

    orm[:, :, 2] = 0.0  # 100% dielectric organic vegetation
    orm[:, :, 3] = 1.0
    return orm


# Species & material conversion catalog (exact SpeedTree_v2 filenames!)
SPECIES_CATALOG = {
    "white_oak": {
        "fbx": os.path.join("White Oak", "HighPoly", "White_Oak.fbx"),
        "texDir": os.path.join("White Oak", "HighPoly", "Textures"),
        "materials": {
            "Cap_02": {"prefix": "T_Cap_02", "masked": False, "role": "bark"},
            "WhiteOakBark": {"prefix": "T_WhiteOakBark", "masked": False, "role": "bark"},
            # Note: In NVIDIA ORCA SpeedTree_v2, Hero_1_BaseColor.dds is identical to Hero_3_BaseColor.dds
            # while Hero_1_Normal.dds belongs to a different twig layout (51.8% overlap vs 99.2%).
            # Pairing both Hero_1 and Hero_3 with T_White_Oak_Leaves_Hero_3 ensures 99.2% normal alignment + deduplication!
            "White_Oak_Leaves_Hero_1": {"prefix": "T_White_Oak_Leaves_Hero_3", "masked": True, "role": "leaf"},
            "White_Oak_Leaves_Hero_3": {"prefix": "T_White_Oak_Leaves_Hero_3", "masked": True, "role": "leaf"},
        },
    },
    "european_linden": {
        "fbx": os.path.join("European Linden", "HighPoly", "European_Linden.fbx"),
        "texDir": os.path.join("European Linden", "HighPoly", "Textures"),
        "materials": {
            "Cap_03": {"prefix": "T_Cap_03", "masked": False, "role": "bark"},
            "EuropeanLindenBark": {"prefix": "T_EuropeanLindenBark", "masked": False, "role": "bark"},
            "EuropeanLindenLeaf": {"prefix": "T_EuropeanLindenLeaf", "masked": True, "role": "leaf"},
            "EuropeanLindenLeaf_2": {"prefix": "T_EuropeanLindenLeaf_2", "masked": True, "role": "leaf"},
        },
    },
    "japanese_maple": {
        "fbx": os.path.join("Japanese Maple", "HighPoly", "Japanese_Maple.fbx"),
        "texDir": os.path.join("Japanese Maple", "HighPoly", "Textures"),
        "materials": {
            "Cap_02": {"prefix": "T_Cap_02", "masked": False, "role": "bark"},
            "JapaneseMapleBark": {"prefix": "T_JapaneseMapleBark", "masked": False, "role": "bark"},
            "JapaneseMapleLeaf_1": {"prefix": "T_JapaneseMapleLeaf_1", "masked": True, "role": "waxy_leaf"},
            "JapaneseMapleLeaf_2": {"prefix": "T_JapaneseMapleLeaf_2", "masked": True, "role": "waxy_leaf"},
        },
    },
    "red_maple": {
        "fbx": os.path.join("Red Maple Young", "HighPoly", "Red_Maple_Young.fbx"),
        "texDir": os.path.join("Red Maple Young", "HighPoly", "Textures"),
        "materials": {
            "Cap_03": {"prefix": "T_Cap_03", "masked": False, "role": "bark"},
            "Bark": {"prefix": "T_Bark", "masked": False, "role": "bark"},
            "Cards": {"prefix": "T_Cards", "masked": True, "role": "leaf"},
            "Leaves": {"prefix": "T_Leaves", "masked": True, "role": "leaf"},
            "Leaves_2": {"prefix": "T_Leaves_2", "masked": True, "role": "leaf"},
        },
    },
    "azalea": {
        "fbx": os.path.join("Azalea", "LowPoly", "Azalea_LowPoly.fbx"),
        "texDir": os.path.join("Azalea", "LowPoly", "Textures"),
        "materials": {
            "AzaleaLeaf_1": {"prefix": "T_AzaleaLeaf_1", "masked": True, "role": "waxy_leaf"},
            "Flower": {"prefix": "T_Flower", "masked": True, "role": "flower"},
        },
    },
}

manifest_out = {"speedtreeRoot": ST_ROOT, "species": {}, "groundCoverAtlases": {}}

for sp_key, sp in SPECIES_CATALOG.items():
    sp_out_dir = os.path.join(OUT_DIR, sp_key)
    os.makedirs(sp_out_dir, exist_ok=True)
    tex_dir = os.path.join(ST_ROOT, sp["texDir"])
    mats_out = {}
    for mat_name, mspec in sp["materials"].items():
        pfx = mspec["prefix"]
        bc_dds = os.path.join(tex_dir, f"{pfx}_BaseColor.dds")
        nm_dds = os.path.join(tex_dir, f"{pfx}_Normal.dds")
        sp_dds = os.path.join(tex_dir, f"{pfx}_Specular.dds")

        bc = load_dds_rgba(bc_dds)
        assert bc is not None, f"Missing or invalid BaseColor DDS: {bc_dds}"
        if mspec["masked"]:
            bc = dilate_rgb_over_alpha(bc, alpha_thresh=0.06, passes=10)
        else:
            bc[:, :, 3] = 1.0

        nm = convert_dx_normal_to_gl(load_dds_rgba(nm_dds))
        sp_arr = load_dds_rgba(sp_dds)
        orm = build_calibrated_orm(bc, sp_arr, mspec["role"])

        # Save ORM at 512px (compact + smooth) and Albedo / Normal at full native 1024px!
        orm_512 = resize_nearest_or_box2(orm, 512) if orm.shape[0] >= 1024 else orm

        alb_png = save_rgba_png(bc, os.path.join(sp_out_dir, f"{pfx}_albedo.png"))
        nrm_png = save_rgba_png(nm, os.path.join(sp_out_dir, f"{pfx}_normal_gl.png")) if nm is not None else None
        orm_png = save_rgba_png(orm_512, os.path.join(sp_out_dir, f"{pfx}_orm.png"))

        mats_out[mat_name] = {
            "albedo": alb_png,
            "normal": nrm_png,
            "orm": orm_png,
            "masked": mspec["masked"],
            "role": mspec["role"],
        }
    manifest_out["species"][sp_key] = {
        "fbx": os.path.join(ST_ROOT, sp["fbx"]),
        "materials": mats_out,
    }
    print(f"  [speedtree-tex] {sp_key}: converted {len(mats_out)} PBR material sets")


# ---------------------------------------------------------------------------
# Build 2x2 1024px Atlases for 3-material GroundCover SpeedTree plants:
#   - Boston Fern (`Boston_Fern_LowPoly.fbx`) -> Leaflets_1 (0,0), Stem (1,0), Fiddlehead (0,1)
#   - Backyard Grass (`Backyard_Grass.fbx`)   -> Grass_blades (0,0), Grass_blades_2 (1,0), Grass_blades_3 (0,1)
# Note: Blender image pixel y=0 is BOTTOM (V=0), y=H-1 is TOP (V=1).
# So quadrant (qx, qy) in {0, 1} corresponds directly to UV remap: u' = u*0.5 + qx*0.5, v' = v*0.5 + qy*0.5!
# ---------------------------------------------------------------------------
def build_gc_2x2_atlas(gc_key, fbx_rel, tex_rel, slots):
    gc_dir = os.path.join(OUT_DIR, gc_key)
    os.makedirs(gc_dir, exist_ok=True)
    tex_dir = os.path.join(ST_ROOT, tex_rel)
    atlas_alb = np.zeros((1024, 1024, 4), dtype=np.float32)
    atlas_nrm = np.zeros((1024, 1024, 4), dtype=np.float32)
    atlas_nrm[:, :, 0] = 0.5
    atlas_nrm[:, :, 1] = 0.5
    atlas_nrm[:, :, 2] = 1.0
    atlas_nrm[:, :, 3] = 1.0
    has_any_normal = False

    quad_map = {}
    for mat_name, pfx, qx, qy, masked in slots:
        bc = load_dds_rgba(os.path.join(tex_dir, f"{pfx}_BaseColor.dds"))
        assert bc is not None, f"Missing GC BaseColor DDS: {pfx}"
        if masked:
            bc = dilate_rgb_over_alpha(bc, alpha_thresh=0.06, passes=10)
        else:
            bc[:, :, 3] = 1.0
        bc_512 = resize_nearest_or_box2(bc, 512)
        y0, y1 = qy * 512, (qy + 1) * 512
        x0, x1 = qx * 512, (qx + 1) * 512
        atlas_alb[y0:y1, x0:x1, :] = bc_512

        nm = convert_dx_normal_to_gl(load_dds_rgba(os.path.join(tex_dir, f"{pfx}_Normal.dds")))
        if nm is not None:
            nm_512 = resize_nearest_or_box2(nm, 512)
            # Re-normalize downsampled normal quadrant
            nx = nm_512[:, :, 0] * 2.0 - 1.0
            ny = nm_512[:, :, 1] * 2.0 - 1.0
            nz = np.maximum(0.05, nm_512[:, :, 2] * 2.0 - 1.0)
            inv = 1.0 / np.maximum(1e-5, np.sqrt(nx * nx + ny * ny + nz * nz))
            nm_512[:, :, 0] = nx * inv * 0.5 + 0.5
            nm_512[:, :, 1] = ny * inv * 0.5 + 0.5
            nm_512[:, :, 2] = nz * inv * 0.5 + 0.5
            nm_512[:, :, 3] = 1.0
            atlas_nrm[y0:y1, x0:x1, :] = nm_512
            has_any_normal = True

        quad_map[mat_name] = [qx, qy]

    # Fill unused (1,1) quadrant with a copy of (0,0) so mip bleed stays green
    atlas_alb[512:1024, 512:1024, :] = atlas_alb[0:512, 0:512, :]
    atlas_nrm[512:1024, 512:1024, :] = atlas_nrm[0:512, 0:512, :]

    alb_png = save_rgba_png(atlas_alb, os.path.join(gc_dir, f"{gc_key}_atlas_albedo.png"))
    nrm_png = save_rgba_png(atlas_nrm, os.path.join(gc_dir, f"{gc_key}_atlas_normal_gl.png")) if has_any_normal else None
    manifest_out["groundCoverAtlases"][gc_key] = {
        "fbx": os.path.join(ST_ROOT, fbx_rel),
        "albedo": alb_png,
        "normal": nrm_png,
        "quadrants": quad_map,
    }
    print(f"  [speedtree-tex] GC atlas {gc_key}: {len(slots)} slots packed -> 1024x1024")


build_gc_2x2_atlas(
    "boston_fern",
    os.path.join("Boston Fern", "LowPoly", "Boston_Fern_LowPoly.fbx"),
    os.path.join("Boston Fern", "LowPoly", "Textures"),
    [
        ("Boston_Fern_Leaflets_1", "T_Boston_Fern_Leaflets_1", 0, 0, True),
        ("Boston_Fern_Stem", "T_Boston_Fern_Stem", 1, 0, False),
        ("Boston_Fern_Fiddlehead", "T_Boston_Fern_Fiddlehead", 0, 1, True),
    ],
)

build_gc_2x2_atlas(
    "backyard_grass",
    os.path.join("Backyard Grass", "HighPoly", "Backyard_Grass.fbx"),
    os.path.join("Backyard Grass", "HighPoly", "Textures"),
    [
        ("Grass_blades", "T_Grass_blades", 0, 0, True),
        ("Grass_blades_2", "T_Grass_blades_2", 1, 0, True),
        ("Grass_blades_3", "T_Grass_blades_3", 0, 1, True),
    ],
)

manifest_path = os.path.join(OUT_DIR, "speedtree-tex-manifest.json")
with open(manifest_path, "w", encoding="utf-8") as f:
    json.dump(manifest_out, f, indent=2)

print(f"[convert_speedtree_textures] DONE in {time.time() - t0:.1f}s -> {manifest_path}")
