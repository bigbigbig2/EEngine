"""CPU evidence contract shared by the Cycles producer and the A/B/C reader."""
import hashlib
import json
import os
import re
import struct

BINDING = "eengine-flagship-binding-v1"
SCENE_FIELDS = ("sceneId", "resolution", "pixelAspect", "cameras", "world", "sun", "lights", "directionalPortalProfiles")


def read_json(path):
    with open(path, encoding="utf-8") as stream:
        return json.load(stream)


def file_record(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return {"path": os.path.abspath(path).replace("\\", "/"), "bytes": os.path.getsize(path), "sha256": digest.hexdigest()}


def verify_file(path, record):
    actual = file_record(path)
    if actual["bytes"] != record.get("bytes") or actual["sha256"] != record.get("sha256"):
        raise ValueError("INVALID: content changed: " + path)


def validate_input(value, expected=None):
    request = value.get("request", {})
    if request.get("protocol") != BINDING or not isinstance(value.get("dependencies"), list):
        raise ValueError("UNVERIFIED: missing dependency-bound input receipt")
    if expected is not None and request != expected:
        raise ValueError("STALE: input request changed")
    if len(request.get("files", [])) < 3:
        raise ValueError("INVALID: incomplete producer/primary input identity")
    for record in request["files"] + value["dependencies"]:
        verify_file(record["path"], record)
    if "sceneInfo" in request:
        info = read_json(request["sceneInfo"]["path"])
        linear = {field: info[field] for field in SCENE_FIELDS if field in info}
        if linear != request["sceneInfo"]["linear"]:
            raise ValueError("STALE: converted scene/camera/lighting changed")


def verify_outputs(directory, outputs, required):
    if not outputs or any(name not in outputs for name in required):
        raise ValueError("UNVERIFIED: missing required reference output")
    for name, record in outputs.items():
        if name != os.path.basename(name) or "/" in name or "\\" in name:
            raise ValueError("INVALID: output path escapes directory")
        verify_file(os.path.join(directory, name), record)


def validate_seed(directory, prefix, seed, request):
    meta = read_json(os.path.join(directory, f"{prefix}_s{seed}_meta.json"))
    expected = dict(request, seed=seed)
    validate_input(meta.get("input", {}), expected)
    if (meta.get("protocol") != "eengine-flagship-cycles-seed-v1" or meta.get("seed") != seed or meta.get("mode") != prefix or meta.get("sceneId") != request["sceneId"]
            or meta.get("samplesPerSeed") != request["quality"]["samplesPerSeed"]
            or meta.get("maxBounces") != request["quality"]["maxBounces"]
            or meta.get("blenderVersion") != request["blender"]
            or [meta.get("width"), meta.get("height")] != request["resolution"]):
        raise ValueError("INVALID: seed identity/quality/grid mismatch")
    settings = {"samples": request["quality"]["samplesPerSeed"], "seed": seed, "max_bounces": request["quality"]["maxBounces"],
                "use_denoising": False, "use_adaptive_sampling": False, "sample_clamp_direct": 0, "sample_clamp_indirect": 0,
                "blur_glossy": 0, "caustics_reflective": True, "caustics_refractive": True}
    if any(meta.get("settings", {}).get(field) != value for field, value in settings.items()):
        raise ValueError("INVALID: actual Cycles settings mismatch")
    filename = f"{prefix}_s{seed}.f32"
    verify_outputs(directory, meta.get("outputs"), [filename])
    if meta["outputs"][filename]["bytes"] != meta["width"] * meta["height"] * 12:
        raise ValueError("INVALID: seed RGB extent mismatch")
    return meta


def png_grid(path):
    with open(path, "rb") as stream:
        header = stream.read(24)
    if len(header) != 24 or header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR":
        raise ValueError("INVALID: PNG header: " + path)
    return list(struct.unpack(">II", header[16:24]))


def validate_manifest(directory, manifest):
    if manifest.get("protocol") != "eengine-reference-v2" or manifest.get("bindingProtocol") != BINDING:
        raise ValueError("UNVERIFIED: legacy flagship reference requires dependency identity")
    required = []
    for prefix in ("source", "canonical"):
        identity = manifest[prefix]
        validate_input(identity.get("input", {}))
        request = identity["input"]["request"]
        if request["mode"] != prefix or request["sceneId"] != manifest["sceneId"] or request["resolution"] != manifest["resolution"]:
            raise ValueError("INVALID: reference scene/grid mismatch")
        primary = identity.get("sourceHash" if prefix == "source" else "sceneHash")
        if (primary != request["files"][0]["sha256"] or identity.get("blender") != request["blender"]
                or any(identity.get("quality", {}).get(field) != value for field, value in request["quality"].items())):
            raise ValueError("INVALID: reference primary/quality mismatch")
        seeds = identity.get("quality", {}).get("seeds", [])
        if len(seeds) < 2 or len(set(seeds)) != len(seeds):
            raise ValueError("INVALID: reference seed set")
        for seed in seeds:
            meta = validate_seed(directory, prefix, seed, request)
            if meta["input"]["dependencies"] != identity["input"]["dependencies"]:
                raise ValueError("INVALID: seed ensemble dependency mismatch")
        required.extend([f"{prefix}_s{seed}.f32" for seed in seeds])
        required.extend([prefix + "_linear.f32", prefix + "_engine_display.png"])
    documents = manifest.get("keyDocuments", {})
    specifications = {
        "linearKey": ("A", manifest["source"], manifest["linearKey"]),
        "canonicalKey": ("B", manifest["canonical"], manifest["canonicalKey"]),
        "sourceEngine": ("display", {"linear": manifest["linearKey"], "transform": manifest["displayTransform"]}, manifest["displayKeys"]["sourceEngine"]),
        "canonicalEngine": ("display", {"linear": manifest["canonicalKey"], "transform": manifest["displayTransform"]}, manifest["displayKeys"]["canonicalEngine"]),
    }
    for name, (domain, fields, digest) in specifications.items():
        text = documents.get(name, "")
        if (not text or json.loads(text) != {"protocol": "eengine-reference-v2", "domain": domain, "fields": fields}
                or hashlib.sha256(text.encode("utf-8")).hexdigest() != digest):
            raise ValueError("INVALID: reference key document mismatch: " + name)
    verify_outputs(directory, manifest.get("outputs"), required)
    width, height = manifest["resolution"]
    for name in required:
        if name.endswith(".f32") and manifest["outputs"][name]["bytes"] != width * height * 12:
            raise ValueError("INVALID: reference RGB extent mismatch")
        if name.endswith(".png") and png_grid(os.path.join(directory, name)) != [width, height]:
            raise ValueError("INVALID: reference display resolution mismatch")


def validate_comparison(scene_id, reference_directory, live_f32, live_png, live_meta):
    manifest = read_json(os.path.join(reference_directory, "manifest.json"))
    validate_manifest(reference_directory, manifest)
    meta = read_json(live_meta)
    if meta.get("protocol") != "eengine-flagship-live-v2" or meta.get("sceneId") != scene_id or manifest["sceneId"] != scene_id or meta.get("pose") != "original":
        raise ValueError("INVALID: live scene/pose/protocol mismatch")
    fields = ("sceneId", "pose", "resolution", "camera", "observed", "viewFrame", "signal", "displayTransform", "implementation", "outputs", "sampling", "referenceKeys")
    text = meta.get("identityJson", "")
    if (not text or json.loads(text) != {field: meta[field] for field in fields}
            or hashlib.sha256(text.encode("utf-8")).hexdigest() != meta.get("captureKey")):
        raise ValueError("INVALID: live frame identity changed")
    expected_keys = {"linearKey": manifest["linearKey"], "canonicalKey": manifest["canonicalKey"]}
    if meta["referenceKeys"] != expected_keys or meta["displayTransform"] != manifest["displayTransform"]:
        raise ValueError("INVALID: live reference or display transform mismatch")
    signal = meta["signal"]
    if (meta["resolution"] != manifest["resolution"] or signal.get("grid") != manifest["resolution"]
            or not isinstance(meta["viewFrame"], int) or meta["viewFrame"] < 1 or signal.get("view") != meta["viewFrame"]
            or signal.get("ownerFrame") != meta["viewFrame"] - 1 or signal.get("units") != "linear-rec709-cdm2"
            or signal.get("stage") != "physical.composite" or signal.get("name") != "physical_composite"
            or not isinstance(signal.get("frame"), int) or signal["frame"] < 1
            or not isinstance(signal.get("serial"), int) or signal["serial"] < 1):
        raise ValueError("INVALID: live signal/frame/grid identity mismatch")
    implementation = meta["implementation"]
    if not re.fullmatch(r"[0-9a-f]{40}", implementation.get("head", "")) or not re.fullmatch(r"[0-9a-f]{64}", implementation.get("dirtyHash", "")):
        raise ValueError("INVALID: missing live implementation identity")
    cameras = manifest["canonical"]["input"]["request"]["sceneInfo"]["linear"]["cameras"]
    if meta["camera"] != next(camera for camera in cameras if camera.get("active")):
        raise ValueError("INVALID: live camera differs from B")
    for name, path in (("live_linear.f32", live_f32), ("live_engine_display.png", live_png)):
        record = meta["outputs"][name]
        if os.path.normcase(os.path.abspath(path)) != os.path.normcase(os.path.abspath(record["path"])):
            raise ValueError("INVALID: live file locator mismatch")
        verify_file(path, record)
    width, height = manifest["resolution"]
    if os.path.getsize(live_f32) != width * height * 12 or png_grid(live_png) != [width, height]:
        raise ValueError("INVALID: live display/linear resolution mismatch")
    return manifest, meta
