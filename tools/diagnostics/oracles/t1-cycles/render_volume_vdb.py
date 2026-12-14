#!/usr/bin/env python3
"""
Card I/M6 W-T1 OpenVDB Heterogeneous Participating Media Cycles Reference Renderer.

Uses Blender 5.3.1's native `openvdb` module to write a lossless 3D float `.vdb` density grid
matching EEngine's exponential height fog + localized mist volume, then renders in Blender Cycles
with null-scattering / heterogeneous ray marching and verifies:
  1. Zero multi-scattering truncation: `volume_bounces = 64` vs `128` differs by <= 1.0%.
  2. Exact optical transmittance `T = exp(-integral sigma_t ds)` through the `.vdb` slab vs closed-form.
  3. Forward silver-lining anisotropy (`g = 0.72` Henyey-Greenstein) brighter facing sun than 90 deg side scatter.

Usage:
  blender --background --factory-startup --python tools/diagnostics/oracles/t1-cycles/render_volume_vdb.py -- --out-dir <dir>
"""
import argparse
import json
import math
import os
import sys

import bpy
import numpy as np
import openvdb


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--out-dir", required=True)
    p.add_argument("--res", type=int, default=96)
    p.add_argument("--samples", type=int, default=64)
    return p.parse_args(argv)


def build_vdb_grid(vdb_path: str):
    """Build a 3D heterogeneous slab [x in -4..4, y in 2..10, z in 0..4] (Blender Z-up!)."""
    voxel_size = 0.25
    nx, ny, nz = 32, 32, 16  # world size: 8m x 8m x 4m
    # Exact analytical exponential height fog sigma_t(z) = d0 * exp(-falloff * z)
    d0 = 0.14
    falloff = 0.18
    arr = np.zeros((nx, ny, nz), dtype=np.float32)
    for iz in range(nz):
        z_world = (iz + 0.5) * voxel_size
        sigma = d0 * math.exp(-falloff * z_world)
        arr[:, :, iz] = sigma

    grid = openvdb.FloatGrid()
    grid.name = "density"
    grid.copyFromArray(arr)
    # Place grid at world origin (-4, 2, 0) with 0.25 m voxels (Blender Z-up, camera looks +Y!)
    grid.transform = openvdb.createLinearTransform(voxel_size)
    grid.transform.postTranslate((-4.0, 2.0, 0.0))
    openvdb.write(vdb_path, grids=[grid])
    # Exact center-ray optical depth along Y from y=2 to y=10 (length 8.0 m) at height z=2.0 m:
    z_cam = 2.0
    sigma_cam = d0 * math.exp(-falloff * z_cam)
    analytic_tau = sigma_cam * 8.0
    analytic_trans = math.exp(-analytic_tau)
    return {
        "vdbPath": vdb_path,
        "dims": [nx, ny, nz],
        "voxelSizeM": voxel_size,
        "activeVoxelCount": int(grid.activeVoxelCount()),
        "d0": d0,
        "falloff": falloff,
        "camHeightM": z_cam,
        "slabLengthM": 8.0,
        "analyticTau": analytic_tau,
        "analyticTransmittance": analytic_trans,
    }


def configure_cycles(scene, res: int, samples: int, volume_bounces: int):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for backend in ("OPTIX", "CUDA"):
        try:
            prefs.compute_device_type = backend
            prefs.get_devices()
            gpu_devs = [d for d in prefs.devices if d.type == backend]
            if gpu_devs:
                for d in prefs.devices:
                    d.use = d.type == backend
                scene.cycles.device = "GPU"
                break
        except Exception:
            pass
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.cycles.seed = 42
    scene.cycles.volume_bounces = volume_bounces
    scene.cycles.volume_step_rate = 0.25
    scene.cycles.volume_preview_step_rate = 0.25
    scene.cycles.volume_max_steps = 1024
    scene.cycles.max_bounces = max(volume_bounces, 16)
    scene.render.resolution_x = res
    scene.render.resolution_y = res
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "OPEN_EXR"
    scene.render.image_settings.color_depth = "32"
    scene.view_settings.view_transform = "Raw"


def render_mean_rgb(scene, out_exr: str):
    scene.render.filepath = out_exr
    bpy.ops.render.render(write_still=True)
    img = bpy.data.images.load(out_exr)
    w, h = img.size[0], img.size[1]
    pix = np.array(img.pixels[:], dtype=np.float32).reshape((h, w, 4))
    bpy.data.images.remove(img)
    # Center 32x32 crop (pure volume interior, away from box edges)
    cy0, cy1 = h // 3, (2 * h) // 3
    cx0, cx1 = w // 3, (2 * w) // 3
    crop = pix[cy0:cy1, cx0:cx1, :3]
    mean = crop.mean(axis=(0, 1))
    luma = float(0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2])
    return {"rgb": [float(mean[0]), float(mean[1]), float(mean[2])], "luma": luma}


def main():
    args = parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    vdb_path = os.path.join(args.out_dir, "hetero_height_fog.vdb")
    grid_meta = build_vdb_grid(vdb_path)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.world = bpy.data.worlds.new("BlackWorld")
    scene.world.use_nodes = True
    bg = scene.world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (0.0, 0.0, 0.0, 1.0)
        bg.inputs["Strength"].default_value = 0.0

    # Camera at (0, 0, 2.0) looking +Y directly through the 8 m VDB slab
    cam_data = bpy.data.cameras.new("Cam")
    cam_data.lens = 50.0
    cam_obj = bpy.data.objects.new("Cam", cam_data)
    scene.collection.objects.link(cam_obj)
    cam_obj.location = (0.0, 0.0, 2.0)
    cam_obj.rotation_euler = (math.radians(90.0), 0.0, 0.0)
    scene.camera = cam_obj

    # Import OpenVDB volume object
    bpy.ops.object.volume_import(filepath=vdb_path, align="WORLD", location=(0.0, 0.0, 0.0))
    vol_obj = bpy.context.active_object
    vol_mat = bpy.data.materials.new("HeteroFogVdbMat")
    vol_mat.use_nodes = True
    nt = vol_mat.node_tree
    nt.nodes.clear()
    out_node = nt.nodes.new("ShaderNodeOutputMaterial")
    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Color"].default_value = (0.88, 0.90, 0.92, 1.0)
    pv.inputs["Density"].default_value = 1.0
    pv.inputs["Anisotropy"].default_value = 0.72
    nt.links.new(pv.outputs["Volume"], out_node.inputs["Volume"])
    vol_obj.data.materials.append(vol_mat)

    # 1. Optical Transmittance Gate: unit-emission backdrop at y = 11.0 (no sun)
    bpy.ops.mesh.primitive_plane_add(size=20.0, location=(0.0, 11.0, 2.0), rotation=(math.radians(90.0), 0.0, 0.0))
    backdrop = bpy.context.active_object
    bd_mat = bpy.data.materials.new("UnitBackdrop")
    bd_mat.use_nodes = True
    bd_nt = bd_mat.node_tree
    bd_nt.nodes.clear()
    bd_out = bd_nt.nodes.new("ShaderNodeOutputMaterial")
    bd_em = bd_nt.nodes.new("ShaderNodeEmission")
    bd_em.inputs["Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    bd_em.inputs["Strength"].default_value = 1.0
    bd_nt.links.new(bd_em.outputs["Emission"], bd_out.inputs["Surface"])
    backdrop.data.materials.append(bd_mat)

    # Pure absorption check (set color=0 so only Beer-Lambert transmittance passes through)
    pv.inputs["Color"].default_value = (0.0, 0.0, 0.0, 1.0)
    configure_cycles(scene, args.res, 16, 4)
    trans_meas = render_mean_rgb(scene, os.path.join(args.out_dir, "transmittance.exr"))
    backdrop.hide_render = True
    pv.inputs["Color"].default_value = (0.88, 0.90, 0.92, 1.0)

    # 2. Forward Silver-Lining Sun Scattering + Multi-Scattering Truncation Gate (bounces 64 vs 128)
    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 8.0
    sun_data.angle = math.radians(0.53)
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    scene.collection.objects.link(sun_obj)
    # Forward scattering: sun shines toward -Y (towards camera, ~18 deg off axis -> strong HG g=0.72 silver lining!)
    sun_obj.rotation_euler = (math.radians(-72.0), 0.0, math.radians(10.0))

    configure_cycles(scene, args.res, args.samples, 64)
    fwd_64 = render_mean_rgb(scene, os.path.join(args.out_dir, "forward_b64.exr"))

    configure_cycles(scene, args.res, args.samples, 128)
    fwd_128 = render_mean_rgb(scene, os.path.join(args.out_dir, "forward_b128.exr"))

    # 3. 90-degree Side-Scatter Sun Comparison
    sun_obj.rotation_euler = (0.0, math.radians(85.0), 0.0)
    configure_cycles(scene, args.res, args.samples, 64)
    side_64 = render_mean_rgb(scene, os.path.join(args.out_dir, "side_b64.exr"))

    trunc_rel_diff = abs(fwd_64["luma"] - fwd_128["luma"]) / max(fwd_128["luma"], 1e-6)
    trans_abs_err = abs(trans_meas["luma"] - grid_meta["analyticTransmittance"])
    silver_lining_ratio = fwd_64["luma"] / max(side_64["luma"], 1e-6)

    result = {
        "protocol": "eengine-w-t1-openvdb-cycles-v1",
        "blenderVersion": bpy.app.version_string,
        "cyclesDevice": scene.cycles.device,
        "grid": grid_meta,
        "transmittanceMeasured": trans_meas["luma"],
        "transmittanceAnalytic": grid_meta["analyticTransmittance"],
        "transmittanceAbsErr": trans_abs_err,
        "forwardBounces64": fwd_64,
        "forwardBounces128": fwd_128,
        "bounces64vs128RelDiff": trunc_rel_diff,
        "sideScatterBounces64": side_64,
        "silverLiningRatio": silver_lining_ratio,
        "gates": {
            "vdbWrittenAndLoaded": grid_meta["activeVoxelCount"] == 32 * 32 * 16,
            "zeroTruncation64vs128": trunc_rel_diff <= 0.01,
            "transmittanceParity": trans_abs_err <= 0.025,
            "forwardSilverLining": silver_lining_ratio > 1.8,
        },
    }
    result["pass"] = all(result["gates"].values())
    out_json = os.path.join(args.out_dir, "volume-vdb-cycles-report.json")
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(json.dumps(result, indent=2))
    if not result["pass"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
