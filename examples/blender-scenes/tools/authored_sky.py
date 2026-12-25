"""Exact Cycle 5.3 authored sky profile export. Not an angular LUT fit.

Hosek/Wilkie coefficients: BSD-3-Clause, copyright 2012–2013 Lukas Hosek
and Alexander Wilkie. Source data and polynomial from Blender commit
02f0899d78e3, intern/sky/source/sky_hosek_data.h and sky_hosek.cpp.
The host float sky parameters and actual RGB curve sampling follow
Cycles scene/shader_nodes.cpp and blender/util.h (Apache-2.0).
"""
import functools
import hashlib
import math
from pathlib import Path
import re
import struct

_SOURCE = "02f0899d78e3"
_DATA_BLOB = "27a680b6bbd3bf0f929d9ddec930e7534f248da9"

def f32(x):
    return struct.unpack("<f", struct.pack("<f", x))[0]

@functools.lru_cache(maxsize=1)
def _data():
    src = (Path(__file__).parent / "third-party" / "sky_hosek_data.h").read_bytes()
    # Git blob identity is intentionally identical to the matching Blender build.
    if hashlib.sha1(b"blob " + str(len(src)).encode() + b"\0" + src).hexdigest() != _DATA_BLOB:
        raise ValueError("Hosek authored coefficient source identity changed")
    text = re.sub(r"/\*.*?\*/|//[^\n]*", "", src.decode(), flags=re.S)
    def arr(name, length):
        match = re.search(r"static const double " + name + r"\[\] = \{([^}]+)\};", text)
        if not match:
            raise ValueError("Missing exact XYZ dataset " + name)
        nums = [float(s.strip()) for s in match.group(1).split(",") if s.strip()]
        if len(nums) != length or not all(map(math.isfinite, nums)):
            raise ValueError("Invalid exact XYZ dataset " + name)
        return nums
    return tuple((arr("datasetXYZ" + str(i), 1080), arr("datasetXYZRad" + str(i), 120)) for i in (1, 2, 3))

def _cook(table, stride, turbidity, albedo, solar_elevation):
    # Original order: black ground/lower turbidity, white/lower,
    # black/upper, white/upper; original quintic Bezier interpolation.
    integer = int(turbidity)
    fraction = turbidity - integer
    t = (solar_elevation / (math.pi / 2.0)) ** (1.0 / 3.0)
    u = 1.0 - t
    def bezier(base, i):
        v = [table[base + j * stride + i] for j in range(6)]
        return (u**5*v[0] + 5*u**4*t*v[1] + 10*u**3*t**2*v[2]
                + 10*u**2*t**3*v[3] + 5*u*t**4*v[4] + t**5*v[5])
    def at(g, k, i):
        return bezier((g * 10 + k - 1) * stride * 6, i)
    values = []
    for i in range(stride):
        v = (1-albedo)*(1-fraction)*at(0, integer, i)
        v += albedo*(1-fraction)*at(1, integer, i)
        if integer < 10:
            v += (1-albedo)*fraction*at(0, integer+1, i)
            v += albedo*fraction*at(1, integer+1, i)
        values.append(f32(v))
    return values

def source_coefficients(sky):
    direction = [f32(x) for x in sky["sunDirectionBlender"]]
    turbidity = f32(sky["turbidity"])
    albedo = f32(sky["groundAlbedo"])
    if not (1.0 <= turbidity <= 10.0 and 0.0 <= albedo <= 1.0 and
            all(map(math.isfinite, direction)) and abs(sum(x*x for x in direction)-1) <= 1e-5):
        raise ValueError("Unsupported original Hosek physical parameters")
    half_pi = f32(math.pi / 2)
    theta = min(half_pi, max(0.0, f32(math.acos(direction[2]))))
    phi = f32(math.atan2(direction[0], direction[1]))
    elevation = f32(half_pi - theta)
    pairs = [(_cook(c, 9, turbidity, albedo, elevation), _cook(r, 1, turbidity, albedo, elevation)[0]) for c, r in _data()]
    return {"sunTheta": theta, "sunPhi": phi, "configXYZ": [v[0] for v in pairs],
            "radianceXYZ": [v[1] for v in pairs], "coefficientBlob": _DATA_BLOB}

def source_curve_table(mapping):
    # Exactly Cycles curvemapping_color_to_array(..., RAMP_TABLE_SIZE=256,true).
    # This uses Blender's own BKE CurveMap evaluator, not fitted angular samples.
    minimum = f32(min(float(curve.points[0].location[0]) for curve in mapping.curves))
    maximum = f32(max(float(curve.points[-1].location[0]) for curve in mapping.curves))
    if not maximum > minimum:
        raise ValueError("Invalid RGB curve domain")
    mapping.update()
    mapping.initialize()
    width = f32(maximum-minimum)
    result = []
    for i in range(257):
        t = f32(minimum + f32(f32(i/256)*width))
        common = mapping.evaluate(mapping.curves[3], t)
        result.append([f32(mapping.evaluate(mapping.curves[k], common)) for k in range(3)])
    return {"min": minimum, "max": maximum, "extrapolate": mapping.extend == "EXTRAPOLATED",
            "table": result}

def source_xyz_matrix():
    # Current Blender film source uses inverse(scene_linear→ACES AP0) times
    # inverse(ACES AP0→XYZ-D65) with the exact published f32 constants.
    import numpy as np
    import PyOpenColorIO as ocio
    config = ocio.GetCurrentConfig()
    role = config.getRoleColorSpace("scene_linear")
    if config.hasRole("aces_interchange"):
        processor = config.getProcessor("scene_linear", "aces_interchange").getDefaultCPUProcessor()
        cols = [processor.applyRGB([float(i == j) for i in range(3)]) for j in range(3)]
        scene_to_aces = np.asarray(cols, dtype=np.float32).T
        ap0_to_xyz = np.asarray([[.938280,-.004451,.016628],[.337369,.729522,-.066890],[.001174,-.003711,1.091595]],dtype=np.float32)
        xyz_to_scene = np.linalg.inv(scene_to_aces) @ np.linalg.inv(ap0_to_xyz)
    elif config.hasRole("XYZ"):
        processor = config.getProcessor("scene_linear", "XYZ").getDefaultCPUProcessor()
        cols = [processor.applyRGB([float(i == j) for i in range(3)]) for j in range(3)]
        xyz_to_scene = np.linalg.inv(np.asarray(cols,dtype=np.float32).T)
    else:
        xyz_to_scene = [[3.2409699,-1.5373832,-.4986108],[-.9692436,1.8759675,.0415551],[.0556301,-.2039770,1.0569715]]
    return {"sceneLinear": role, "xyzToLinearRgb": [[f32(x) for x in row] for row in xyz_to_scene]}

def source_evaluation(sky, mapping):
    import bpy
    build = bpy.app.build_hash.decode()
    if build != _SOURCE:
        raise ValueError("Unverified Blender build for authored sky evaluator: " + build)
    result = {"kind": "cycles-hosek-rgb-curve-v1", "blenderBuild": build,
              **source_coefficients(sky), **source_xyz_matrix(),
              "rgbCurveSource": source_curve_table(mapping)}
    if result["sceneLinear"] != "Linear Rec.709":
        raise ValueError("Non-Rec709 authored color-space profile requires explicit source transport")
    return result
