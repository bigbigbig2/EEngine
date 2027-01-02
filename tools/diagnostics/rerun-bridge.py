"""
Generic Whole-Engine Rerun 3D Spatial & Timeline Bridge + Agent Spatial Analyzer.

Decoupled from temporary internal GPU structs: consumes standard spatial snapshots
(`eengine-spatial-snapshot-v1`), optional 2D AOV/ROI images, and optional per-frame
metric timelines, logging them into a Rerun `.rrd` recording for interactive 3D +
timeline inspection AND emitting a structured `spatial_analysis.json` for automated
Agent root-cause queries.

Supported whole-engine spatial primitives:
  - Camera frustum & pose (`world/camera`)
  - Occupied world surface-cache voxels (`world/voxels/surface_cache`)
  - Active world radiance probes (`world/probes/world`)
  - Focus pixel causal connections (`world/focus_pixel/*`: surface hit, screen probe,
    surrounding 8 world-probe weighted links, optical rays/paths)
  - Optional generic boxes/rays/points from any subsystem (VG culling, VSM cascades,
    optical TIR paths, dynamic dirty AABBs)
  - Synchronized 2D AOV / FLIP / ROI images (`images/*`)
  - Per-frame timeline scalars (`metrics/*`: gpuMs, flipMean, jod, vramMiB)
"""
import argparse
import json
import math
import os
import sys

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
_AUDIT_SITE = os.path.join(_REPO_ROOT, ".local", "tools", "render-audit-site")
if os.path.isdir(_AUDIT_SITE) and _AUDIT_SITE not in sys.path:
    sys.path.insert(0, _AUDIT_SITE)

import cv2
import numpy as np
import rerun as rr


def _tonemap_rgb_u8(rgb_n3, exposure=1.0):
    x = np.maximum(np.asarray(rgb_n3, dtype=np.float32) * exposure, 0.0)
    y = np.clip((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0)
    srgb = np.where(y <= 0.0031308, y * 12.92, 1.055 * np.power(np.maximum(y, 1e-7), 1.0 / 2.4) - 0.055)
    return np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)


def _log_snapshot(snap, seq_idx, images_map=None, scalars_map=None):
    frame_idx = int(snap.get("frameIndex", seq_idx))
    rr.set_time("frame", sequence=frame_idx)

    # 1. Camera pose & frustum (EEngine right-handed Y-up)
    cam = snap.get("camera") or {}
    pos = cam.get("position")
    vm = cam.get("viewMatrix")
    res = snap.get("resolution") or [1280, 720]
    if pos and vm and len(vm) == 16:
        # Column-major view matrix -> camera-to-world rotation (upper 3x3 transpose)
        m = np.array(vm, dtype=np.float32).reshape(4, 4).T  # row-major view
        rot_c2w = m[:3, :3].T
        # Rerun Pinhole expects +Z forward, +Y down (RDF); EEngine camera is -Z forward, +Y up (RUB).
        # Convert RUB -> RDF by flipping Y and Z columns of camera basis.
        rub_to_rdf = np.diag([1.0, -1.0, -1.0]).astype(np.float32)
        rot_rdf = rot_c2w @ rub_to_rdf
        rr.log("world/camera", rr.Transform3D(translation=pos, mat3x3=rot_rdf))
        fov_y = math.radians(float(cam.get("fovDegrees", 50.0)))
        fy = (float(res[1]) * 0.5) / max(math.tan(fov_y * 0.5), 1e-4)
        rr.log(
            "world/camera",
            rr.Pinhole(
                focal_length=[fy, fy],
                width=int(res[0]),
                height=int(res[1]),
                camera_xyz=rr.ViewCoordinates.RDF,
                image_plane_distance=1.5,
            ),
        )

    # 2. Active World Radiance Probes
    wp_sec = snap.get("worldProbes") or {}
    wp_items = wp_sec.get("items") or []
    invalid_probes = 0
    dirty_probes = 0
    if wp_items:
        p_pos = np.array([p["pos"] for p in wp_items], dtype=np.float32)
        p_rad = np.array([p["l1C0"] for p in wp_items], dtype=np.float32)
        p_col = _tonemap_rgb_u8(p_rad, exposure=1.5)
        radii = np.full(len(wp_items), 0.14, dtype=np.float32)
        for i, p in enumerate(wp_items):
            if not p.get("valid", False):
                p_col[i] = [255, 0, 220]
                radii[i] = 0.22
                invalid_probes += 1
            elif p.get("dirty", False):
                p_col[i] = [255, 220, 0]
                dirty_probes += 1
        rr.log("world/probes/world", rr.Points3D(positions=p_pos, colors=p_col, radii=radii))

    # 3. Occupied Surface-Cache Voxels around focusPos
    vox_sec = snap.get("surfaceVoxels") or {}
    vox_items = vox_sec.get("items") or []
    uncaptured_voxels = 0
    if vox_items:
        centers = np.array([v["center"] for v in vox_items], dtype=np.float32)
        half_sizes = np.array([[v["size"] * 0.48] * 3 for v in vox_items], dtype=np.float32)
        rads = np.array([v["radiance"] for v in vox_items], dtype=np.float32)
        cols = _tonemap_rgb_u8(rads, exposure=1.0)
        for i, v in enumerate(vox_items):
            if int(v.get("validFaces", 0)) == 0:
                cols[i] = [220, 20, 40]
                uncaptured_voxels += 1
        rr.log("world/voxels/surface_cache", rr.Boxes3D(centers=centers, half_sizes=half_sizes, colors=cols))

    # 4. Focus pixel causal rays & links (surface hit, screen probe, 8 world probe links, surface cell)
    fp = snap.get("focusPixel") or {}
    fp_stats = None
    if fp and fp.get("worldPos"):
        wpos = np.array(fp["worldPos"], dtype=np.float32)
        rr.log("world/focus_pixel/hit", rr.Points3D(positions=[wpos], colors=[[0, 255, 255]], radii=[0.08]))
        gbuf = fp.get("gbuffer") or {}
        if gbuf.get("geoNormal"):
            gn = np.array(gbuf["geoNormal"], dtype=np.float32)
            rr.log("world/focus_pixel/geo_normal", rr.LineStrips3D([[wpos, wpos + gn * 0.6]], colors=[[0, 255, 128]]))
        if gbuf.get("shadingNormal"):
            sn = np.array(gbuf["shadingNormal"], dtype=np.float32)
            rr.log("world/focus_pixel/shading_normal", rr.LineStrips3D([[wpos, wpos + sn * 0.5]], colors=[[80, 180, 255]]))

        tr = fp.get("transport") or {}
        sp = tr.get("screenProbe") or {}
        if sp.get("valid") and sp.get("position"):
            sp_pos = np.array(sp["position"], dtype=np.float32)
            rr.log("world/focus_pixel/screen_probe_link", rr.LineStrips3D([[wpos, sp_pos]], colors=[[255, 230, 40]]))

        wp_info = tr.get("worldProbes") or {}
        corners = wp_info.get("surroundingCorners") or []
        if corners:
            strips = []
            c_cols = []
            for c in corners:
                cpos = np.array(c["position"], dtype=np.float32)
                w_val = float(c.get("chebyshevWeight", 0.0))
                strips.append([wpos, cpos])
                c_cols.append([40, 240, 80] if w_val > 0.05 else [255, 60, 60])
            rr.log("world/focus_pixel/world_probe_links", rr.LineStrips3D(strips, colors=c_cols))

        sc = tr.get("worldSurfaceCache") or {}
        faces = sc.get("faces") or []
        captured_faces = sum(1 for f in faces if f.get("captured"))
        fp_stats = {
            "pixel": fp.get("pixel"),
            "worldPos": fp.get("worldPos"),
            "surfaceCacheSlot": sc.get("coarseSlot"),
            "surfaceCachePresentFaces": len(faces),
            "surfaceCacheCapturedFaces": captured_faces,
            "worldProbeCornerCount": len(corners),
            "positiveChebyshevCorners": sum(1 for c in corners if float(c.get("chebyshevWeight", 0.0)) > 1e-4),
            "screenProbeTemporalSupport": sp.get("temporalSupportFrames"),
            "stageAClosurePassed": ((tr.get("lightingTerms") or {}).get("stageAClosure") or {}).get("passed"),
        }

    # 5. Generic subsystem overlays (optional: VG boxes, VSM cascades, optical rays/TIR paths, dirty AABBs)
    for extra_box in snap.get("extraBoxes") or []:
        rr.log(
            f"world/extra/{extra_box['name']}",
            rr.Boxes3D(
                centers=np.array(extra_box["centers"], dtype=np.float32),
                half_sizes=np.array(extra_box["halfSizes"], dtype=np.float32),
                colors=np.array(extra_box.get("colors", [[255, 160, 40]]), dtype=np.uint8),
            ),
        )
    for extra_rays in snap.get("extraRays") or []:
        rr.log(
            f"world/extra/{extra_rays['name']}",
            rr.LineStrips3D(
                extra_rays["strips"],
                colors=np.array(extra_rays.get("colors", [[255, 60, 60]]), dtype=np.uint8),
            ),
        )

    # 6. Synchronized 2D images (AOVs, FLIP heatmaps, ROI crops)
    if images_map:
        for name, img_path in images_map.items():
            if os.path.isfile(img_path):
                buf = np.fromfile(img_path, dtype=np.uint8)
                bgr = cv2.imdecode(buf, cv2.IMREAD_COLOR) if buf.size else None
                if bgr is not None:
                    rr.log(f"images/{name}", rr.Image(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)))

    # 7. Per-frame timeline scalars
    if scalars_map:
        for k, v in scalars_map.items():
            if isinstance(v, (int, float)) and math.isfinite(v):
                rr.log(f"metrics/{k}", rr.Scalars(float(v)))

    return {
        "frameIndex": frame_idx,
        "worldProbesReturned": len(wp_items),
        "worldProbesTotal": wp_sec.get("totalFound", 0),
        "worldProbesInvalid": invalid_probes,
        "worldProbesDirty": dirty_probes,
        "surfaceVoxelsReturned": len(vox_items),
        "surfaceVoxelsTotalInRadius": vox_sec.get("totalFoundInRadius", 0),
        "surfaceVoxelsUncaptured": uncaptured_voxels,
        "focusPixelSummary": fp_stats,
    }


def main():
    p = argparse.ArgumentParser(description="EEngine Generic Rerun 3D & Timeline Bridge")
    p.add_argument("--snapshots", required=True, help="Comma-separated spatial_snapshot.json paths or directory")
    p.add_argument("--out-rrd", required=True, help="Output .rrd recording path")
    p.add_argument("--out-analysis", default="", help="Optional JSON spatial analysis summary for Agent")
    p.add_argument("--images", default="", help="Optional comma-separated name=path 2D PNGs to attach")
    p.add_argument("--scalars", default="", help="Optional JSON file mapping frameIndex or flat metrics -> numbers")
    p.add_argument("--app-id", default="eengine-diagnostics")
    args = p.parse_args()

    snap_paths = []
    for tok in args.snapshots.split(","):
        tok = tok.strip()
        if not tok:
            continue
        if os.path.isdir(tok):
            for fn in sorted(os.listdir(tok)):
                if fn.endswith(".json") and "spatial" in fn:
                    snap_paths.append(os.path.join(tok, fn))
        else:
            snap_paths.append(tok)
    if not snap_paths:
        raise ValueError("No spatial snapshot JSON files provided")

    images_map = {}
    if args.images:
        for pair in args.images.split(","):
            if "=" in pair:
                k, v = pair.split("=", 1)
                images_map[k.strip()] = v.strip()

    scalars_doc = {}
    if args.scalars and os.path.isfile(args.scalars):
        with open(args.scalars, "r", encoding="utf-8") as f:
            scalars_doc = json.load(f)

    os.makedirs(os.path.dirname(os.path.abspath(args.out_rrd)), exist_ok=True)
    rr.init(args.app_id)
    rr.save(args.out_rrd)
    rr.log("world", rr.ViewCoordinates.RIGHT_HAND_Y_UP, static=True)

    per_frame = []
    for i, spath in enumerate(snap_paths):
        with open(spath, "r", encoding="utf-8") as f:
            snap = json.load(f)
        f_scalars = scalars_doc.get(str(snap.get("frameIndex", i))) if isinstance(scalars_doc, dict) else None
        if f_scalars is None and isinstance(scalars_doc, dict) and all(isinstance(v, (int, float)) for v in scalars_doc.values()):
            f_scalars = scalars_doc
        per_frame.append(_log_snapshot(snap, i, images_map if i == 0 else None, f_scalars))

    # Flush Rerun recording stream before measuring file size or exiting
    rr.disconnect()

    analysis = {
        "protocol": "eengine-rerun-spatial-analysis-v1",
        "rrdPath": os.path.abspath(args.out_rrd),
        "rrdBytes": os.path.getsize(args.out_rrd) if os.path.isfile(args.out_rrd) else 0,
        "frameCount": len(per_frame),
        "frames": per_frame,
    }
    out_json = args.out_analysis or os.path.splitext(args.out_rrd)[0] + ".analysis.json"
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(analysis, f, indent=2)
        f.write("\n")
    print(f"[rerun-bridge] DONE rrd={args.out_rrd} ({analysis['rrdBytes']} B) frames={len(per_frame)}", flush=True)


if __name__ == "__main__":
    main()
