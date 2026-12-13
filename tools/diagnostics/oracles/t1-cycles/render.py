#!/usr/bin/env python3
"""
T1 physical truth generator (render diagnostics; scene protocol v2).

Builds the Cycles scene from the SAME scene description the engine rendered (exported from the live page by
tools/diagnostics/oracles/t1-cycles/index.mjs): world-space triangles with per-vertex normals and uv0, full
StandardMaterial description (factors + base color / normal / ORM / emissive / specular / clearcoat maps with
KHR texture transforms), point / spot / rect / directional lights, the physical sun, and either the authored
constant environment or the engine's own physical sky baked to an equirect map. Nothing about the scene is
re-authored here, so engine and truth cannot drift apart.

Renders:
  main  : all lights, full bounces  -> Combined, DiffDir/DiffInd/DiffCol, GlossDir/GlossInd/GlossCol,
                                       TransDir/TransInd/TransCol, Emit, Normal, Position, ContactAO (shader AOV)
  sun   : sun only, world black, other lights and emission off, 0 bounces -> Combined, DiffDir/DiffCol, GlossDir/GlossCol
Outputs raw little-endian float32 planes <pass>.f32 (row 0 = top) plus meta.json in --out.

Conventions
  coordinates : EEngine right-handed Y-up (x, y, z) -> Blender right-handed Z-up (x, -z, y)
  uv          : the UV layer stores (u, 1 - v) like the glTF importer, so Blender tangents match glTF / MikkTSpace
                and normal maps keep their Y+ convention; raw textures are flipped to Blender's bottom-up rows.
  lights      : engine color * intensity; point / spot intensity = W/sr -> Blender W = I * 4 pi; rect intensity =
                radiant flux, radiance L = Phi / (pi * sides * A); per-type factors from calibration.json.
  caustics    : off by default (the engine has no caustic transport); --caustics turns them on.

Usage: blender -b --factory-startup --python render.py -- --desc scene.json --geom scene.bin --out DIR
"""
import argparse
import json
import math
import os
import sys
import time

import bpy
import numpy as np
from mathutils import Matrix, Vector

E2B = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))
UV_LAYER = "UV0"
LIGHT_SCALE = {"point": 1.0, "spot": 1.0, "rect": 1.0, "directional": 1.0}


def e2b(p):
    return (float(p[0]), -float(p[2]), float(p[1]))


SEED = 0  # Cycles sampling seed (--seed); part of the T1 identity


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
    p.add_argument("--no-denoise", action="store_true")
    p.add_argument("--caustics", action="store_true")
    p.add_argument("--glass-materials", default="")
    p.add_argument("--skip-sun", action="store_true")
    p.add_argument("--calibration", default="")
    p.add_argument("--cpu", action="store_true")
    p.add_argument("--seed", type=int, default=0)
    # R0-2 (plan V2 §2.9): reference specification. Filter Glossy trades accuracy for noise (Blender default 1.0) and
    # is always written explicitly; --judge is the decision tier (no adaptive stop, light threshold 0, no scrambling).
    p.add_argument("--filter-glossy", type=float, default=0.0)
    p.add_argument("--judge", action="store_true")
    p.add_argument("--diffuse-bounces", type=int, default=None)
    p.add_argument("--glossy-bounces", type=int, default=None)
    p.add_argument("--transmission-bounces", type=int, default=None)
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


# --------------------------------------------------------------------------------------------- textures

def load_textures(desc, scene_dir):
    """id -> (bpy image, meta). Raw textures are linear float RGBA (decoded by the exporter)."""
    out = {}
    for t in desc.get("textures", []):
        if t.get("kind") == "raw":
            w, h = int(t["width"]), int(t["height"])
            data = np.fromfile(os.path.join(scene_dir, t["file"]), dtype="<f4").reshape(h, w, 4)[::-1]
            img = bpy.data.images.new(f"tex{t['id']}", w, h, alpha=True, float_buffer=True)
            img.colorspace_settings.name = "Non-Color"
            img.alpha_mode = "CHANNEL_PACKED"
            img.pixels.foreach_set(np.ascontiguousarray(data, dtype=np.float32).ravel())
            img.update()
            out[t["id"]] = (img, t)
        elif t.get("kind") == "encoded":
            img = bpy.data.images.load(os.path.join(scene_dir, t["file"]), check_existing=False)
            img.colorspace_settings.name = "sRGB" if t.get("colorSpace") == 1 else "Non-Color"
            img.alpha_mode = "CHANNEL_PACKED"
            out[t["id"]] = (img, t)
    return out


EXTENSION = {0: "EXTEND", 1: "REPEAT", 2: "MIRROR"}


class Graph:
    def __init__(self, nt):
        self.nt = nt
        self.uv = None

    def node(self, kind, **props):
        n = self.nt.nodes.new(kind)
        for k, v in props.items():
            setattr(n, k, v)
        return n

    def link(self, a, b):
        self.nt.links.new(a, b)

    def uv_out(self):
        if self.uv is None:
            self.uv = self.node("ShaderNodeUVMap", uv_map=UV_LAYER)
        return self.uv.outputs["UV"]

    def math(self, op, a, b=None):
        n = self.node("ShaderNodeMath", operation=op)
        for i, v in enumerate((a, b)):
            if v is None:
                continue
            if isinstance(v, (int, float)):
                n.inputs[i].default_value = float(v)
            else:
                self.link(v, n.inputs[i])
        return n.outputs[0]

    def vop(self, op, a, b=None):
        n = self.node("ShaderNodeVectorMath", operation=op)
        for i, v in enumerate((a, b)):
            if v is None:
                continue
            if isinstance(v, (tuple, list)):
                n.inputs[i].default_value = (float(v[0]), float(v[1]), float(v[2]))
            elif isinstance(v, (int, float)):
                n.inputs[i].default_value = (float(v), float(v), float(v))
            else:
                self.link(v, n.inputs[i])
        return n.outputs[0]

    def vmul(self, a, b):
        return self.vop("MULTIPLY", a, b)

    def vmix(self, fac, a, b):
        n = self.node("ShaderNodeMix", data_type="VECTOR", clamp_factor=True)
        if isinstance(fac, (int, float)):
            n.inputs[0].default_value = float(fac)
        else:
            self.link(fac, n.inputs[0])
        for idx, v in ((4, a), (5, b)):
            if isinstance(v, (tuple, list)):
                n.inputs[idx].default_value = (float(v[0]), float(v[1]), float(v[2]))
            elif isinstance(v, (int, float)):
                n.inputs[idx].default_value = (float(v), float(v), float(v))
            else:
                self.link(v, n.inputs[idx])
        return n.outputs[1]

    def openpbr_coat_tir_color(self, base_rgb, coat_weight):
        """OpenPBR 1.1 dielectric-slab TIR diffuse darkening (coat IOR = 1.5 -> K0 = 0.59635).
        Matches EEngine lighting_brdf.ts::openpbr_coat_tir_ratio bit-for-bit:
        full_tir = (1 - K0) / max(1 - clamp(albedo, 0, 1) * K0, 1e-4);
        result = base_rgb * mix(1, full_tir, clamp(coat_weight, 0, 1)).
        Exact identity at albedo = 1.0 (White Furnace) and coat_weight = 0.0."""
        k0 = 0.59635
        clamped = self.vop("MAXIMUM", self.vop("MINIMUM", base_rgb, 1.0), 0.0)
        denom = self.vop("MAXIMUM", self.vop("SUBTRACT", 1.0, self.vop("MULTIPLY", clamped, k0)), 1e-4)
        full_tir = self.vop("DIVIDE", 1.0 - k0, denom)
        ratio = self.vmix(coat_weight, 1.0, full_tir)
        return self.vop("MULTIPLY", base_rgb, ratio)

    def smix(self, fac, a, b):
        """Scalar lerp(a, b, clamp(fac, 0, 1)) matching WGSL mix(a, b, saturate(fac))."""
        if isinstance(fac, (int, float)) and isinstance(a, (int, float)) and isinstance(b, (int, float)):
            t = max(0.0, min(1.0, float(fac)))
            return float(a) * (1.0 - t) + float(b) * t
        n = self.node("ShaderNodeMix", data_type="FLOAT", clamp_factor=True)
        if isinstance(fac, (int, float)):
            n.inputs[0].default_value = float(fac)
        else:
            self.link(fac, n.inputs[0])
        for idx, v in ((2, a), (3, b)):
            if isinstance(v, (int, float)):
                n.inputs[idx].default_value = float(v)
            else:
                self.link(v, n.inputs[idx])
        return n.outputs[0]

    def openpbr_coat_base_roughness(self, rb, rc, coat_weight):
        """OpenPBR 1.1 coat-induced base roughness broadening: min(1, (rb^4 + 2 * wc * rc^4)^0.25)."""
        if isinstance(rb, (int, float)) and isinstance(rc, (int, float)) and isinstance(coat_weight, (int, float)):
            wc = max(0.0, min(1.0, float(coat_weight)))
            rb_c = max(0.0, float(rb))
            rc_c = max(0.0, float(rc))
            return min(1.0, (rb_c ** 4 + 2.0 * wc * (rc_c ** 4)) ** 0.25)
        wc = self.math("MINIMUM", self.math("MAXIMUM", coat_weight, 0.0), 1.0)
        rb_c = self.math("MAXIMUM", rb, 0.0)
        rc_c = self.math("MAXIMUM", rc, 0.0)
        rb4 = self.math("POWER", rb_c, 4.0)
        rc4 = self.math("POWER", rc_c, 4.0)
        sum4 = self.math("MAXIMUM", self.math("ADD", rb4, self.math("MULTIPLY", self.math("MULTIPLY", wc, 2.0), rc4)), 1e-12)
        broad = self.math("POWER", sum4, 0.25)
        return self.math("MINIMUM", broad, 1.0)

    def sample(self, imgs, slot):
        """Image Texture with the KHR transform. Returns (color socket, alpha socket) or None."""
        if not slot or slot.get("texture") not in imgs:
            return None
        img, meta = imgs[slot["texture"]]
        sx, sy = slot.get("scale", [1, 1])
        ox, oy = slot.get("offset", [0, 0])
        r = float(slot.get("rotation", 0.0))
        c, s = math.cos(r), math.sin(r)
        # Engine uv' = T R S uv (KHR); the layer stores b = (u, 1 - v), so b' = R(-r) S b + t (see module notes).
        tx = -s * sy + ox
        ty = -c * sy - oy + 1.0
        mp = self.node("ShaderNodeMapping", vector_type="POINT")
        mp.inputs["Location"].default_value = (tx, ty, 0.0)
        mp.inputs["Rotation"].default_value = (0.0, 0.0, -r)
        mp.inputs["Scale"].default_value = (sx, sy, 1.0)
        self.link(self.uv_out(), mp.inputs["Vector"])
        tex = self.node("ShaderNodeTexImage", image=img, interpolation="Linear",
                        extension=EXTENSION.get(int(meta.get("wrapS", 1)), "REPEAT"))
        self.link(mp.outputs["Vector"], tex.inputs["Vector"])
        return tex.outputs["Color"], tex.outputs["Alpha"]

    def channel(self, color, idx):
        sep = self.node("ShaderNodeSeparateColor")
        self.link(color, sep.inputs["Color"])
        return sep.outputs[idx]

    def normal_map(self, imgs, slot, strength):
        smp = self.sample(imgs, slot)
        if smp is None:
            return None
        nm = self.node("ShaderNodeNormalMap", space="TANGENT", uv_map=UV_LAYER)
        nm.inputs["Strength"].default_value = float(strength)
        self.link(smp[0], nm.inputs["Color"])
        return nm.outputs["Normal"]


# --------------------------------------------------------------------------------------------- materials

def set_input(bsdf, names, value):
    for n in names:
        if n in bsdf.inputs:
            bsdf.inputs[n].default_value = value
            return bsdf.inputs[n]
    return None


def make_material(m, imgs, contact_ao_distance, glass):
    mat = bpy.data.materials.new(name=m.get("name") or "mat")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    g = Graph(nt)
    out = g.node("ShaderNodeOutputMaterial")
    maps = m.get("maps", {})
    emissive = list(m.get("emissive", [0, 0, 0]))
    has_emission = max(emissive) > 0
    info = {"emission": has_emission, "bsdf": None, "emission_socket": None, "glass": glass}

    base = g.sample(imgs, maps.get("baseColor"))
    factor = m["baseColor"]
    color = g.vmul(base[0], factor) if base else None

    if m.get("unlit"):
        em = g.node("ShaderNodeEmission")
        if color is not None:
            g.link(color, em.inputs["Color"])
        else:
            em.inputs["Color"].default_value = (factor[0], factor[1], factor[2], 1.0)
        em.inputs["Strength"].default_value = 1.0
        g.link(em.outputs["Emission"], out.inputs["Surface"])
        info.update(emission=True, emission_socket=em.inputs["Strength"])
        return mat, info

    # Pre-resolve shared inputs so OpenPBR 1.1 clearcoat TIR darkening can darken ONLY the dielectric
    # diffuse lobe while preserving metallic F0 reflectance identically on partial metals (e.g. car paint).
    orm = g.sample(imgs, maps.get("orm"))
    rough_val = g.math("MULTIPLY", g.channel(orm[0], 1), m["roughness"]) if orm else float(m["roughness"])
    metal_factor = float(m["metallic"])
    metal_val = g.math("MULTIPLY", g.channel(orm[0], 2), metal_factor) if orm else metal_factor
    ior_val = float(m.get("ior", 1.5))

    spec = g.sample(imgs, maps.get("specular"))
    level = 0.5 * float(m.get("specular", 1.0))
    spec_level_val = g.math("MULTIPLY", spec[1], level) if spec else level
    sc = m.get("specularColor", [1, 1, 1])
    spec_col = g.sample(imgs, maps.get("specularColor"))
    spec_tint_val = g.vmul(spec_col[0], sc) if spec_col else (sc[0], sc[1], sc[2], 1.0)
    nrm = g.normal_map(imgs, maps.get("normal"), m.get("normalScale", 1.0))

    em_tex = g.sample(imgs, maps.get("emissive"))
    em_col_val = g.vmul(em_tex[0], emissive) if em_tex else (emissive[0], emissive[1], emissive[2], 1.0)
    if em_tex:
        has_emission = True

    cc = float(m.get("clearcoat", 0.0))
    cc_weight_val = None
    cc_rough_val = None
    cc_nrm = None
    if cc > 0:
        cc_tex = g.sample(imgs, maps.get("clearcoat"))
        cc_weight_val = g.math("MULTIPLY", g.channel(cc_tex[0], 0), cc) if cc_tex else cc
        ccr = float(m.get("clearcoatRoughness", 0.0))
        ccr_tex = g.sample(imgs, maps.get("clearcoatRoughness"))
        cc_rough_val = g.math("MULTIPLY", g.channel(ccr_tex[0], 1), ccr) if ccr_tex else ccr
        cc_nrm = g.normal_map(imgs, maps.get("clearcoatNormal"), m.get("clearcoatNormalScale", 1.0))

    # Coverage: 2 = alpha blend (engine separate translucency / OIT), 1 = alpha test, 0 = opaque.
    mode = int(m.get("transparencyMode", 0))
    alpha = g.math("MULTIPLY", base[1], float(m.get("alpha", 1.0))) if base else None
    alpha_val = 1.0
    if glass:
        alpha_val = 1.0
    elif mode == 2:
        alpha_val = alpha if alpha is not None else float(m.get("alpha", 1.0))
    elif mode == 1:
        a = alpha if alpha is not None else float(m.get("alpha", 1.0))
        cut = float(m.get("alphaCutoff", 0.5))
        alpha_val = (1.0 if a >= cut else 0.0) if isinstance(a, float) else g.math("GREATER_THAN", a, cut - 1e-6)

    def wire_principled(base_col, metallic_override, em_strength_sock, rough_override=None, ior_override=None):
        node = g.node("ShaderNodeBsdfPrincipled")
        if isinstance(base_col, (tuple, list)):
            node.inputs["Base Color"].default_value = (float(base_col[0]), float(base_col[1]), float(base_col[2]), 1.0)
        else:
            g.link(base_col, node.inputs["Base Color"])
        r_use = rough_val if rough_override is None else rough_override
        if isinstance(r_use, float):
            node.inputs["Roughness"].default_value = r_use
        else:
            g.link(r_use, node.inputs["Roughness"])
        if isinstance(metallic_override, float):
            node.inputs["Metallic"].default_value = metallic_override
        else:
            g.link(metallic_override, node.inputs["Metallic"])
        ior_use = ior_val if ior_override is None else ior_override
        if isinstance(ior_use, float):
            node.inputs["IOR"].default_value = ior_use
        else:
            g.link(ior_use, node.inputs["IOR"])
        if "Specular IOR Level" in node.inputs:
            if isinstance(spec_level_val, float):
                set_input(node, ["Specular IOR Level"], spec_level_val)
            else:
                g.link(spec_level_val, node.inputs["Specular IOR Level"])
        if "Specular Tint" in node.inputs:
            if isinstance(spec_tint_val, tuple):
                node.inputs["Specular Tint"].default_value = spec_tint_val
            else:
                g.link(spec_tint_val, node.inputs["Specular Tint"])
        if nrm is not None:
            g.link(nrm, node.inputs["Normal"])
        if has_emission:
            if isinstance(em_col_val, tuple):
                node.inputs["Emission Color"].default_value = em_col_val
            else:
                g.link(em_col_val, node.inputs["Emission Color"])
        if em_strength_sock is not None:
            g.link(em_strength_sock, node.inputs["Emission Strength"])
        else:
            node.inputs["Emission Strength"].default_value = 1.0 if has_emission else 0.0
        if cc > 0 and "Coat Weight" in node.inputs:
            if isinstance(cc_weight_val, float):
                node.inputs["Coat Weight"].default_value = cc_weight_val
            else:
                g.link(cc_weight_val, node.inputs["Coat Weight"])
            if isinstance(cc_rough_val, float):
                node.inputs["Coat Roughness"].default_value = cc_rough_val
            else:
                g.link(cc_rough_val, node.inputs["Coat Roughness"])
            set_input(node, ["Coat IOR"], 1.5)
            if cc_nrm is not None and "Coat Normal" in node.inputs:
                g.link(cc_nrm, node.inputs["Coat Normal"])
        if glass:
            set_input(node, ["Transmission Weight", "Transmission"], 1.0)
        if isinstance(alpha_val, float):
            node.inputs["Alpha"].default_value = alpha_val
        else:
            g.link(alpha_val, node.inputs["Alpha"])
        return node

    orig_base = color if color is not None else factor
    # Apply complete OpenPBR 1.1 dual-interface clearcoat physics (matches EEngine Card E):
    # 1) Relative dielectric base IOR under coat: eta_s = mix(ior, ior / 1.5, coat_weight) (eliminates +96% double Fresnel).
    # 2) Coat-induced base roughness broadening: r_b' = min(1, (r_b^4 + 2 * wc * r_c^4)^0.25).
    # 3) Dielectric-slab TIR diffuse darkening Delta(rho_d, K0 = 0.59635) isolated strictly to dielectric diffuse.
    pure_metal = (orm is None) and (metal_factor >= 1.0 - 1e-6)
    pure_dielectric = metal_factor <= 1e-6
    if cc > 0 and not glass:
        coated_rough = g.openpbr_coat_base_roughness(rough_val, cc_rough_val, cc_weight_val)
        coated_ior = g.smix(cc_weight_val, ior_val, ior_val / 1.5)
        if pure_metal:
            bsdf = wire_principled(orig_base, 1.0, None, rough_override=coated_rough, ior_override=ior_val)
            info["bsdf"] = bsdf
            info.update(emission=has_emission, emission_socket=bsdf.inputs["Emission Strength"])
            surface_out = bsdf.outputs["BSDF"]
        else:
            tir_base = g.openpbr_coat_tir_color(orig_base, cc_weight_val)
            if pure_dielectric:
                bsdf = wire_principled(tir_base, 0.0, None, rough_override=coated_rough, ior_override=coated_ior)
                info["bsdf"] = bsdf
                info.update(emission=has_emission, emission_socket=bsdf.inputs["Emission Strength"])
                surface_out = bsdf.outputs["BSDF"]
            else:
                em_val_node = g.node("ShaderNodeValue")
                em_val_node.outputs[0].default_value = 1.0 if has_emission else 0.0
                diel_bsdf = wire_principled(tir_base, 0.0, em_val_node.outputs[0], rough_override=coated_rough, ior_override=coated_ior)
                metal_bsdf = wire_principled(orig_base, 1.0, em_val_node.outputs[0], rough_override=coated_rough, ior_override=ior_val)
                mix_sh = g.node("ShaderNodeMixShader")
                if isinstance(metal_val, float):
                    mix_sh.inputs["Fac"].default_value = metal_val
                else:
                    g.link(metal_val, mix_sh.inputs["Fac"])
                g.link(diel_bsdf.outputs["BSDF"], mix_sh.inputs[1])
                g.link(metal_bsdf.outputs["BSDF"], mix_sh.inputs[2])
                info["bsdf"] = diel_bsdf
                info.update(emission=has_emission, emission_socket=em_val_node.outputs[0])
                surface_out = mix_sh.outputs["Shader"]
    else:
        bsdf = wire_principled(orig_base, metal_val, None)
        info["bsdf"] = bsdf
        info.update(emission=has_emission, emission_socket=bsdf.inputs["Emission Strength"])
        surface_out = bsdf.outputs["BSDF"]

    if hasattr(mat, "surface_render_method"):
        mat.surface_render_method = "BLENDED" if mode == 2 else "DITHERED"

    g.link(surface_out, out.inputs["Surface"])
    ao = g.node("ShaderNodeAmbientOcclusion", samples=16)
    ao.inputs["Distance"].default_value = float(contact_ao_distance)
    aov = g.node("ShaderNodeOutputAOV", aov_name="ContactAO")
    g.link(ao.outputs["AO"], aov.inputs["Value"])
    return mat, info


def build_meshes(desc, geom, contact_ao_distance, imgs=None, glass_names=()):
    imgs = imgs or {}
    infos = []
    mats = {}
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
        if m.get("uvOffset") is not None:
            uv = np.frombuffer(geom, dtype="<f4", count=tri * 6, offset=m["uvOffset"]).reshape(-1, 2).copy()
            uv[:, 1] = 1.0 - uv[:, 1]
            layer = me.uv_layers.new(name=UV_LAYER)
            layer.data.foreach_set("uv", uv.astype(np.float32).ravel())
        key = json.dumps(m["material"], sort_keys=True)
        if key not in mats:
            mats[key] = make_material(m["material"], imgs, contact_ao_distance, (m["material"].get("name") or "") in glass_names)
        mat, info = mats[key]
        me.materials.append(mat)
        infos.append(info)
        ob = bpy.data.objects.new(m["name"] or "mesh", me)
        ob.visible_shadow = bool(m.get("castShadow", True))
        bpy.context.collection.objects.link(ob)
    # unique material infos
    seen, uniq = set(), []
    for info in infos:
        if id(info) not in seen:
            seen.add(id(info))
            uniq.append(info)
    return uniq


# --------------------------------------------------------------------------------------------- world & lights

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


def set_world_map(scene, scene_dir, env):
    """Equirect float RGB (rows top-to-bottom, Blender convention) from the engine's physical sky bake."""
    w, h = int(env["width"]), int(env["height"])
    rgb = np.fromfile(os.path.join(scene_dir, env["file"]), dtype="<f4").reshape(h, w, 3)[::-1]
    rgba = np.concatenate([rgb, np.ones((h, w, 1), dtype=np.float32)], axis=2)
    img = bpy.data.images.new("EEngineSky", w, h, alpha=True, float_buffer=True)
    img.colorspace_settings.name = "Non-Color"
    img.pixels.foreach_set(np.ascontiguousarray(rgba, dtype=np.float32).ravel())
    img.update()
    world = bpy.data.worlds.new("EEngineWorld")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    tex = nt.nodes.new("ShaderNodeTexEnvironment")
    tex.image = img
    tex.interpolation = "Linear"
    tex.projection = "EQUIRECTANGULAR"
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = float(env.get("strength", 1.0))
    nt.links.new(tex.outputs["Color"], bg.inputs["Color"])
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])
    return bg


def set_world_from_desc(scene, desc, scene_dir):
    if desc.get("environmentMap"):
        return set_world_map(scene, scene_dir, desc["environmentMap"])
    return set_world(scene, desc["environment"]["constantRadiance"])


def _light_color(l):
    c = l.get("color", [1, 1, 1])
    return (float(c[0]), float(c[1]), float(c[2]))


def _aim(ob, emit_dir_engine):
    """Blender lights emit along local -Z: point +Z away from the emission direction."""
    d = Vector(e2b(emit_dir_engine)).normalized()
    ob.rotation_mode = "QUATERNION"
    ob.rotation_quaternion = (-d).to_track_quat("Z", "Y")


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
    data.color = _light_color(pl)
    data.energy = float(pl["intensity"]) * 4.0 * math.pi * LIGHT_SCALE["point"]
    data.shadow_soft_size = max(float(pl.get("radius", 0.0) or 0.0), 0.01)
    data.use_shadow = bool(pl.get("castsShadow", True))
    ob = bpy.data.objects.new(pl["name"] or "point", data)
    ob.location = e2b(pl["position"])
    bpy.context.collection.objects.link(ob)
    return ob


def add_spot(sl):
    data = bpy.data.lights.new(sl["name"] or "spot", "SPOT")
    data.color = _light_color(sl)
    data.energy = float(sl["intensity"]) * 4.0 * math.pi * LIGHT_SCALE["spot"]
    angle = max(float(sl["angle"]), 1e-3)
    data.spot_size = min(2.0 * angle, math.pi)
    cone, pen = math.cos(angle), math.cos(angle * (1.0 - max(0.0, min(1.0, float(sl.get("penumbra", 0.0))))))
    data.spot_blend = max(0.0, min(1.0, (pen - cone) / max(1.0 - cone, 1e-6)))
    data.shadow_soft_size = max(float(sl.get("radius", 0.0) or 0.0), 0.01)
    data.use_shadow = bool(sl.get("castsShadow", True))
    ob = bpy.data.objects.new(sl["name"] or "spot", data)
    ob.location = e2b(sl["position"])
    _aim(ob, sl["forward"])
    bpy.context.collection.objects.link(ob)
    return ob


def add_rect(rl):
    """Engine: +Z normal emits, +X right; Phi = intensity, L = Phi / (pi * sides * A). Two-sided -> back-to-back pair."""
    sides = 2 if rl.get("twoSided") else 1
    obs = []
    for k in range(sides):
        n = Vector(e2b(rl["normal"])).normalized() * (1 if k == 0 else -1)
        right = Vector(e2b(rl["right"]))
        right = (right - n * right.dot(n)).normalized()
        z = -n  # Blender area light emits along local -Z
        y = z.cross(right).normalized()
        data = bpy.data.lights.new(f"{rl['name'] or 'rect'}{'' if k == 0 else '.back'}", "AREA")
        data.shape = "RECTANGLE"
        data.size = float(rl["width"])
        data.size_y = float(rl["height"])
        data.color = _light_color(rl)
        data.energy = float(rl["intensity"]) / sides * LIGHT_SCALE["rect"]
        if hasattr(data, "spread"):
            data.spread = math.pi
        data.use_shadow = bool(rl.get("castsShadow", True))
        ob = bpy.data.objects.new(data.name, data)
        ob.matrix_world = Matrix((
            (right.x, y.x, z.x, 0), (right.y, y.y, z.y, 0), (right.z, y.z, z.z, 0), (0, 0, 0, 1)
        ))
        ob.location = e2b(rl["position"])
        bpy.context.collection.objects.link(ob)
        obs.append(ob)
    return obs


def add_directional(dl):
    data = bpy.data.lights.new(dl["name"] or "directional", "SUN")
    data.color = _light_color(dl)
    data.energy = float(dl["intensity"]) * LIGHT_SCALE["directional"]
    data.angle = max(2.0 * float(dl.get("radius", 0.0) or 0.0), math.radians(0.53))
    ob = bpy.data.objects.new(data.name, data)
    _aim(ob, dl["forward"])
    bpy.context.collection.objects.link(ob)
    return ob


def add_lights(desc):
    """Returns (sun object or None, list of local light objects)."""
    sun = add_sun(desc["sun"]) if desc["sun"]["enabled"] else None
    local = []
    for pl in desc.get("pointLights", []):
        local.append(add_point(pl))
    for sl in desc.get("spotLights", []):
        local.append(add_spot(sl))
    for rl in desc.get("rectLights", []):
        local.extend(add_rect(rl))
    for dl in desc.get("directionalLights", []):
        local.append(add_directional(dl))
    return sun, local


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
    data.shift_x = (-p[8] * 0.5) * (width / big) * -1.0
    data.shift_y = (-p[9] * 0.5) * (height / big) * -1.0
    ob = bpy.data.objects.new("EEngineCamera", data)
    ob.matrix_world = world
    bpy.context.collection.objects.link(ob)
    scene.camera = ob
    return {"fovYDeg": math.degrees(fov_y), "shift": [data.shift_x, data.shift_y]}


# --------------------------------------------------------------------------------------------- render

JUDGE_SETTINGS = ("samples", "seed", "use_adaptive_sampling", "adaptive_threshold", "use_denoising", "max_bounces",
                  "diffuse_bounces", "glossy_bounces", "transmission_bounces", "transparent_max_bounces", "volume_bounces",
                  "caustics_reflective", "caustics_refractive", "sample_clamp_direct", "sample_clamp_indirect",
                  "blur_glossy", "pixel_filter_type", "filter_width", "light_sampling_threshold",
                  "auto_scrambling_distance", "scrambling_distance", "use_light_tree")


def configure(scene, width, height, samples, bounces, denoise, caustics=False, transmission=False,
              filter_glossy=0.0, judge=False, lobes=None):
    if judge and denoise:
        raise ValueError("judge tier renders without denoising (refactoring plan V2 §2.9 R0-2)")
    lobes = dict(lobes or {})
    for k, v in lobes.items():
        if v is not None and v > bounces:
            raise ValueError(f"{k} bounce cap {v} exceeds max bounces {bounces}: raise the total with the lobe")
    scene.render.engine = "CYCLES"
    scene.cycles.samples = samples
    scene.cycles.seed = SEED
    scene.cycles.use_adaptive_sampling = not judge
    scene.cycles.adaptive_threshold = 0.01 if denoise else 0.002
    scene.cycles.use_denoising = denoise
    if denoise:
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
        scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        scene.cycles.denoising_prefilter = "ACCURATE"
    scene.cycles.max_bounces = bounces
    scene.cycles.diffuse_bounces = lobes.get("diffuse") if lobes.get("diffuse") is not None else min(bounces, 6)
    scene.cycles.glossy_bounces = lobes.get("glossy") if lobes.get("glossy") is not None else min(bounces, 6)
    scene.cycles.transmission_bounces = lobes.get("transmission") if lobes.get("transmission") is not None else min(bounces, 8)
    scene.cycles.transparent_max_bounces = 16
    scene.cycles.caustics_reflective = bool(caustics)
    scene.cycles.caustics_refractive = bool(caustics)
    scene.cycles.sample_clamp_direct = 0.0
    scene.cycles.sample_clamp_indirect = 0.0  # no clamp: clamping loses energy and would bias dark-hole checks
    scene.cycles.pixel_filter_type = "GAUSSIAN"
    scene.cycles.filter_width = 1.0
    scene.cycles.blur_glossy = float(filter_glossy)
    if judge:
        if hasattr(scene.cycles, "light_sampling_threshold"):
            scene.cycles.light_sampling_threshold = 0.0
        if hasattr(scene.cycles, "auto_scrambling_distance"):
            scene.cycles.auto_scrambling_distance = False
        if hasattr(scene.cycles, "scrambling_distance"):
            scene.cycles.scrambling_distance = 1.0
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.exposure = 0.0
    vl = scene.view_layers[0]
    # Transmission passes only when physical glass is rendered: each extra 1080p float pass costs ~25 MB of
    # host memory and the full set exhausted Blender's allocator on this machine.
    names = ["combined", "diffuse_direct", "diffuse_indirect", "diffuse_color", "glossy_direct", "glossy_indirect",
             "glossy_color", "emit", "normal", "position"]
    if transmission:
        names += ["transmission_direct", "transmission_indirect", "transmission_color"]
    for name in names:
        if hasattr(vl, f"use_pass_{name}"):
            setattr(vl, f"use_pass_{name}", True)
    for name in ("transmission_direct", "transmission_indirect", "transmission_color", "z"):
        if name not in names and hasattr(vl, f"use_pass_{name}"):
            setattr(vl, f"use_pass_{name}", False)
    if not any(a.name == "ContactAO" for a in vl.aovs):
        a = vl.aovs.add()
        a.name = "ContactAO"
        a.type = "VALUE"
    # Post-condition: read the settings back from Blender; a silently ignored property is a wrong reference.
    settings = {k: getattr(scene.cycles, k) for k in JUDGE_SETTINGS if hasattr(scene.cycles, k)}
    expect = {"blur_glossy": float(filter_glossy), "use_adaptive_sampling": not judge, "use_denoising": bool(denoise),
              "sample_clamp_direct": 0.0, "sample_clamp_indirect": 0.0, "pixel_filter_type": "GAUSSIAN", "filter_width": 1.0}
    if judge:
        expect.update({"light_sampling_threshold": 0.0, "auto_scrambling_distance": False})
    bad = {}
    for k, v in expect.items():
        got = settings.get(k, "<missing>")
        same = abs(got - v) <= 1e-6 if isinstance(v, float) and isinstance(got, (int, float)) else got == v
        if not same:
            bad[k] = {"got": got, "want": v}
    if bad:
        raise RuntimeError(f"T1 configure post-condition failed: {bad}")
    return settings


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
    "transDir": ("Transmission Direct", 3), "transInd": ("Transmission Indirect", 3), "transCol": ("Transmission Color", 3),
    "emit": ("Emission", 3), "normal": ("Normal", 3), "position": ("Position", 3), "contactAo": ("ContactAO", 1),
}
REQUIRED_MAIN = ("combined", "diffDir", "diffInd", "diffCol", "glossDir", "glossInd", "glossCol", "emit", "normal", "position", "contactAo")
SUN_PASSES = {
    "combined": ("Image", 3), "diffDir": ("Diffuse Direct", 3), "diffCol": ("Diffuse Color", 3),
    "glossDir": ("Glossy Direct", 3), "glossCol": ("Glossy Color", 3),
}


def load_calibration(path):
    if path and os.path.exists(path):
        with open(path, "r", encoding="utf-8") as f:
            cal = json.load(f)
        for k in LIGHT_SCALE:
            if k in cal.get("scale", {}):
                LIGHT_SCALE[k] = float(cal["scale"][k])
    return dict(LIGHT_SCALE)


def main():
    args = parse_args()
    global SEED
    SEED = args.seed
    out = os.path.abspath(args.out)
    os.makedirs(out, exist_ok=True)
    with open(args.desc, "r", encoding="utf-8") as f:
        desc = json.load(f)
    with open(args.geom, "rb") as f:
        geom = f.read()
    scene_dir = os.path.dirname(os.path.abspath(args.desc))
    scales = load_calibration(args.calibration)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    device = setup_device(scene, args.cpu)
    width, height = desc["camera"]["width"], desc["camera"]["height"]
    denoise = not args.no_denoise
    glass = tuple(x for x in args.glass_materials.split(",") if x)
    lobes = {"diffuse": args.diffuse_bounces, "glossy": args.glossy_bounces, "transmission": args.transmission_bounces}
    settings = configure(scene, width, height, args.samples, args.max_bounces, denoise, args.caustics, bool(glass),
                         filter_glossy=args.filter_glossy, judge=args.judge, lobes=lobes)
    imgs = load_textures(desc, scene_dir)
    infos = build_meshes(desc, geom, args.contact_ao_distance, imgs, glass)
    bg = set_world_from_desc(scene, desc, scene_dir)
    sun_ob, local = add_lights(desc)
    cam_info = setup_camera(scene, desc["camera"], width, height)

    t_main, main_planes = render_passes(scene, out, "main.", MAIN_PASSES)
    missing = [k for k in REQUIRED_MAIN if k not in main_planes]
    if missing:
        raise RuntimeError(f"T1 main render is missing passes {missing}")

    # Sun-only direct render: world black, local lights and emission off, no bounces.
    t_sun, sun_planes = 0.0, {}
    if sun_ob is not None and not args.skip_sun:
        bg.inputs["Strength"].default_value = 0.0
        for ob in local:
            ob.hide_render = True
        for info in infos:
            if info["emission"] and info["emission_socket"] is not None:
                info["emission_socket"].default_value = 0.0
        configure(scene, width, height, args.sun_samples, 0, False, False, filter_glossy=args.filter_glossy, judge=args.judge)
        t_sun, sun_planes = render_passes(scene, out, "sun.", SUN_PASSES)

    meta = {
        "protocol": "eengine-t1-cycles-v2",
        "blenderVersion": bpy.app.version_string,
        "device": device,
        "width": width, "height": height,
        "samples": args.samples, "sunSamples": args.sun_samples, "maxBounces": args.max_bounces, "seed": args.seed,
        "denoise": denoise, "caustics": bool(args.caustics), "glassMaterials": list(glass),
        "tier": "judge" if args.judge else "iterate", "filterGlossy": args.filter_glossy,
        "lobeBounces": {k: v for k, v in lobes.items() if v is not None},
        "settings": settings,
        "lightScale": scales,
        "contactAoDistance": args.contact_ao_distance,
        "environment": "map" if desc.get("environmentMap") else "constant",
        "textures": {"loaded": len(imgs), "declared": len(desc.get("textures", []))},
        "renderSeconds": {"main": round(t_main, 2), "sun": round(t_sun, 2)},
        "camera": cam_info,
        "planes": {"main": main_planes, "sun": sun_planes},
        "coordinates": "planes in Blender world space (x, y, z) = engine (x, -z, y); convert on load",
    }
    # Output manifest (plan V2 §2.4): a cache hit is valid only while every listed file still has this size and hash.
    import hashlib
    outputs = {}
    for group in (main_planes, sun_planes):
        for plane in group.values():
            fp = os.path.join(out, plane["file"])
            with open(fp, "rb") as fh:
                outputs[plane["file"]] = {"bytes": os.path.getsize(fp), "sha256": hashlib.sha256(fh.read()).hexdigest()}
    meta["outputs"] = outputs
    with open(os.path.join(out, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(f"[t1] done device={device} main={t_main:.1f}s sun={t_sun:.1f}s -> {out}", flush=True)


if __name__ == "__main__":
    main()
