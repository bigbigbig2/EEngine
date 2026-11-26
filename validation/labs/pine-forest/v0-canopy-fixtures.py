"""V0b 树冠远景判例夹具（验证侧，不进生产）。

只取树（按作者根整株纳入，排除地被/林下/非植被），林外固定机位，沿视轴 3 档方形裁剪：
- (a) 逐株参考：v0-tile-fixtures.write_baseline，原 EXT_mesh_gpu_instancing 实例子集；
- (b) 冻结 tile 配方：v0-tile-fixtures.write_aggregate 原样调用（tile 16 m、每株先 25%、tile 中心 1 px 误差），
  只是输入换成只含树；不改任何参数；
- (c) C1 卡片簇另行生成（见 recipe 中 c1 字段）。
子命令：默认生成夹具 + 协议 + recipe；--finalize 读取各 Cook 目录的收据回填 recipe。
"""
import argparse
import importlib.util
import json
import math
import re
from pathlib import Path

import numpy as np

_spec = importlib.util.spec_from_file_location('v0_tile_fixtures', Path(__file__).with_name('v0-tile-fixtures.py'))
tiles = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tiles)
fixtures = tiles.fixtures
sha256 = fixtures.sha256

# 分类：作者根世界高度 >= 3 m 的植被对象为树；其余植被为地被/林下（V3），地形与遗迹为非植被。
TREE_MIN_HEIGHT = 3.0
NON_VEGETATION = re.compile(r'^(terrain_main|montaigle_ruins_)')
TREE_NAMES = re.compile(r'^(pine_0[1-5]|silver_fir_0[1-6]|pine_sapling_medium_[abc]|fir_sapling_medium_[abc])$')
GROUND_KINDS = [('pine_cover', r'^(pine_)?cover_'), ('moss', r'^moss_patch_'), ('rock', r'^rock_moss_'),
                ('fern', r'^fern_'), ('grass', r'^grass_'), ('dry-branches', r'^dry_branches_'),
                ('fallen-dead-tree', r'^dead_tree_'), ('roots', r'^tree_roots_'), ('stump', r'^tree_trunk_'),
                ('small-sapling', r'^(pine|fir)_sapling_small_')]

# 机位与裁剪（2026-11-27 lead 批准 B；A 为回退）。
EYE_XZ = (0.0, -160.0)
CAMERA_HEIGHT = 15.0      # 同 S 线：裁剪地面中位 + 15 m
TARGET_HEIGHT = 10.0      # 视线指向裁剪中心地面上 10 m（树冠中部）
SIDE = 48.0
FALLBACK_SIDE = 26.0
TIERS = {'canopy-near': 85.0, 'canopy-mid': 130.0, 'canopy-far': 175.0}


def load_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


class Forest:
    def __init__(self, source):
        self.scene = tiles.Scene(source)
        d = self.scene.document
        acc, views = d['accessors'], d['bufferViews']
        asm = load_json(source / 'source-assembly.json')
        assert asm['gltfSha256'] == sha256(source / 'forest.gltf')
        self.objects = [o['object'] for o in asm['objects']]
        self.ids = np.fromfile(source / 'placement-identities.u32.bin', dtype='<u4').reshape(-1, 6)
        P = np.fromfile(source / 'placements.bin', dtype='<f4').reshape(-1, 10).astype('f8')
        assert len(self.ids) == len(P) == asm['componentPlacements']
        self.base = []
        for n in d['nodes']:
            a = acc[n['extensions']['EXT_mesh_gpu_instancing']['attributes']['TRANSLATION']]
            v = views[a['bufferView']]
            assert v['buffer'] == 1 and v['byteStride'] == 40
            first = (v.get('byteOffset', 0) + a.get('byteOffset', 0)) // 40
            assert np.all(self.ids[first:first + a['count'], 4] == n['mesh'])
            self.base.append(first)
        self.tris = np.array([sum(acc[p['indices']]['count'] // 3 for p in m['primitives']) for m in d['meshes']])
        lo = np.array([np.min([acc[p['attributes']['POSITION']]['min'] for p in m['primitives']], 0) for m in d['meshes']])
        hi = np.array([np.max([acc[p['attributes']['POSITION']]['max'] for p in m['primitives']], 0) for m in d['meshes']])
        mesh = self.ids[:, 4]
        t, q, s = P[:, 0:3], P[:, 3:7], P[:, 7:10]
        x, y, z, w = q.T
        row_y = np.stack([2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], -1)
        c = (lo[mesh] + hi[mesh]) / 2 * s
        e = (hi[mesh] - lo[mesh]) / 2 * np.abs(s)
        cy = (row_y * c).sum(1) + t[:, 1]
        ey = (np.abs(row_y) * e).sum(1)
        self.roots, inv = np.unique(self.ids[:, 1], return_inverse=True)
        top = np.full(len(self.roots), -np.inf)
        bottom = np.full(len(self.roots), np.inf)
        np.maximum.at(top, inv, cy + ey)
        np.minimum.at(bottom, inv, cy - ey)
        self.root_height = top - bottom
        self.root_of_row = inv
        self.t = t
        self.classify()
        # 作者根锚点：该株三角最多的组件（树为主干）的平移。
        rows = np.flatnonzero(self.tree_row)
        order = rows[np.lexsort((-self.tris[mesh[rows]], inv[rows]))]
        first = order[np.r_[0, np.flatnonzero(np.diff(inv[order])) + 1]]
        self.tree_roots = inv[first]
        self.anchor = t[first]

    def classify(self):
        obj_of_row = self.ids[:, 0]
        self.object_table = []
        tree_protos = []
        for index, name in enumerate(self.objects):
            rows = np.flatnonzero(obj_of_row == index)
            roots = np.unique(self.root_of_row[rows])
            height = float(np.median(self.root_height[roots]))
            if NON_VEGETATION.match(name):
                category, kind = 'non-vegetation', 'terrain' if name.startswith('terrain') else 'ruins'
            elif height >= TREE_MIN_HEIGHT:
                category, kind = 'tree', 'pine' if name.startswith('pine') else 'fir'
            else:
                category = 'ground-cover'
                kind = next((k for k, pattern in GROUND_KINDS if re.match(pattern, name)), None)
                assert kind, name
            if category == 'tree':
                tree_protos.append(index)
            self.object_table.append({'object': name, 'category': category, 'kind': kind, 'roots': int(len(roots)),
                                      'instances': int(len(rows)), 'rootHeightMedianM': round(height, 2)})
        names = {self.objects[i] for i in tree_protos}
        assert names == {n for n in self.objects if TREE_NAMES.match(n)}, sorted(names)
        self.tree_row = np.isin(obj_of_row, tree_protos)
        category = {row['object']: row['category'] for row in self.object_table}
        d = self.scene.document
        meshes = {}
        for node_index, n in enumerate(d['nodes']):
            obj = self.objects[int(self.ids[self.base[node_index], 0])]
            entry = meshes.setdefault(n['mesh'], {'mesh': d['meshes'][n['mesh']].get('name'), 'meshIndex': n['mesh'],
                                                   'instances': 0, 'objects': set(), 'categories': set()})
            entry['instances'] += int(len(self.scene.nodes[node_index]['t']))
            entry['objects'].add(obj)
            entry['categories'].add(category[obj])
        self.mesh_table = []
        for entry in sorted(meshes.values(), key=lambda e: e['meshIndex']):
            assert len(entry['categories']) == 1, entry
            self.mesh_table.append({**entry, 'objects': sorted(entry['objects']), 'category': entry['categories'].pop(),
                                    'triangles': int(self.tris[entry['meshIndex']])} | {'categories': None})
        for entry in self.mesh_table:
            del entry['categories']

    def crop(self, center, side):
        half = side / 2
        inside = (np.abs(self.anchor[:, 0] - center[0]) <= half) & (np.abs(self.anchor[:, 2] - center[1]) <= half)
        chosen = np.zeros(len(self.roots), bool)
        chosen[self.tree_roots[inside]] = True
        mask = self.tree_row & chosen[self.root_of_row]
        crop = [np.flatnonzero(mask[b:b + len(n['t'])]) for b, n in zip(self.base, self.scene.nodes)]
        rows = np.flatnonzero(mask)
        objects = [self.objects[i] for i in self.ids[rows, 0]]
        big = sum(1 for r in self.tree_roots[inside]
                  if re.match(r'^(pine_0|silver_fir_0)', self.objects[int(self.ids[np.flatnonzero(self.root_of_row == r)[0], 0])]))
        eye = np.array(EYE_XZ)
        dist = np.hypot(self.anchor[inside, 0] - eye[0], self.anchor[inside, 2] - eye[1])
        return crop, {'center': list(center), 'side': side, 'trees': int(inside.sum()), 'largeTrees': int(big),
                      'instances': int(len(rows)), 'objects': len(set(objects)),
                      'instancedSourceTriangles': int(self.tris[self.ids[rows, 4]].sum()),
                      'treeDistanceM': [round(float(dist.min()), 2), round(float(dist.max()), 2)],
                      'groundMedianY': float(np.median(self.anchor[inside, 1]))}


def derive_protocols(base, shots, output, recipe_hash):
    protocol = json.loads(json.dumps(base))
    light = base['shots']['dense-forest']['lightDirection']
    for shot, (eye, look) in shots.items():
        frames = [{'eye': eye, 'target': look, 'fov': tiles.FOV, 'index': i,
                   'seconds': i * base['render']['stepSeconds']} for i in range(72)]
        protocol['shots'][shot] = {'lightDirection': light, 'frames': frames}
    protocol['source']['canopyRecipeSha256'] = recipe_hash
    (output / 'protocol.json').write_text(json.dumps(protocol, indent=2) + '\n', encoding='utf8')
    vsm = json.loads(json.dumps(protocol))
    for shot in shots:
        vsm['shots'][shot]['diagnostic'] = {'vsmInvalidatePose': 36}
    (output / 'protocol-vsm.json').write_text(json.dumps(vsm, indent=2) + '\n', encoding='utf8')
    # 同 s-line-final-20261126/make-q-protocol.mjs：整帧高度 ROI 1080 px，不改机位、光照与渲染档。
    q = json.loads(json.dumps(protocol))
    for shot in shots:
        q['shots'][shot]['capture'] = {'roiPixels': 1080}
        q['shots'][shot]['frames'] = [{**f, 'diameterPixels': 1080} for f in q['shots'][shot]['frames']]
    (output / 'protocol-q.json').write_text(json.dumps(q, indent=2) + '\n', encoding='utf8')


def generate(args):
    forest = Forest(args.source)
    scene = forest.scene
    simplify, revision = fixtures.mesh_simplifier(args.meshopt_receipt)
    base_protocol = load_json(args.protocol)
    args.output.mkdir(exist_ok=True)
    crops = {shot: forest.crop((EYE_XZ[0], EYE_XZ[1] + dist), SIDE) for shot, dist in TIERS.items()}
    ground = float(np.median([info['groundMedianY'] for _, info in crops.values()]))
    eye = np.array([EYE_XZ[0], ground + CAMERA_HEIGHT, EYE_XZ[1]])
    recipe = {'schema': 'pine-vegetation-v0b-canopy-recipe-v1',
              'sourceGltfSha256': sha256(args.source / 'forest.gltf'),
              'placementsSha256': sha256(args.source / 'placements.bin'),
              'identitiesSha256': sha256(args.source / 'placement-identities.u32.bin'),
              'sourceDirectory': str(args.source), 'meshoptimizer': revision,
              'baseProtocolSha256': sha256(args.protocol),
              'classification': {'rule': f'tree = vegetation author root with median world height >= {TREE_MIN_HEIGHT} m; '
                                         'non-vegetation = terrain/ruins; everything else ground-cover (V3)',
                                 'objects': forest.object_table, 'meshes': forest.mesh_table},
              'crop': {'rule': 'whole author root included iff its anchor (largest-triangle component) lies in the square',
                       'side': SIDE, 'fallbackSideA': FALLBACK_SIDE, 'eyeXZ': list(EYE_XZ),
                       'cameraHeight': CAMERA_HEIGHT, 'targetHeight': TARGET_HEIGHT, 'fov': tiles.FOV},
              'frozenTileRecipe': {'function': 'v0-tile-fixtures.write_aggregate (unchanged)', 'tile': tiles.TILE,
                                   'level1Ratio': tiles.LEVEL1_RATIO, 'level1MinTriangles': tiles.LEVEL1_MIN_TRIANGLES,
                                   'chunkVertices': tiles.CHUNK_VERTICES, 'errorTarget': '1 px at tile-center distance',
                                   'tileAssignment': 'per component translation (as S line)'},
              'eye': eye.tolist(), 'tiers': {}}
    shots = {}
    for shot, (crop, info) in crops.items():
        if args.only and shot not in args.only.split(','):
            continue
        center = info['center']
        look = [center[0], info['groundMedianY'] + TARGET_HEIGHT, center[1]]
        shots[shot] = (eye.tolist(), look)
        _, fallback = forest.crop(center, FALLBACK_SIDE)
        tier = {'shot': shot, 'centerDistanceM': TIERS[shot], 'target': look, 'cropB': info, 'cropA': fallback}
        name = shot.removeprefix('canopy-')
        per_plant = args.output / f'{name}-per-plant'
        if not per_plant.exists():
            baseline = tiles.write_baseline(scene, crop, per_plant)
            tier['perPlant'] = {**baseline, 'sourceSha256': sha256(per_plant / 'scene.gltf'),
                                'instancedSourceTriangles': info['instancedSourceTriangles']}
            print(json.dumps({shot: {'perPlant': tier['perPlant']}}), flush=True)
        tile_dir = args.output / f'{name}-tile'
        if not tile_dir.exists():
            scene.center = np.array(center, dtype='f8')   # write_aggregate 以 scene.center 为 tile 网格原点中心
            receipt = tiles.write_aggregate(scene, crop, SIDE, eye, simplify, tile_dir)
            tier['tile'] = {'tiles': len(receipt), 'sourceSha256': sha256(tile_dir / 'scene.gltf'),
                            'sourceTriangles': sum(t['sourceTriangles'] for t in receipt),
                            'level1Triangles': sum(t['level1Triangles'] for t in receipt),
                            'triangles': sum(t['triangles'] for t in receipt),
                            'unsimplifiedChunks': sum(t['unsimplifiedChunks'] for t in receipt),
                            'tileDistanceM': [round(min(t['distance'] for t in receipt), 2),
                                              round(max(t['distance'] for t in receipt), 2)],
                            'perTile': receipt}
            print(json.dumps({shot: {'tile': {k: v for k, v in tier['tile'].items() if k != 'perTile'}}}, default=int), flush=True)
        recipe['tiers'][shot] = tier
    old = args.output / 'recipe.json'
    if old.exists():
        previous = load_json(old)
        for shot, tier in previous.get('tiers', {}).items():
            merged = recipe['tiers'].setdefault(shot, tier)
            for key in ('perPlant', 'tile', 'c1'):
                if key in tier and key not in merged:
                    merged[key] = tier[key]
        recipe['releases'] = previous.get('releases', {})
    old.write_text(json.dumps(recipe, indent=2, default=int), encoding='utf8')
    all_shots = {shot: (eye.tolist(), recipe['tiers'][shot]['target']) for shot in recipe['tiers']}
    derive_protocols(base_protocol, all_shots, args.output, sha256(old))


def generate_crop_a(args):
    """A 裁剪回退（lead 2026-11-27）：同机位、同 shot、同 target，只换裁剪边长；tile 配方不变。
    记录写 recipe['cropA'][f'{shot}-cropA']，不新增协议 shot；B 记录保留并标注降级。"""
    path = args.output / 'recipe.json'
    recipe = load_json(path)
    forest = Forest(args.source)
    scene = forest.scene
    simplify, _ = fixtures.mesh_simplifier(args.meshopt_receipt)
    eye = np.array(recipe['eye'])
    for shot in args.crop_a.split(','):
        tier = recipe['tiers'][shot]
        center = tier['cropB']['center']
        crop, info = forest.crop(center, FALLBACK_SIDE)
        assert info['instances'] == tier['cropA']['instances'], (info['instances'], tier['cropA']['instances'])
        name = shot.removeprefix('canopy-')
        entry = {'shot': shot, 'target': tier['target'], 'crop': info,
                 'note': 'same eye/target/shot as cropB tier; only crop side changes; frozen tile recipe unchanged'}
        per_plant = args.output / f'{name}-cropA-per-plant'
        baseline = tiles.write_baseline(scene, crop, per_plant)
        entry['perPlant'] = {**baseline, 'sourceSha256': sha256(per_plant / 'scene.gltf'),
                             'instancedSourceTriangles': info['instancedSourceTriangles'],
                             'caseDirectory': f'case-{name}-cropA-per-plant'}
        tile_dir = args.output / f'{name}-cropA-tile'
        scene.center = np.array(center, dtype='f8')
        receipt = tiles.write_aggregate(scene, crop, FALLBACK_SIDE, eye, simplify, tile_dir)
        entry['tile'] = {'tiles': len(receipt), 'sourceSha256': sha256(tile_dir / 'scene.gltf'),
                         'sourceTriangles': sum(t['sourceTriangles'] for t in receipt),
                         'level1Triangles': sum(t['level1Triangles'] for t in receipt),
                         'triangles': sum(t['triangles'] for t in receipt),
                         'unsimplifiedChunks': sum(t['unsimplifiedChunks'] for t in receipt),
                         'tileDistanceM': [round(min(t['distance'] for t in receipt), 2),
                                           round(max(t['distance'] for t in receipt), 2)],
                         'perTile': receipt, 'caseDirectory': f'case-{name}-cropA-tile'}
        tier['status'] = '锚点截断，降级为诊断（cropB 逐株细端 packet 三角截断）；判定改用 cropA'
        recipe.setdefault('cropA', {})[f'{shot}-cropA'] = entry
        print(json.dumps({f'{shot}-cropA': {'crop': {k: info[k] for k in ('trees', 'instances', 'treeDistanceM')},
                                             'perPlant': entry['perPlant'],
                                             'tile': {k: v for k, v in entry['tile'].items() if k != 'perTile'}}},
                         default=int), flush=True)
    path.write_text(json.dumps(recipe, indent=2, default=int), encoding='utf8')


# C1 卡片簇（Décoret et al. 2003 billboard clouds）的 CPU 平面选择。
# 有效性：三角形三个顶点到平面距离都 <= eps（eps = tile 中心距离处 1 px 的世界尺寸）。
# 贪心：每轮在离散法向（半球 Fibonacci 粗扫 + 最优法向邻域细化）× 平面偏移直方图上选覆盖最多未分配三角形的平面；
# 计数在均匀抽样的三角形上估计，选定后在全集上精确分配。每 tile 至多 C1_MAX_CARDS 张卡；未覆盖三角形计入损失。
C1_MAX_CARDS = 64
C1_SAMPLE = 120_000
C1_COARSE = 3000            # 全球面点数，保留上半球约 1,500 个法向（卡片双面，n 与 -n 等价）
C1_REFINE = 256
C1_REFINE_DEGREES = 3.0
C1_BIN_FRACTION = .25       # 偏移直方图 bin = eps / 4
C1_BYTES_PER_TEXEL = 8      # baseColor+alpha RGBA8 + 法线 RGBA8（树材质均有法线贴图）
C1_MIP_FACTOR = 4 / 3
C1_BUDGET_BYTES = 256 * 1024 ** 2   # lead 2026-11-27：每档估算超过即停报


def fibonacci_hemisphere(count):
    i = np.arange(count) + .5
    phi = np.arccos(1 - 2 * i / count)
    theta = np.pi * (1 + 5 ** .5) * i
    v = np.stack([np.cos(theta) * np.sin(phi), np.sin(theta) * np.sin(phi), np.cos(phi)], 1)
    return v[v[:, 2] >= 0]


def plane_basis(n):
    a = np.cross(n, [0., 1., 0.] if abs(n[1]) < .9 else [1., 0., 0.])
    a /= np.linalg.norm(a)
    return a, np.cross(n, a)


def cone(n, count, degrees):
    i = np.arange(count) + .5
    c = 1 - (1 - math.cos(math.radians(degrees))) * i / count
    s = np.sqrt(np.maximum(0, 1 - c * c))
    theta = np.pi * (1 + 5 ** .5) * i
    a, b = plane_basis(n)
    return c[:, None] * n + s[:, None] * (np.cos(theta)[:, None] * a + np.sin(theta)[:, None] * b)


def tile_triangles(scene, crop, origin, key):
    d = scene.document
    out = []
    for n, c in zip(scene.nodes, crop):
        if not len(c):
            continue
        ij = np.floor((n['t'][c][:, [0, 2]] - origin) / tiles.TILE).astype(int)
        rows = c[(ij[:, 0] == key[0]) & (ij[:, 1] == key[1])]
        if not len(rows):
            continue
        linear = tiles.quat_matrix(n['r'][rows]) * n['s'][rows][:, None, :]
        t = n['t'][rows]
        for prim in d['meshes'][n['mesh']]['primitives']:
            pos = tiles.read(d, scene.buffers, prim['attributes']['POSITION']).astype('f8')
            idx = tiles.read(d, scene.buffers, prim['indices']).reshape(-1, 3).astype(np.int64)
            per = max(1, 2_000_000 // len(idx))
            for s0 in range(0, len(rows), per):
                world = (np.einsum('kij,vj->kvi', linear[s0:s0 + per], pos) + t[s0:s0 + per, None, :]).astype('f4')
                out.append(world[:, idx].reshape(-1, 3, 3))
    return np.concatenate(out)


def best_plane(V, normals, eps, span):
    flat = V.reshape(-1, 3)
    b = eps * C1_BIN_FRACTION
    nb = int(math.ceil((span + 4 * eps) / b)) + 2
    best = (0, None, None)
    for k0 in range(0, len(normals), 64):
        N = np.ascontiguousarray(normals[k0:k0 + 64].T, dtype='f4')
        K = N.shape[1]
        P = (flat @ N).reshape(len(V), 3, K)
        lo, hi = P.min(1), P.max(1)
        base = lo.min(0) - 2 * eps
        s = np.ceil((hi - eps - base) / b).astype(np.int64)
        e = np.floor((lo + eps - base) / b).astype(np.int64)
        ok = e >= s
        off = np.arange(K, dtype=np.int64) * nb
        s = np.clip(s, 0, nb - 1) + off
        e = np.clip(e + 1, 0, nb - 1) + off
        diff = np.bincount(s[ok], minlength=K * nb) - np.bincount(e[ok], minlength=K * nb)
        counts = np.cumsum(diff.reshape(K, nb), axis=1)
        k = int(np.argmax(counts.max(1)))
        j = int(np.argmax(counts[k]))
        if counts[k, j] > best[0]:
            best = (int(counts[k, j]), np.array(normals[k0 + k], dtype='f8'), float(base[k] + j * b))
    return best


def card_rect(tri, n, d):
    a, b = plane_basis(n)
    p = tri.reshape(-1, 3).astype('f8')
    uv = np.stack([p @ a, p @ b], 1)
    m = uv.mean(0)
    vec = np.linalg.eigh(np.cov((uv - m).T))[1] if len(uv) > 2 else np.eye(2)
    q = (uv - m) @ vec
    lo, hi = q.min(0), q.max(0)
    axis_u = vec[0, 0] * a + vec[1, 0] * b
    axis_v = vec[0, 1] * a + vec[1, 1] * b
    corner = d * n + m[0] * a + m[1] * b + lo[0] * axis_u + lo[1] * axis_v
    return corner, axis_u, axis_v, hi - lo


def select_cards(V, eps, pixel, rng):
    T = len(V)
    flat = V.reshape(-1, 3)
    span = float(np.linalg.norm(flat.max(0) - flat.min(0)))
    area = .5 * np.linalg.norm(np.cross(V[:, 1] - V[:, 0], V[:, 2] - V[:, 0]), axis=1)
    free = np.ones(T, bool)
    assign = np.full(T, 255, np.uint8)
    S = V[rng.choice(T, min(T, C1_SAMPLE), replace=False)]
    coarse = fibonacci_hemisphere(C1_COARSE)
    cards = []
    while len(cards) < C1_MAX_CARDS and len(S):
        count, n, d = best_plane(S, coarse, eps, span)
        if not count:
            break
        refined = best_plane(S, np.vstack([n[None], cone(n, C1_REFINE, C1_REFINE_DEGREES)]), eps, span)
        if refined[0] >= count:
            count, n, d = refined
        n = n / np.linalg.norm(n)
        hit = free & (np.abs((flat @ n.astype('f4')).reshape(T, 3) - d) <= eps).all(1)
        S = S[~(np.abs((S.reshape(-1, 3) @ n.astype('f4')).reshape(len(S), 3) - d) <= eps).all(1)]
        if not hit.any():
            continue
        assign[hit] = len(cards)
        free &= ~hit
        corner, axis_u, axis_v, size = card_rect(V[hit], n, d)
        texels = [max(1, int(math.ceil(x / pixel))) for x in size]
        cards.append({'normal': n.tolist(), 'offset': d, 'corner': corner.tolist(), 'axisU': axis_u.tolist(),
                      'axisV': axis_v.tolist(), 'sizeM': size.tolist(), 'texels': texels,
                      'triangles': int(hit.sum()), 'sourceAreaM2': float(area[hit].sum())})
    return cards, assign, {'triangles': T, 'sourceAreaM2': float(area.sum()),
                           'coveredTriangles': int((~free).sum()), 'coveredArea': float(area[~free].sum())}


def c1_planes(args):
    path = args.output / 'recipe.json'
    recipe = load_json(path)
    forest = Forest(args.source)
    scene = forest.scene
    rng = np.random.default_rng(0xC1C1)
    for name in args.c1_planes.split(','):
        entry = recipe['cropA'][name] if name in recipe.get('cropA', {}) else recipe['tiers'][name]
        info0 = entry.get('crop') or entry['cropB']
        side, center = info0['side'], info0['center']
        crop, _ = forest.crop(center, side)
        origin = np.array(center, dtype='f8') - side / 2
        out = args.output / f'c1-{name}'
        out.mkdir(exist_ok=True)
        report = {'tiles': [], 'parameters': {'maxCards': C1_MAX_CARDS, 'sample': C1_SAMPLE,
                  'coarseNormals': len(fibonacci_hemisphere(C1_COARSE)), 'refineNormals': C1_REFINE,
                  'refineDegrees': C1_REFINE_DEGREES, 'binFraction': C1_BIN_FRACTION,
                  'epsilon': '1 px at tile-center distance (slab half-width)',
                  'texel': '1 texel per px at tile-center distance', 'bytesPerTexel': C1_BYTES_PER_TEXEL,
                  'mipFactor': C1_MIP_FACTOR, 'seed': 0xC1C1, 'source': 'full-detail tree triangles of the tile (no level-1)'}}
        for receipt in entry['tile']['perTile']:
            key = tuple(receipt['tile'])
            pixel = 2 * receipt['distance'] * math.tan(math.radians(tiles.FOV / 2)) / tiles.HEIGHT_PIXELS
            V = tile_triangles(scene, crop, origin, key)
            assert len(V) == receipt['sourceTriangles'], (key, len(V), receipt['sourceTriangles'])
            cards, assign, totals = select_cards(V, pixel, pixel, rng)
            np.save(out / f'tile-{key[0]}-{key[1]}.assign.npy', assign)
            texels = sum(c['texels'][0] * c['texels'][1] for c in cards)
            tile = {'tile': list(key), 'distance': receipt['distance'], 'epsilonM': pixel, 'cards': len(cards), **totals,
                    'coveredTriangleFraction': totals['coveredTriangles'] / totals['triangles'],
                    'coveredAreaFraction': totals['coveredArea'] / totals['sourceAreaM2'],
                    'cardAreaM2': float(sum(c['sizeM'][0] * c['sizeM'][1] for c in cards)), 'texels': texels,
                    'textureBytes': texels * C1_BYTES_PER_TEXEL,
                    'textureBytesWithMips': int(texels * C1_BYTES_PER_TEXEL * C1_MIP_FACTOR), 'cardList': cards}
            report['tiles'].append(tile)
            print(json.dumps({k: v for k, v in tile.items() if k != 'cardList'}), flush=True)
            del V
        tot = lambda k: sum(t[k] for t in report['tiles'])
        summary = {'tiles': len(report['tiles']), 'cards': tot('cards'), 'cardTriangles': 2 * tot('cards'),
                   'cardAreaM2': tot('cardAreaM2'), 'texels': tot('texels'), 'textureBytes': tot('textureBytes'),
                   'textureBytesWithMips': tot('textureBytesWithMips'),
                   'coveredTriangleFraction': tot('coveredTriangles') / tot('triangles'),
                   'coveredAreaFraction': tot('coveredArea') / tot('sourceAreaM2'),
                   'overBudget': tot('textureBytesWithMips') > C1_BUDGET_BYTES, 'budgetBytes': C1_BUDGET_BYTES}
        report['summary'] = summary
        (out / 'planes.json').write_text(json.dumps(report, indent=1), encoding='utf8')
        entry['c1'] = {'status': 'planes-selected (CPU); bake pending GPU', 'planesFile': f'c1-{name}/planes.json',
                       'planesSha256': sha256(out / 'planes.json'), **summary,
                       'perTile': [{k: t[k] for k in ('tile', 'cards', 'cardAreaM2', 'texels', 'textureBytesWithMips',
                                                      'coveredTriangleFraction', 'coveredAreaFraction')} for t in report['tiles']],
                       'knownRisks': ['GI card capture is rgba8 single-sample: texel-level binary coverage',
                                      'distant MASK texture mips erode alpha coverage; report card coverage / source projected coverage per tier',
                                      'triangles left uncovered after 64 cards are dropped (coveredAreaFraction)']}
        print(json.dumps({name: summary}), flush=True)
    path.write_text(json.dumps(recipe, indent=2, default=int), encoding='utf8')


def finalize(args):
    path = args.output / 'recipe.json'
    recipe = load_json(path)
    recipe.setdefault('conclusions', {})['frozenTileTrianglesGrowWithDistance'] = (
        '冻结 tile 配方的输出三角数随距离上升而非下降（near-cropA 552,272 / near-B 2,149,889 / mid 2,570,818 / far 3,349,502；'
        '未简化块 3 / 9 / 20 / 40）。原因：1 px 误差阈值随距离放宽，pine_simplify 在宽阈值下对大块返回失败，'
        '这些块只保留每株先做的 25% 一级简化。配方未调参，此为冻结配方本身的证据。')
    releases = {}
    for case in sorted(args.output.glob('case-*')):
        result = case / 'result.json'
        if not result.exists():
            continue
        value = load_json(result)
        entry = {'directory': case.name, **value}
        geometry = case / 'cook' / 'geometry-cook.json'
        if geometry.exists():
            g = load_json(geometry)
            entry.update(pages=int(sum(j.get('pageCount', 0) for j in g['jobs'])),
                         bootstrapPages=int(sum(j.get('bootstrapPageCount', 0) for j in g['jobs'])),
                         cookSourceTriangles=int(g.get('sourceTriangles', 0)),
                         leafTriangles=int(sum(j.get('leafTriangles', 0) for j in g['jobs'])),
                         hierarchyNodes=int(sum(j.get('hierarchyNodes', 0) for j in g['jobs'])),
                         rootGroups=int(sum(j.get('terminalGroups', 0) for j in g['jobs'])))
        inputs = case / 'inputs.json'
        if inputs.exists():
            entry['inputSha256'] = load_json(inputs)['sha256']
        check = args.output / f'{case.name}.inputcheck.json'
        if check.exists():
            entry['inputDirectoryCheck'] = load_json(check)
            if not entry['inputDirectoryCheck'].get('unchanged'):
                entry['status'] = 'invalid-input-changed'
        if value.get('status') == 'failed' and 'Source dependency changed during compile' in value.get('error', ''):
            entry['failureNote'] = ('输入在 Cook 期间被改动：near-cropA 夹具写入时对共享源 buffer/贴图建硬链接，'
                                    '改变了其 ctime，触发 assertUnchanged；属自身写盘干扰，非配方问题。已用新目录重 Cook。')
        releases[case.name.removeprefix('case-')] = entry
    recipe['releases'] = releases
    path.write_text(json.dumps(recipe, indent=2, default=int), encoding='utf8')
    print(json.dumps({k: {x: v.get(x) for x in ('status', 'releaseId', 'pages', 'bytes')} for k, v in releases.items()}, indent=1))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    for name in ('source', 'meshopt-receipt', 'protocol'):
        parser.add_argument(f'--{name}', type=Path)
    parser.add_argument('--only', help='comma-separated shots')
    parser.add_argument('--finalize', action='store_true')
    parser.add_argument('--c1-planes', help='comma-separated tier names (e.g. canopy-near-cropA): CPU billboard-cloud plane selection')
    parser.add_argument('--crop-a', help='comma-separated shots to regenerate with fallback crop A (side 26 m)')
    args = parser.parse_args()
    if args.finalize:
        finalize(args)
    elif args.c1_planes:
        assert args.source
        c1_planes(args)
    elif args.crop_a:
        assert args.source and args.meshopt_receipt
        generate_crop_a(args)
    else:
        assert args.source and args.meshopt_receipt and args.protocol
        generate(args)


if __name__ == '__main__':
    main()
