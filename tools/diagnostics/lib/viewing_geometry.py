"""Single viewing geometry for FLIP and ColorVideoVDP (refactoring plan V2 §2.9 R0-1).

Both metrics must judge the same act of seeing. FLIP takes pixels per degree, ColorVideoVDP a named display
model; both come from tools/diagnostics/viewing-geometry.json and are cross-checked before any scoring:
  1. the file's ppd equals the ppd implied by its own resolution / diagonal / distance;
  2. the installed ColorVideoVDP display model has the same resolution, size, distance and peak luminance,
     and its own geometry yields the same ppd.
Any mismatch is INVALID (exit 2 under the verdict contract), never a silent fallback to a library default.
EENGINE_VIEWING_GEOMETRY overrides the file path (negative controls only).
"""
import json
import math
import os
import sys

EXIT_INVALID = 2
PPD_TOLERANCE = 0.01
DEFAULT_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "viewing-geometry.json")
REQUIRED = ("resolution", "diagonalInches", "distanceM", "peakNits", "cvvdpDisplay", "ppd")


class ViewingGeometryError(RuntimeError):
    pass


def path():
    return os.environ.get("EENGINE_VIEWING_GEOMETRY") or DEFAULT_PATH


def load(p=None):
    p = p or path()
    try:
        with open(p, encoding="utf-8") as f:
            g = json.load(f)
    except (OSError, ValueError) as e:
        raise ViewingGeometryError(f"viewing geometry unreadable: {p}: {e}")
    missing = [k for k in REQUIRED if k not in g]
    if missing:
        raise ViewingGeometryError(f"viewing geometry {p} lacks {missing}")
    g["_path"] = p
    return g


def geometric_ppd(g):
    """Pixels per degree at the screen centre: one pixel's visual angle, inverted."""
    w, h = g["resolution"]
    width_m = g["diagonalInches"] * 0.0254 * w / math.hypot(w, h)
    pixel_m = width_m / w
    return 1.0 / math.degrees(2.0 * math.atan(pixel_m / (2.0 * g["distanceM"])))


def check_static(g):
    implied = geometric_ppd(g)
    if abs(implied - float(g["ppd"])) > PPD_TOLERANCE:
        raise ViewingGeometryError(f"ppd {g['ppd']} disagrees with its own geometry ({implied:.4f})")
    return implied


def _cvvdp_model(pycvvdp, name):
    root = os.path.dirname(pycvvdp.__file__)
    for d, _, files in os.walk(root):
        if "display_models.json" in files:
            with open(os.path.join(d, "display_models.json"), encoding="utf-8") as f:
                models = json.load(f)
            if name in models:
                return models[name]
    raise ViewingGeometryError(f"ColorVideoVDP display model '{name}' not found under {root}")


def check_cvvdp(g, pycvvdp):
    m = _cvvdp_model(pycvvdp, g["cvvdpDisplay"])
    pairs = [("resolution", list(m.get("resolution", [])), list(g["resolution"])),
             ("viewing_distance_meters", m.get("viewing_distance_meters"), g["distanceM"]),
             ("diagonal_size_inches", m.get("diagonal_size_inches"), g["diagonalInches"]),
             ("max_luminance", m.get("max_luminance"), g["peakNits"])]
    bad = [f"{k}: cvvdp {a} != geometry {b}" for k, a, b in pairs if a != b]
    if bad:
        raise ViewingGeometryError("ColorVideoVDP display model differs from viewing geometry: " + "; ".join(bad))
    geo = pycvvdp.vvdp_display_geometry(tuple(g["resolution"]), diagonal_size_inches=g["diagonalInches"],
                                        distance_m=g["distanceM"])
    ppd = float(geo.get_ppd())
    if abs(ppd - float(g["ppd"])) > PPD_TOLERANCE:
        raise ViewingGeometryError(f"ColorVideoVDP ppd {ppd:.4f} != FLIP ppd {g['ppd']}")
    return ppd


def flip_parameters(g):
    return {"ppd": float(g["ppd"])}


def identity(g, cvvdp_ppd=None):
    return {"ppd": float(g["ppd"]), "cvvdpDisplay": g["cvvdpDisplay"], "cvvdpPpd": cvvdp_ppd,
            "resolution": list(g["resolution"]), "diagonalInches": g["diagonalInches"],
            "distanceM": g["distanceM"], "peakNits": g["peakNits"]}


def require():
    """Load and cross-check, or print an INVALID record and exit 2. Returns (geometry, identity)."""
    try:
        g = load()
        check_static(g)
        try:
            import pycvvdp
        except ImportError:
            raise ViewingGeometryError("pycvvdp unavailable: cannot verify the ColorVideoVDP display model")
        cv = check_cvvdp(g, pycvvdp)
        return g, identity(g, cv)
    except ViewingGeometryError as e:
        print(json.dumps({"stage": "invalid", "reason": str(e)}, ensure_ascii=False), flush=True)
        sys.exit(EXIT_INVALID)
