"""V0 S 线：同一放置集的逐株 / tile 聚合对照夹具（验证侧，不进生产）。

每档按实例数在场景中位点裁正方形林区；相机在裁剪区外 >= AGGREGATE_DISTANCE，区内 tile 全为远 tile。
- 逐株：原 glTF 只保留裁剪区内的 EXT_mesh_gpu_instancing 实例与被引用网格。
- 聚合：每个 16 m tile 把区内全部实例的世界几何按（材质, 属性集）合并，分块 <= CHUNK_VERTICES 简化，
  一个 tile 网格一个普通 node。树类网格（>= LEVEL1_MIN_TRIANGLES）先做一级 25% 简化；地被直接合并。
"""
import argparse
import ctypes
import hashlib
import importlib.util
import json
import math
import os
import shutil
from pathlib import Path

import numpy as np

TILE = 16.0
AGGREGATE_DISTANCE = 40.0
CAMERA_MARGIN = 5.0
CAMERA_HEIGHT = 15.0
CHUNK_VERTICES = 200_000
LEVEL1_RATIO = .25
LEVEL1_MIN_TRIANGLES = 2_000
FOV = 44.0
HEIGHT_PIXELS = 1080
TARGETS = [15_000, 30_000, 60_000, 120_000]
BASE = ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT']
WIDTH = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
DTYPE = {5121: '<u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}
NORMALIZE = {5121: 255., 5123: 65535.}

spec = importlib.util.spec_from_file_location('v0_fixtures', Path(__file__).with_name('v0-fixtures.py'))
fixtures = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixtures)
sha256 = fixtures.sha256


def read(document, buffers, index):
    accessor = document['accessors'][index]
    view = document['bufferViews'][accessor['bufferView']]
    assert not accessor.get('sparse')
    width = WIDTH[accessor['type']]
    dtype = np.dtype(DTYPE[accessor['componentType']])
    values = np.ndarray((accessor['count'], width), dtype=dtype, buffer=buffers[view['buffer']],
                        offset=view.get('byteOffset', 0) + accessor.get('byteOffset', 0),
                        strides=(view.get('byteStride', width * dtype.itemsize), dtype.itemsize))
    if accessor.get('normalized'):
        return values.astype('<f4') / NORMALIZE[accessor['componentType']]
    return values


def quat_matrix(q):
    x, y, z, w = q[:, 0], q[:, 1], q[:, 2], q[:, 3]
    return np.stack([
        np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], -1),
        np.stack([2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], -1),
        np.stack([2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)], -1)], -2)


def link(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(source, target)
    except OSError:
        shutil.copyfile(source, target)


def normalize_rows(values):
    lengths = np.linalg.norm(values, axis=-1, keepdims=True)
    return values / np.where(lengths > 0, lengths, 1)


class Scene:
    def __init__(self, source):
        self.source = source
        self.document = json.loads((source / 'forest.gltf').read_text(encoding='utf-8-sig'))
        self.buffers = [np.memmap(source / b['uri'], dtype='u1', mode='r') for b in self.document['buffers']]
        self.nodes = []
        for node_index, node in enumerate(self.document['nodes']):
            ext = node['extensions']['EXT_mesh_gpu_instancing']['attributes']
            t = read(self.document, self.buffers, ext['TRANSLATION']).astype('f8')
            r = read(self.document, self.buffers, ext['ROTATION']).astype('f8')
            s = read(self.document, self.buffers, ext['SCALE']).astype('f8')
            assert 'matrix' not in node and 'translation' not in node and 'children' not in node
            self.nodes.append({'index': node_index, 'mesh': node['mesh'], 'name': node['name'], 't': t, 'r': r, 's': s})
        positions = np.concatenate([n['t'] for n in self.nodes])
        self.center = np.median(positions[:, [0, 2]], axis=0)
        self.level1 = {}

    def crop(self, side):
        half = side / 2
        return [np.flatnonzero((np.abs(n['t'][:, 0] - self.center[0]) <= half) &
                               (np.abs(n['t'][:, 2] - self.center[1]) <= half)) for n in self.nodes]

    def side_for(self, target):
        low, high = 1.0, 220.0
        for _ in range(40):
            mid = (low + high) / 2
            count = sum(len(c) for c in self.crop(mid))
            low, high = (mid, high) if count < target else (low, mid)
        return high

    def primitive(self, mesh, index, simplify):
        key = (mesh, index)
        if key in self.level1:
            return self.level1[key]
        primitive = self.document['meshes'][mesh]['primitives'][index]
        assert primitive.get('mode', 4) == 4
        attrs = primitive['attributes']
        names = BASE + [n for n in ('COLOR_0', 'TEXCOORD_1') if n in attrs]
        columns = []
        layout = {}
        for name in names:
            values = read(self.document, self.buffers, attrs[name]).astype('<f4')
            if name == 'COLOR_0' and values.shape[1] == 3:
                values = np.column_stack([values, np.ones(len(values), '<f4')])
            layout[name] = (sum(c.shape[1] for c in columns), values.shape[1])
            columns.append(values)
        vertices = np.ascontiguousarray(np.column_stack(columns))
        indices = read(self.document, self.buffers, primitive['indices']).reshape(-1).astype('<u4')
        triangles = len(indices) // 3
        simplified = False
        if triangles >= LEVEL1_MIN_TRIANGLES:
            out = simplify_indices(simplify, vertices, indices, math.ceil(triangles * LEVEL1_RATIO) * 3, .05)
            if out is not None:
                indices, simplified = out, True
        used, remap = np.unique(indices, return_inverse=True)
        result = {'material': primitive['material'], 'names': tuple(names), 'layout': layout,
                  'vertices': vertices[used], 'indices': remap.astype('<u4'), 'sourceTriangles': triangles,
                  'level1': simplified}
        self.level1[key] = result
        return result


SIMPLIFY_MAX_VERTICES = 3_000_000


def simplify_indices(simplify, vertices, indices, target, error_limit):
    # Weld exact duplicate vertices (position + all attributes) so the simplifier sees connected topology.
    # Output indices still refer to the caller's original vertex array via a representative per welded vertex.
    _, first, inverse = np.unique(np.ascontiguousarray(vertices).view(np.dtype((np.void, vertices.dtype.itemsize * vertices.shape[1]))).reshape(-1),
                                  return_index=True, return_inverse=True)
    welded = vertices[first]
    indices = inverse.reshape(-1).astype('<u4')[indices]
    if len(welded) > SIMPLIFY_MAX_VERTICES:
        return None
    if len(welded) > PIECE_LIMIT_VERTICES or len(indices) > 3 * PIECE_LIMIT_VERTICES:
        # pine_simplify rejects >262,144 vertices / >786,432 indices (meshopt-pilot.cpp:19-20); split spatially.
        tri = indices.reshape(-1, 3)
        centroids = welded[tri, :3].mean(axis=1)
        axis = int(np.argmax(centroids.max(0) - centroids.min(0)))
        order = np.argsort(centroids[:, axis], kind='stable')
        pieces = []
        for start in range(0, len(order), PIECE_TRIANGLES):
            sel = tri[order[start:start + PIECE_TRIANGLES]].reshape(-1)
            used, local = np.unique(sel, return_inverse=True)
            goal = max(3, (target * len(sel) // len(indices)) // 3 * 3)
            out = _simplify_piece(simplify, welded[used], local.astype('<u4'), goal, error_limit)
            pieces.append(used[out] if out is not None else sel)
        return first[np.concatenate(pieces)].astype('<u4')
    out = _simplify_piece(simplify, welded, indices, target, error_limit)
    return None if out is None else first[out].astype('<u4')


PIECE_LIMIT_VERTICES = 262_144
PIECE_TRIANGLES = 80_000  # <= 240k distinct vertices per piece, under the DLL cap


def _simplify_piece(simplify, welded, indices, target, error_limit):
    positions = np.ascontiguousarray(welded[:, :3])
    attributes = np.ascontiguousarray(welded[:, 3:8])
    output = np.empty_like(indices)
    weights = np.array([.5, .5, .5, 1., 1.], dtype='<f4')
    error = ctypes.c_float(0)
    count = simplify(output.ctypes.data, indices.ctypes.data, len(indices), positions.ctypes.data, len(positions),
                     attributes.ctypes.data, 5, weights.ctypes.data, max(3, target), error_limit, ctypes.byref(error))
    if not (0 < count <= len(indices) and count % 3 == 0):
        return None
    return output[:count].copy()


def transform(prim, t, r, s):
    lay = prim['layout']
    v = prim['vertices']
    linear = quat_matrix(r) * s[:, None, :]
    out = np.broadcast_to(v, (len(t),) + v.shape).copy()
    out[..., 0:3] = np.einsum('kij,vj->kvi', linear, v[:, 0:3]) + t[:, None, :]
    normal_matrix = np.linalg.inv(linear).transpose(0, 2, 1)
    n0 = lay['NORMAL'][0]
    out[..., n0:n0 + 3] = normalize_rows(np.einsum('kij,vj->kvi', normal_matrix, v[:, n0:n0 + 3]))
    g0 = lay['TANGENT'][0]
    out[..., g0:g0 + 3] = normalize_rows(np.einsum('kij,vj->kvi', linear, v[:, g0:g0 + 3]))
    negative = np.linalg.det(linear) < 0
    out[negative, :, g0 + 3] *= -1
    tri = prim['indices'].reshape(-1, 3)
    faces = np.broadcast_to(tri, (len(t),) + tri.shape).copy()
    faces[negative] = faces[negative][:, :, [0, 2, 1]]
    faces += (np.arange(len(t), dtype='<u4') * len(v))[:, None, None]
    return out.reshape(-1, v.shape[1]).astype('<f4'), faces.reshape(-1)


class Writer:
    def __init__(self, path):
        self.stream = path.open('xb')
        self.views, self.accessors = [], []

    def add(self, values, kind, component):
        values = np.ascontiguousarray(values)
        while self.stream.tell() % 4:
            self.stream.write(b'\0')
        offset = self.stream.tell()
        self.stream.write(values.tobytes())
        bounds = {'min': values.min(axis=0).tolist(), 'max': values.max(axis=0).tolist()} if kind == 'VEC3' else {}
        self.views.append({'buffer': 0, 'byteOffset': offset, 'byteLength': values.nbytes})
        self.accessors.append({'bufferView': len(self.views) - 1, 'count': len(values), 'componentType': component,
                               'type': kind, **bounds})
        return len(self.accessors) - 1

    def close(self):
        length = self.stream.tell()
        self.stream.close()
        return length


def copy_images(document, source, output):
    for image in document['images']:
        uri = Path(image['uri'])
        assert not uri.is_absolute() and '..' not in uri.parts
        if not (output / uri).exists():
            link(source / uri, output / uri)


def write_baseline(scene, crop, output):
    output.mkdir()
    src = scene.document
    used = sorted({n['mesh'] for n, c in zip(scene.nodes, crop) if len(c)})
    mesh_map = {m: i for i, m in enumerate(used)}
    writer = Writer(output / 'crop-placements.bin')
    nodes = []
    for n, c in zip(scene.nodes, crop):
        if not len(c):
            continue
        attrs = {'TRANSLATION': writer.add(n['t'][c].astype('<f4'), 'VEC3', 5126),
                 'ROTATION': writer.add(n['r'][c].astype('<f4'), 'VEC4', 5126),
                 'SCALE': writer.add(n['s'][c].astype('<f4'), 'VEC3', 5126)}
        nodes.append({'name': n['name'], 'mesh': mesh_map[n['mesh']],
                      'extensions': {'EXT_mesh_gpu_instancing': {'attributes': attrs}}})
    length = writer.close()
    base_views = len(src['bufferViews'])
    base_accessors = len(src['accessors'])
    for view in writer.views:
        view['buffer'] = 2
    for accessor in writer.accessors:
        accessor['bufferView'] += base_views
    for node in nodes:
        a = node['extensions']['EXT_mesh_gpu_instancing']['attributes']
        for key in a:
            a[key] += base_accessors
    document = {key: value for key, value in src.items() if key not in ('nodes', 'meshes', 'scenes', 'buffers')}
    document.update(nodes=nodes, meshes=[src['meshes'][m] for m in used], scenes=[{'nodes': list(range(len(nodes)))}],
                    scene=0, bufferViews=src['bufferViews'] + writer.views, accessors=src['accessors'] + writer.accessors,
                    buffers=[src['buffers'][0], src['buffers'][1], {'uri': 'crop-placements.bin', 'byteLength': length}])
    for buffer in src['buffers']:
        link(scene.source / buffer['uri'], output / buffer['uri'])
    copy_images(document, scene.source, output)
    (output / 'scene.gltf').write_text(json.dumps(document, separators=(',', ':')), encoding='utf8')
    return {'instances': int(sum(len(c) for c in crop)), 'nodes': len(nodes), 'meshes': len(used)}


def write_aggregate(scene, crop, side, camera, simplify, output):
    output.mkdir()
    src = scene.document
    half = side / 2
    origin = scene.center - half
    tiles = {}
    for node_index, (n, c) in enumerate(zip(scene.nodes, crop)):
        if not len(c):
            continue
        ij = np.floor((n['t'][c][:, [0, 2]] - origin) / TILE).astype(int)
        for key in {tuple(k) for k in ij}:
            mask = (ij[:, 0] == key[0]) & (ij[:, 1] == key[1])
            tiles.setdefault(key, []).append((node_index, c[mask]))
    writer = Writer(output / 'geometry.bin')
    meshes, nodes, receipt = [], [], []
    for key in sorted(tiles):
        center = origin + (np.array(key) + .5) * TILE
        distance = float(np.hypot(*(center - camera[[0, 2]])))
        assert distance > AGGREGATE_DISTANCE, (key, distance)
        pixel = 2 * distance * math.tan(math.radians(FOV / 2)) / HEIGHT_PIXELS
        groups = {}
        for node_index, rows in tiles[key]:
            n = scene.nodes[node_index]
            for p in range(len(src['meshes'][n['mesh']]['primitives'])):
                prim = scene.primitive(n['mesh'], p, simplify)
                groups.setdefault((prim['material'], prim['names']), []).append((prim, n, rows))
        primitives = []
        tile_receipt = {'tile': list(key), 'distance': distance, 'instances': int(sum(len(r) for _, r in tiles[key])),
                        'sourceTriangles': 0, 'level1Triangles': 0, 'triangles': 0, 'chunks': 0, 'unsimplifiedChunks': 0}
        for (material, names), items in sorted(groups.items(), key=lambda item: (item[0][0], item[0][1])):
            layout = items[0][0]['layout']
            parts = []
            for prim, n, rows in items:
                tile_receipt['sourceTriangles'] += prim['sourceTriangles'] * len(rows)
                tile_receipt['level1Triangles'] += len(prim['indices']) // 3 * len(rows)
                per = max(1, CHUNK_VERTICES // max(1, len(prim['vertices'])))
                for start in range(0, len(rows), per):
                    sel = rows[start:start + per]
                    parts.append(transform(prim, n['t'][sel], n['r'][sel], n['s'][sel]))
            chunk_v, chunk_i, count = [], [], 0
            def flush():
                nonlocal chunk_v, chunk_i, count
                if not chunk_v:
                    return
                vertices = np.concatenate(chunk_v)
                indices = np.concatenate(chunk_i).astype('<u4')
                extent = float(np.max(vertices[:, :3].max(0) - vertices[:, :3].min(0)))
                out = simplify_indices(simplify, vertices, indices, 3, pixel / max(extent, 1e-3))
                tile_receipt['chunks'] += 1
                if out is None:
                    tile_receipt['unsimplifiedChunks'] += 1
                    out = indices
                used, remap = np.unique(out, return_inverse=True)
                vertices = vertices[used]
                attributes = {}
                for name in names:
                    at, width = layout[name]
                    attributes[name] = writer.add(vertices[:, at:at + width], f'VEC{width}', 5126)
                primitives.append({'attributes': attributes, 'indices': writer.add(remap.astype('<u4'), 'SCALAR', 5125),
                                   'material': material})
                tile_receipt['triangles'] += len(remap) // 3
                chunk_v, chunk_i, count = [], [], 0
            for vertices, indices in parts:
                if count and count + len(vertices) > CHUNK_VERTICES:
                    flush()
                chunk_i.append(indices + count)
                chunk_v.append(vertices)
                count += len(vertices)
            flush()
        meshes.append({'name': f'tile-{key[0]}-{key[1]}', 'primitives': primitives})
        nodes.append({'name': f'tile-{key[0]}-{key[1]}', 'mesh': len(meshes) - 1})
        receipt.append(tile_receipt)
    length = writer.close()
    document = {key: src[key] for key in ('materials', 'textures', 'samplers', 'images')}
    document.update(asset={'version': '2.0'}, scene=0, scenes=[{'nodes': list(range(len(nodes)))}], nodes=nodes,
                    meshes=meshes, bufferViews=writer.views, accessors=writer.accessors,
                    buffers=[{'uri': 'geometry.bin', 'byteLength': length}])
    copy_images(document, scene.source, output)
    (output / 'scene.gltf').write_text(json.dumps(document, separators=(',', ':')), encoding='utf8')
    return receipt


def main():
    parser = argparse.ArgumentParser()
    for name in ('source', 'meshopt-receipt', 'protocol', 'output'):
        parser.add_argument(f'--{name}', required=True, type=Path)
    parser.add_argument('--only', help='comma-separated target instance counts')
    parser.add_argument('--negative-only', action='store_true',
                        help='write only the Q known-loss negative: per-plant crop without every 4th instance (D25)')
    args = parser.parse_args()
    scene = Scene(args.source)
    simplify, revision = fixtures.mesh_simplifier(args.meshopt_receipt)
    protocol = json.loads(args.protocol.read_text(encoding='utf-8-sig'))
    light = protocol['shots']['dense-forest']['lightDirection']
    args.output.mkdir()
    targets = [int(t) for t in args.only.split(',')] if args.only else TARGETS
    report = {'sourceGltfSha256': sha256(args.source / 'forest.gltf'), 'placementsSha256': sha256(args.source / 'placements.bin'),
              'meshoptimizer': revision, 'center': scene.center.tolist(),
              'parameters': {'tile': TILE, 'aggregateDistance': AGGREGATE_DISTANCE, 'cameraMargin': CAMERA_MARGIN,
                             'cameraHeight': CAMERA_HEIGHT, 'chunkVertices': CHUNK_VERTICES, 'level1Ratio': LEVEL1_RATIO,
                             'level1MinTriangles': LEVEL1_MIN_TRIANGLES, 'errorTarget': '1 px at tile-center distance'},
              'tiers': {}}
    for target in targets:
        side = scene.side_for(target)
        crop = scene.crop(side)
        heights = np.concatenate([n['t'][c][:, 1] for n, c in zip(scene.nodes, crop) if len(c)])
        ground = float(np.median(heights))
        eye = np.array([scene.center[0], ground + CAMERA_HEIGHT, scene.center[1] - side / 2 - AGGREGATE_DISTANCE - CAMERA_MARGIN])
        look = [float(scene.center[0]), ground, float(scene.center[1])]
        name = f's{target // 1000}k'
        if args.negative_only:
            # Q 已知损失负例：同一裁剪按作者实例序号去掉每第 4 个实例（约 25% 放置），摆放与材质不变。
            dropped = [c[np.arange(len(c)) % 4 != 3] for c in crop]
            negative = write_baseline(scene, dropped, args.output / f'{name}-per-plant-d25')
            report['tiers'][name] = {'targetInstances': target, 'side': side, 'shot': f's-line-{name}',
                'negativeD25': {**negative, 'sourceSha256': sha256(args.output / f'{name}-per-plant-d25' / 'scene.gltf')}}
            print(json.dumps({name: report['tiers'][name]}, default=int), flush=True)
            continue
        baseline = write_baseline(scene, crop, args.output / f'{name}-per-plant')
        tiles = write_aggregate(scene, crop, side, eye, simplify, args.output / f'{name}-tile')
        shot = f's-line-{name}'
        frames = [{'eye': eye.tolist(), 'target': look, 'fov': FOV, 'index': i,
                   'seconds': i * protocol['render']['stepSeconds']} for i in range(72)]
        protocol['shots'][shot] = {'lightDirection': light, 'frames': frames}
        report['tiers'][name] = {'targetInstances': target, 'side': side, 'shot': shot, 'eye': eye.tolist(), 'target': look,
            'baseline': {**baseline, 'sourceSha256': sha256(args.output / f'{name}-per-plant' / 'scene.gltf')},
            'tile': {'tiles': len(tiles), 'sourceSha256': sha256(args.output / f'{name}-tile' / 'scene.gltf'),
                     'sourceTriangles': sum(t['sourceTriangles'] for t in tiles),
                     'level1Triangles': sum(t['level1Triangles'] for t in tiles),
                     'triangles': sum(t['triangles'] for t in tiles),
                     'unsimplifiedChunks': sum(t['unsimplifiedChunks'] for t in tiles), 'perTile': tiles}}
        print(json.dumps({name: {k: v for k, v in report['tiers'][name].items() if k != 'tile'} |
                          {'tile': {k: v for k, v in report['tiers'][name]['tile'].items() if k != 'perTile'}}}, default=int), flush=True)
    (args.output / 'recipe.json').write_text(json.dumps(report, indent=2, default=int), encoding='utf8')
    if args.negative_only:
        return
    protocol['source']['sLineRecipeSha256'] = sha256(args.output / 'recipe.json')
    (args.output / 'protocol.json').write_text(json.dumps(protocol, indent=2) + '\n', encoding='utf8')


if __name__ == '__main__':
    main()
