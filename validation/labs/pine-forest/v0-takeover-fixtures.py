"""V0 C50 接管净收益夹具（验证侧，不进生产）。

以选定机位 target 的 XZ 为中心，按 S 线口径（逐株、含地被）裁约 N 个实例的正方形林区。
接管集 = 视野内投影包围径落在 [BAND_MIN, BAND_MAX] px 的 pine_sapling_small_b 作者根（按 ordinal 冻结）。
三个变体共用同一裁剪、摆放与材质：接管根从原 small_b 实例节点移出，改为独立节点按 rootT 放置；
0% 全用 fixtures-b A 的 pine 网格，100% 全用 C50，50% 按 sha256('pine:{ordinal}') 排序取前一半用 C50。
"""
import argparse
import hashlib
import importlib.util
import json
import math
from pathlib import Path

import numpy as np

BAND_MIN, BAND_MAX = 160.0, 320.0
FOV, WIDTH, HEIGHT = 44.0, 1920, 1080
NEAR = 0.05
FRAMES = 72
EYE = [-45.15, 2.99, 2.58]
TARGET = [-39.22, 4.26, 12.85]
SHOT = 'c50-takeover'

here = Path(__file__).with_name
spec = importlib.util.spec_from_file_location('v0_tile_fixtures', here('v0-tile-fixtures.py'))
tiles = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tiles)
fixtures = tiles.fixtures
sha256 = fixtures.sha256


class Camera:
    def __init__(self, eye, target):
        self.eye = np.asarray(eye, 'f8')
        forward = np.asarray(target, 'f8') - self.eye
        self.forward = forward / np.linalg.norm(forward)
        right = np.cross(self.forward, [0, 1, 0])
        self.right = right / np.linalg.norm(right)
        self.up = np.cross(self.right, self.forward)
        self.tan_y = math.tan(math.radians(FOV / 2))
        self.tan_x = self.tan_y * WIDTH / HEIGHT
        self.k = HEIGHT / (2 * self.tan_y)

    def view(self, points):
        v = np.asarray(points, 'f8') - self.eye
        return v @ self.right, v @ self.up, v @ self.forward

    def contains(self, points):
        x, y, z = self.view(points)
        return (z > NEAR) & (np.abs(x) <= z * self.tan_x) & (np.abs(y) <= z * self.tan_y)

    def overlaps(self, centers, radii):
        # 球-视锥保守相交（离线估算视野内几何工作量用）
        x, y, z = self.view(centers)
        sx, sy = math.sqrt(1 + self.tan_x ** 2), math.sqrt(1 + self.tan_y ** 2)
        return (z > NEAR - radii) & (np.abs(x) <= z * self.tan_x + radii * sx) & (np.abs(y) <= z * self.tan_y + radii * sy)


def mesh_triangles(document, mesh):
    return sum(document['accessors'][p['indices']]['count'] // 3 for p in document['meshes'][mesh]['primitives'])


def mesh_bounds(document, buffers, mesh):
    lows, highs = [], []
    for p in document['meshes'][mesh]['primitives']:
        accessor = document['accessors'][p['attributes']['POSITION']]
        if 'min' in accessor and 'max' in accessor:
            lows.append(accessor['min']); highs.append(accessor['max'])
        else:
            values = tiles.read(document, buffers, p['attributes']['POSITION'])
            lows.append(values.min(0)); highs.append(values.max(0))
    return np.min(lows, 0).astype('f8'), np.max(highs, 0).astype('f8')


def trs_matrices(t, r, s):
    m = np.zeros((len(t), 4, 4))
    m[:, :3, :3] = tiles.quat_matrix(r) * s[:, None, :]
    m[:, :3, 3] = t
    m[:, 3, 3] = 1
    return m


def world_aabb(matrices, positions):
    world = np.einsum('kij,vj->kvi', matrices[:, :3, :3], positions) + matrices[:, None, :3, 3]
    return world.min(1), world.max(1)


def load_fixture(path):
    document = fixtures.load_json(path / 'scene.gltf')
    assert len(document['buffers']) == 1
    buffer = np.memmap(path / document['buffers'][0]['uri'], dtype='u1', mode='r')
    mesh = document['meshes'][0]
    assert mesh['name'] == 'pine'
    positions = np.concatenate([fixtures.read_accessor(document, [buffer], p['attributes']['POSITION']) for p in mesh['primitives']]).astype('f8')
    leaf = sum(document['accessors'][p['indices']]['count'] // 3 for p in mesh['primitives']
               if document['materials'][p['material']]['name'] == 'pine_twig')
    return {'path': path, 'document': document, 'mesh': mesh, 'positions': positions,
            'triangles': mesh_triangles(document, 0), 'leafTriangles': leaf}


def write_variant(scene, crop, small_b, removed, takeover, fixtures_by_name, choice, output):
    """逐株裁剪（同 write_baseline），small_b 节点去掉接管行；接管根按 rootT 作普通节点，网格取自 fixtures-b。"""
    output.mkdir()
    src = scene.document
    rows = [c if index != small_b else c[~np.isin(c, removed)] for index, c in enumerate(crop)]
    used = sorted({n['mesh'] for n, c in zip(scene.nodes, rows) if len(c)})
    mesh_map = {m: i for i, m in enumerate(used)}
    writer = tiles.Writer(output / 'crop-placements.bin')
    nodes = []
    for n, c in zip(scene.nodes, rows):
        if not len(c):
            continue
        attrs = {'TRANSLATION': writer.add(n['t'][c].astype('<f4'), 'VEC3', 5126),
                 'ROTATION': writer.add(n['r'][c].astype('<f4'), 'VEC4', 5126),
                 'SCALE': writer.add(n['s'][c].astype('<f4'), 'VEC3', 5126)}
        nodes.append({'name': n['name'], 'mesh': mesh_map[n['mesh']],
                      'extensions': {'EXT_mesh_gpu_instancing': {'attributes': attrs}}})
    length = writer.close()
    base_views, base_accessors = len(src['bufferViews']), len(src['accessors'])
    for view in writer.views:
        view['buffer'] = 2
    for accessor in writer.accessors:
        accessor['bufferView'] += base_views
    for node in nodes:
        a = node['extensions']['EXT_mesh_gpu_instancing']['attributes']
        for key in a:
            a[key] += base_accessors
    views, accessors = src['bufferViews'] + writer.views, src['accessors'] + writer.accessors
    buffers = [src['buffers'][0], src['buffers'][1], {'uri': 'crop-placements.bin', 'byteLength': length}]
    meshes = [src['meshes'][m] for m in used]
    takeover_mesh = {}
    for name in sorted(set(choice.values())):
        fixture = fixtures_by_name[name]
        doc = fixture['document']
        buffer_index = len(buffers)
        uri = f'takeover-{name}.bin'
        buffers.append({'uri': uri, 'byteLength': doc['buffers'][0]['byteLength']})
        tiles.link(fixture['path'] / doc['buffers'][0]['uri'], output / uri)
        remap = {}
        primitives = []
        for p in fixture['mesh']['primitives']:
            assert doc['materials'][p['material']] == src['materials'][p['material']], p['material']
            def accessor(index):
                if index not in remap:
                    a = dict(doc['accessors'][index])
                    views.append({**doc['bufferViews'][a['bufferView']], 'buffer': buffer_index})
                    a['bufferView'] = len(views) - 1
                    accessors.append(a)
                    remap[index] = len(accessors) - 1
                return remap[index]
            primitives.append({**p, 'attributes': {k: accessor(v) for k, v in p['attributes'].items()},
                               'indices': accessor(p['indices'])})
        meshes.append({'name': f'pine_sapling_small_b-takeover-{name}', 'primitives': primitives})
        takeover_mesh[name] = len(meshes) - 1
    for ordinal in takeover:
        nodes.append({'name': f'pine:{ordinal}', 'mesh': takeover_mesh[choice[ordinal]],
                      'matrix': scene.root_transforms[ordinal].T.reshape(-1).tolist()})
    document = {key: value for key, value in src.items() if key not in ('nodes', 'meshes', 'scenes', 'buffers')}
    document.update(nodes=nodes, meshes=meshes, scenes=[{'nodes': list(range(len(nodes)))}], scene=0,
                    bufferViews=views, accessors=accessors, buffers=buffers)
    for buffer in src['buffers']:
        tiles.link(scene.source / buffer['uri'], output / buffer['uri'])
    tiles.copy_images(document, scene.source, output)
    (output / 'scene.gltf').write_text(json.dumps(document, separators=(',', ':')), encoding='utf8')
    return rows


def verify_written(scene, rows, output, small_b, removed):
    """回读：实例节点行与源逐字节一致；small_b 恰好去掉接管行。"""
    document = fixtures.load_json(output / 'scene.gltf')
    buffers = [np.memmap(output / b['uri'], dtype='u1', mode='r') for b in document['buffers']]
    expected = [(n, c) for n, c in zip(scene.nodes, rows) if len(c)]
    instanced = [node for node in document['nodes'] if 'extensions' in node]
    assert len(instanced) == len(expected)
    for node, (n, c) in zip(instanced, expected):
        assert node['name'] == n['name']
        a = node['extensions']['EXT_mesh_gpu_instancing']['attributes']
        source = scene.document['nodes'][n['index']]['extensions']['EXT_mesh_gpu_instancing']['attributes']
        for key in ('TRANSLATION', 'ROTATION', 'SCALE'):
            written = np.ascontiguousarray(tiles.read(document, buffers, a[key]))
            original = np.ascontiguousarray(tiles.read(scene.document, scene.buffers, source[key])[c])
            assert written.tobytes() == original.tobytes(), (n['name'], key)
    kept = rows[small_b]
    assert len(np.intersect1d(kept, removed)) == 0
    assert len(kept) + len(removed) == len(scene.crop_rows[small_b])
    return len(instanced)


def main():
    parser = argparse.ArgumentParser()
    for name in ('source', 'metadata', 'fixtures', 'protocol', 'output'):
        parser.add_argument(f'--{name}', required=True, type=Path)
    parser.add_argument('--instances', type=int, default=15_000)
    parser.add_argument('--eye', type=float, nargs=3, default=EYE)
    parser.add_argument('--target', type=float, nargs=3, default=TARGET)
    args = parser.parse_args()
    scene = tiles.Scene(args.source)
    document = scene.document
    pieces, transforms, matrix_error = fixtures.pine_geometry(document, args.source, args.metadata)
    scene.root_transforms = transforms
    camera = Camera(args.eye, args.target)

    # small_b 实例节点与作者根 ordinal 的逐行对应（placement-identities 按节点顺序展开）
    prototype = next(p['index'] for p in fixtures.load_json(args.metadata / 'prototypes.json') if p['object'] == fixtures.PROTOTYPE)
    assembly = fixtures.load_json(args.source / 'source-assembly.json')
    record = next(o for o in assembly['objects'] if o['object'] == fixtures.PROTOTYPE)
    small_b = next(i for i, n in enumerate(scene.nodes) if n['name'].startswith(fixtures.PROTOTYPE + '/'))
    first = sum(len(n['t']) for n in scene.nodes[:small_b])
    assert first == record['firstPlacement'] and len(scene.nodes[small_b]['t']) == record['componentPlacements']
    identity = np.memmap(args.source / 'placement-identities.u32.bin', dtype='<i4', mode='r').reshape(-1, 6)
    block = identity[first:first + record['componentPlacements']]
    assert (block[:, 0] == prototype).all() and (block[:, 4] == scene.nodes[small_b]['mesh']).all()
    ordinals = block[:, 1].astype(int)
    assert sorted(ordinals.tolist()) == sorted(transforms)

    # 裁剪：以 target 的 XZ 为中心，S 线 side_for 二分
    scene.center = np.array([args.target[0], args.target[2]], 'f8')
    side = scene.side_for(args.instances)
    crop = scene.crop(side)
    scene.crop_rows = crop

    # 接管集：视野内、投影包围径 ∈ [BAND_MIN, BAND_MAX] 的裁剪内 small_b 作者根
    A = load_fixture(args.fixtures / 'A')
    C = load_fixture(args.fixtures / 'C50')
    recipe_b = fixtures.load_json(args.fixtures / 'recipe.json')
    local_min = np.array(recipe_b['specimens']['pine']['min']); local_max = np.array(recipe_b['specimens']['pine']['max'])
    assert np.allclose(A['positions'].min(0), local_min, atol=1e-6) and np.allclose(A['positions'].max(0), local_max, atol=1e-6)
    diagonal = float(np.linalg.norm(local_max - local_min))
    candidates = []
    for row in crop[small_b]:
        ordinal = int(ordinals[row])
        m = transforms[ordinal]
        center = m[:3, :3] @ ((local_min + local_max) / 2) + m[:3, 3]
        scale = float(np.linalg.norm(m[:3, 1]))
        distance = float(np.linalg.norm(center - camera.eye))
        pixels = diagonal * scale * camera.k / distance
        candidates.append({'ordinal': ordinal, 'row': int(row), 'distance': distance, 'scale': scale,
                           'diameterPixels': pixels, 'inView': bool(camera.contains(center[None])[0])})
    takeover_rows = [c for c in candidates if c['inView'] and BAND_MIN <= c['diameterPixels'] <= BAND_MAX]
    takeover = sorted(c['ordinal'] for c in takeover_rows)
    assert takeover, 'empty takeover domain'
    removed = np.array(sorted(c['row'] for c in takeover_rows))

    # 候选确实替换指定作者株：A 网格经 rootT 的世界 bbox == 原实例世界 bbox
    n = scene.nodes[small_b]
    original_positions = np.concatenate([tiles.read(document, scene.buffers, p['attributes']['POSITION'])
                                         for p in document['meshes'][n['mesh']]['primitives']]).astype('f8')
    trs = trs_matrices(n['t'][removed], n['r'][removed], n['s'][removed])
    orig_lo, orig_hi = world_aabb(trs, original_positions)
    root = np.stack([transforms[int(ordinals[r])] for r in removed])
    a_lo, a_hi = world_aabb(root, A['positions'])
    bbox_error = float(max(np.abs(orig_lo - a_lo).max(), np.abs(orig_hi - a_hi).max()))
    assert bbox_error < 1e-3, bbox_error
    assert A['triangles'] == mesh_triangles(document, n['mesh'])

    # 地面与相机：相机不在任何裁剪内实例的世界 AABB 内
    inside = []
    for node, c in zip(scene.nodes, crop):
        if not len(c):
            continue
        lo, hi = mesh_bounds(document, scene.buffers, node['mesh'])
        corners = np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
        w_lo, w_hi = world_aabb(trs_matrices(node['t'][c], node['r'][c], node['s'][c]), corners)
        hit = np.all((w_lo <= camera.eye) & (camera.eye <= w_hi), axis=1)
        if hit.any():
            inside.append({'node': node['name'], 'rows': int(hit.sum())})
    near = np.concatenate([nd['t'][c] for nd, c in zip(scene.nodes, crop) if len(c)])
    near = near[np.linalg.norm(near[:, [0, 2]] - camera.eye[[0, 2]], axis=1) < 6]
    ground = float(np.median(near[:, 1])) if len(near) else None

    # 视野内几何工作量（离线、球-视锥保守估算）
    view_triangles = 0
    view_instances = 0
    for node, c in zip(scene.nodes, crop):
        if not len(c):
            continue
        lo, hi = mesh_bounds(document, scene.buffers, node['mesh'])
        m = trs_matrices(node['t'][c], node['r'][c], node['s'][c])
        centers = np.einsum('kij,j->ki', m[:, :3, :3], (lo + hi) / 2) + m[:, :3, 3]
        radii = np.linalg.norm(hi - lo) / 2 * node['s'][c].max(1)
        hit = camera.overlaps(centers, radii)
        view_instances += int(hit.sum())
        view_triangles += int(hit.sum()) * mesh_triangles(document, node['mesh'])
    takeover_triangles = len(takeover) * A['triangles']

    args.output.mkdir()
    half = sorted(takeover, key=lambda o: hashlib.sha256(f'pine:{o}'.encode()).digest())[:len(takeover) // 2]
    variants = {'takeover-0': {o: 'A' for o in takeover}, 'takeover-50': {o: ('C50' if o in half else 'A') for o in takeover},
                'takeover-100': {o: 'C50' for o in takeover}}
    fixtures_by_name = {'A': A, 'C50': C}
    report = {'schema': 'pine-v0-c50-takeover-recipe-v1', 'prototype': fixtures.PROTOTYPE,
              'sourceGltfSha256': sha256(args.source / 'forest.gltf'), 'placementsSha256': sha256(args.source / 'placements.bin'),
              'placementIdentitiesSha256': sha256(args.source / 'placement-identities.u32.bin'),
              'rootsSha256': sha256(args.metadata / 'roots.f32.bin'), 'sourceManifestSha256': sha256(args.metadata / 'manifest.json'),
              'fixtures': {name: {'sceneSha256': sha256(f['path'] / 'scene.gltf'),
                                  'bufferSha256': sha256(f['path'] / f['document']['buffers'][0]['uri']),
                                  'pineTriangles': f['triangles'], 'pineLeafTriangles': f['leafTriangles']}
                           for name, f in fixtures_by_name.items()},
              'fixtureRecipeSha256': sha256(args.fixtures / 'recipe.json'),
              'camera': {'eye': camera.eye.tolist(), 'target': list(args.target), 'fov': FOV, 'width': WIDTH, 'height': HEIGHT,
                         'groundMedianY6m': ground, 'eyeAboveGround': None if ground is None else camera.eye[1] - ground,
                         'eyeInsideInstanceAabb': inside},
              'crop': {'center': scene.center.tolist(), 'side': side, 'targetInstances': args.instances,
                       'instances': int(sum(len(c) for c in crop)), 'smallBRootsInCrop': len(crop[small_b])},
              'band': {'minPixels': BAND_MIN, 'maxPixels': BAND_MAX, 'diagonalLocal': diagonal,
                       'formula': 'diag(local bbox) * |rootT col1| * H / (2 tan(fov/2)) / |bbox center - eye|'},
              'candidates': candidates, 'takeover': takeover, 'takeoverRows': removed.tolist(),
              'halfC50': sorted(half), 'halfOrder': "sha256('pine:{ordinal}') ascending, first floor(n/2)",
              'replacementCheck': {'maxWorldBboxError': bbox_error, 'rootMatrixError': matrix_error},
              'viewEstimate': {'instancesInView': view_instances, 'trianglesInView': view_triangles,
                               'takeoverTrianglesA': takeover_triangles, 'takeoverShare': takeover_triangles / view_triangles,
                               'c50SavedTriangles': len(takeover) * (A['triangles'] - C['triangles']),
                               'c50SavedShare': len(takeover) * (A['triangles'] - C['triangles']) / view_triangles,
                               'method': 'sphere-frustum overlap per instance, full mesh triangles'},
              'variants': {}}
    for name, choice in variants.items():
        output = args.output / name
        rows = write_variant(scene, crop, small_b, removed, takeover, fixtures_by_name, choice, output)
        instanced_nodes = verify_written(scene, rows, output, small_b, removed)
        kept = len(rows[small_b])
        leaf = kept * A['leafTriangles'] + sum(fixtures_by_name[v]['leafTriangles'] for v in choice.values())
        total = kept * A['triangles'] + sum(fixtures_by_name[v]['triangles'] for v in choice.values())
        report['variants'][name] = {'sourceSha256': sha256(output / 'scene.gltf'), 'cropPlacementsSha256': sha256(output / 'crop-placements.bin'),
            'instances': int(sum(len(r) for r in rows)) + len(takeover), 'instancedNodes': instanced_nodes,
            'takeoverNodes': len(takeover), 'smallBInstanced': kept, 'choice': {str(o): v for o, v in choice.items()},
            'smallBLeafTriangles': leaf, 'smallBTriangles': total}
        print(json.dumps({name: {k: v for k, v in report['variants'][name].items() if k != 'choice'}}), flush=True)
    (args.output / 'recipe.json').write_text(json.dumps(report, indent=2, default=int), encoding='utf8')

    protocol = json.loads(args.protocol.read_text(encoding='utf-8-sig'))
    assert protocol['schema'] == 'pine-vegetation-v0-protocol-v1'
    assert protocol['render']['width'] == WIDTH and protocol['render']['height'] == HEIGHT
    light = protocol['shots']['s-line-s15k']['lightDirection']
    frames = [{'eye': camera.eye.tolist(), 'target': list(args.target), 'fov': FOV, 'index': i,
               'seconds': i * protocol['render']['stepSeconds']} for i in range(FRAMES)]
    protocol['shots'] = {SHOT: {'lightDirection': light, 'frames': frames},
                         f'{SHOT}-invalidate': {'lightDirection': light, 'frames': frames, 'diagnostic': {'vsmInvalidatePose': 36}}}
    protocol['source']['c50TakeoverRecipeSha256'] = sha256(args.output / 'recipe.json')
    (args.output / 'protocol.json').write_text(json.dumps(protocol, indent=2) + '\n', encoding='utf8')
    print(json.dumps({'side': side, 'takeover': takeover, 'pixels': [round(c['diameterPixels'], 1) for c in takeover_rows],
                      'half': sorted(half), 'bboxError': bbox_error, 'camera': report['camera'],
                      'viewEstimate': report['viewEstimate']}, default=int))


if __name__ == '__main__':
    main()
