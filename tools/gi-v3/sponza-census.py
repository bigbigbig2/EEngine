"""Read-only M0 census of the pinned Sponza source, using only Python stdlib.

Triangle AABB cell references are an upper bound, not occupied-cell measurements.
All five levels cover the full source here; production clipmap domains can reduce
work, but never use these counts as an exact capacity/quality proof.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import struct


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def census(repository):
    root = repository / "examples/integrated/sponza"
    lock = json.loads((root / "source-lock.json").read_text(encoding="utf-8"))
    source = root / "assets/source"
    for entry in lock["files"]:
        path = source / entry["path"]
        if path.stat().st_size != entry["bytes"] or sha256(path) != entry["sha256"]:
            raise ValueError(f"Pinned source mismatch: {entry['path']}")
    document = json.loads((source / "Sponza.gltf").read_text(encoding="utf-8"))
    data = (source / "Sponza.bin").read_bytes()
    # Intentionally constrain this tool to the actual pinned source structure;
    # a changed hierarchy must use a complete glTF transform implementation.
    assert document["scenes"][document.get("scene", 0)]["nodes"] == [0]
    assert len(document["nodes"]) == 1 and len(document["meshes"]) == 1
    node = document["nodes"][0]
    assert set(node) == {"scale", "mesh"} and node["mesh"] == 0
    assert len(set(node["scale"])) == 1
    scale = node["scale"][0]

    def accessor(index):
        item = document["accessors"][index]
        assert "sparse" not in item and not item.get("normalized", False)
        view = document["bufferViews"][item["bufferView"]]
        assert view["buffer"] == 0
        scalar = {5123: "H", 5125: "I", 5126: "f"}[item["componentType"]]
        dimension = {"SCALAR": 1, "VEC3": 3}[item["type"]]
        pattern = "<" + scalar * dimension
        stride = view.get("byteStride", struct.calcsize(pattern))
        offset = view.get("byteOffset", 0) + item.get("byteOffset", 0)
        return [struct.unpack_from(pattern, data, offset + i * stride) for i in range(item["count"])]

    levels = [dict(voxelSize=0.2 * 2 ** i, cellAabbReferences=0,
                   doubleSidedCellAabbReferences=0, maskedCellAabbReferences=0,
                   triangleBrickAabbReferences=0, bricks8=set(), bricks16=set(),
                   maxCellsPerTriangle=0) for i in range(5)]
    low_world = [math.inf] * 3
    high_world = [-math.inf] * 3
    triangles = 0
    material_modes = {}
    for material in document["materials"]:
        mode = material.get("alphaMode", "OPAQUE")
        material_modes[mode] = material_modes.get(mode, 0) + 1
    for primitive in document["meshes"][0]["primitives"]:
        assert primitive.get("mode", 4) == 4
        points = [tuple(x * scale for x in point) for point in accessor(primitive["attributes"]["POSITION"])]
        indices = [x[0] for x in accessor(primitive["indices"])]
        material = document["materials"][primitive["material"]]
        for point in points:
            for axis in range(3):
                low_world[axis] = min(low_world[axis], point[axis])
                high_world[axis] = max(high_world[axis], point[axis])
        for at in range(0, len(indices), 3):
            triangle = [points[indices[at + corner]] for corner in range(3)]
            low = [min(point[a] for point in triangle) for a in range(3)]
            high = [max(point[a] for point in triangle) for a in range(3)]
            triangles += 1
            for level in levels:
                h = level["voxelSize"]
                # Outward nextafter includes both sides of exactly touched planes.
                first = [math.floor(math.nextafter(x / h, -math.inf)) for x in low]
                last = [math.floor(math.nextafter(x / h, math.inf)) for x in high]
                count = math.prod(last[a] - first[a] + 1 for a in range(3))
                level["cellAabbReferences"] += count
                level["maxCellsPerTriangle"] = max(level["maxCellsPerTriangle"], count)
                if material.get("doubleSided", False):
                    level["doubleSidedCellAabbReferences"] += count
                if material.get("alphaMode", "OPAQUE") == "MASK":
                    level["maskedCellAabbReferences"] += count
                for edge in (8, 16):
                    brick_first = [x // edge for x in first]
                    brick_last = [x // edge for x in last]
                    if edge == 8:
                        level["triangleBrickAabbReferences"] += math.prod(brick_last[a] - brick_first[a] + 1 for a in range(3))
                    for z in range(brick_first[2], brick_last[2] + 1):
                        for y in range(brick_first[1], brick_last[1] + 1):
                            for x in range(brick_first[0], brick_last[0] + 1):
                                level[f"bricks{edge}"].add((x, y, z))
    for level in levels:
        level["bricks8"] = len(level["bricks8"])
        level["bricks16"] = len(level["bricks16"])
    assert triangles == 262267 and len(document["meshes"][0]["primitives"]) == 103
    cell_refs = sum(level["cellAabbReferences"] for level in levels)
    # One side for all cells plus the second side for authored double-sided faces.
    side_refs = cell_refs + sum(level["doubleSidedCellAabbReferences"] for level in levels)
    return dict(schemaVersion=1, scope="source AABB reference upper bound, not GPU occupancy or capacity proof",
                sourceRevision=lock["revision"], sourceGltfSha256=sha256(source / "Sponza.gltf"),
                sourceBinarySha256=sha256(source / "Sponza.bin"), verifiedFiles=len(lock["files"]),
                triangles=triangles, primitives=103, materials=len(document["materials"]),
                materialModes=material_modes, sourceNodeScale=scale, metersPerWorldUnit=1,
                bounds=dict(min=low_world, max=high_world), levels=levels,
                allLevelsCellReferences=cell_refs, allLevelsSideReferencesUpperBound=side_refs,
                warning="No material/normal simplification, GPU occupancy, timing or production adoption is proven")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report = census(Path(__file__).resolve().parents[2])
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
