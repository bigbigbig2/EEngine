import argparse
import ctypes
import hashlib
import json
import math
import shutil
from pathlib import Path

import numpy as np


PROTOTYPE = 'pine_sapling_small_b'
ATTRIBUTES = {'POSITION': 3, 'NORMAL': 3, 'TEXCOORD_0': 2, 'TANGENT': 4}
BASIS = np.array([[1, 0, 0, 0], [0, 0, 1, 0], [0, -1, 0, 0], [0, 0, 0, 1]])


def load_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def read_accessor(document, buffers, index):
    accessor = document['accessors'][index]
    view = document['bufferViews'][accessor['bufferView']]
    assert not accessor.get('sparse') and not accessor.get('normalized') and not view.get('extensions')
    kind = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}[accessor['type']]
    dtype = np.dtype({5123: '<u2', 5125: '<u4', 5126: '<f4'}[accessor['componentType']])
    return np.ndarray((accessor['count'], kind), dtype=dtype, buffer=buffers[view['buffer']],
                      offset=view.get('byteOffset', 0) + accessor.get('byteOffset', 0),
                      strides=(view.get('byteStride', kind * dtype.itemsize), dtype.itemsize))


def unit(vectors):
    lengths = np.linalg.norm(vectors, axis=1, keepdims=True)
    assert np.all(lengths > 0)
    return vectors / lengths


def affine_part(values, indices, transform):
    transformed = values.copy()
    linear = transform[:3, :3]
    transformed[:, :3] = values[:, :3] @ linear.T + transform[:3, 3]
    transformed[:, 3:6] = unit(values[:, 3:6] @ np.linalg.inv(linear))
    transformed[:, 8:11] = unit(values[:, 8:11] @ linear.T)
    if np.linalg.det(linear) < 0:
        transformed[:, 11] *= -1
        indices = indices[:, [0, 2, 1]]
    return transformed, indices


def pine_geometry(document, source, metadata):
    assembly = load_json(source / 'source-assembly.json')
    assert assembly['gltfSha256'] == sha256(source / 'forest.gltf')
    assert assembly['sourceManifestSha256'] == sha256(metadata / 'manifest.json')
    assert assembly['matrixFallbacks'] == 0
    prototype = next(item for item in load_json(metadata / 'prototypes.json') if item['object'] == PROTOTYPE)['index']
    dtype = np.dtype([('matrix', '<f4', (4, 4)), ('prototype', '<u4'), ('pid', '<i4'),
                      ('ordinal', '<u4'), ('pad', '<u4')])
    roots = np.memmap(metadata / 'roots.f32.bin', dtype=dtype, mode='r')
    roots = roots[roots['prototype'] == prototype]
    transforms = {int(row['ordinal']): BASIS @ row['matrix'].astype('f8') @ BASIS.T for row in roots}
    identity = np.memmap(source / 'placement-identities.u32.bin', dtype='<i4', mode='r').reshape(-1, 6)
    expected = np.memmap(source / 'placement-expected.f32.bin', dtype='<f4', mode='r').reshape(-1, 20)
    assert len(identity) == len(expected) == assembly['componentPlacements']
    selected = np.flatnonzero(identity[:, 0] == prototype)
    rows_by_root = {int(ordinal): selected[identity[selected, 1] == ordinal] for ordinal in transforms}
    root_count = next(item for item in assembly['objects'] if item['object'] == PROTOTYPE)
    assert len(rows_by_root) == root_count['sourceRootCount'] and len(selected) == root_count['componentPlacements']
    template = None
    max_matrix_error = 0.0
    for ordinal, rows in rows_by_root.items():
        order = sorted(rows, key=lambda row: tuple(identity[row, 3:5]))
        keys = [tuple(map(int, identity[row, 3:5])) for row in order]
        assert len(keys) == root_count['components'] == len(set(keys))
        expected_ids = expected[order, :2].view('<u4')
        assert (expected_ids[:, 0] == identity[order, 4]).all() and (expected_ids[:, 1] == ordinal).all()
        world = expected[order, 4:20].reshape(-1, 4, 4).transpose(0, 2, 1)
        if template is None:
            template = (keys, np.linalg.inv(transforms[ordinal]) @ world)
        assert keys == template[0]
        max_matrix_error = max(max_matrix_error, float(np.max(np.abs(transforms[ordinal] @ template[1] - world))))
    assert max_matrix_error < 3e-5, max_matrix_error
    buffers = [np.memmap(source / buffer['uri'], dtype='u1', mode='r') for buffer in document['buffers']]
    decoded = {}
    pieces = []
    for (node, mesh), transform in zip(*template):
        for primitive_index, primitive in enumerate(document['meshes'][mesh]['primitives']):
            key = (mesh, primitive_index)
            if key not in decoded:
                assert set(primitive['attributes']) == set(ATTRIBUTES) and primitive.get('mode', 4) == 4
                values = np.column_stack([read_accessor(document, buffers, primitive['attributes'][name]) for name in ATTRIBUTES])
                indices = read_accessor(document, buffers, primitive['indices']).reshape(-1, 3).astype('<u4')
                assert np.isfinite(values).all() and int(indices.max()) < len(values)
                decoded[key] = (values, indices)
            values, indices = affine_part(*decoded[key], transform)
            material = primitive['material']
            name = document['materials'][material]['name']
            assert name in {'pine_bark', 'pine_twig', 'pine_dead_branches'}, name
            pieces.append((material, name != 'pine_twig', values, indices, [node, mesh, primitive_index]))
    return pieces, transforms, max_matrix_error


def synth_geometry(materials):
    bark = len(materials)
    materials.extend([
        {'name': 'v0_broadleaf_bark', 'pbrMetallicRoughness': {'baseColorFactor': [.16, .09, .035, 1], 'metallicFactor': 0}},
        {'name': 'v0_broadleaf_double_sided', 'doubleSided': True,
         'pbrMetallicRoughness': {'baseColorFactor': [.11, .36, .055, 1], 'metallicFactor': 0}}])
    random = np.random.default_rng(0xE0E025)
    pieces = []
    for branch in range(8):
        angle = branch * math.tau / 8
        axis = np.array([math.cos(angle), .9, math.sin(angle)])
        cross = np.array([-math.sin(angle), 0, math.cos(angle)])
        start = np.array([0., .45 + (branch % 3) * .15, 0.])
        for leaf in range(6):
            center = start + axis * (.25 + leaf * .11) + cross * (.08 if leaf % 2 else -.08)
            half = cross * random.uniform(.06, .12)
            up = axis * random.uniform(.065, .12)
            locations = [center - half, center - up, center + half, center + up, center + [0, .014, 0]]
            tangent = unit(cross[None, :])[0]
            normal = unit(np.cross(axis, cross)[None, :])[0]
            values = np.array([list(pos) + list(normal) + list(uv) + list(tangent) + [1.]
                              for pos, uv in zip(locations, [(0,.5),(.5,0),(1,.5),(.5,1),(.5,.5)])], dtype='<f4')
            pieces.append((bark + 1, False, values, np.array([[0,1,4],[1,2,4],[2,3,4],[3,0,4]], dtype='<u4'), [branch, leaf]))
        offsets = np.array([[-.022,0,-.022],[.022,0,-.022],[.022,0,.022],[-.022,0,.022]])
        tip = start + axis * .85
        points = np.concatenate([start + offsets, tip + offsets * .22])
        values = np.array([list(point) + [0,1,0,0,0,1,0,0,1] for point in points], dtype='<f4')
        triangles = np.array([[segment,(segment+1)%4,segment+4] if part == 0 else
                              [(segment+1)%4,(segment+1)%4+4,segment+4] for segment in range(4) for part in range(2)], dtype='<u4')
        pieces.append((bark, True, values, triangles, [branch]))
    return pieces


def mesh_simplifier(receipt_path):
    receipt = load_json(receipt_path)
    source = Path(__file__).resolve().parents[3] / 'engine/tools/asset-core/vendor/meshoptimizer/source.json'
    assert receipt['donor_revision'] == load_json(source)['revision'] and receipt['license'] == 'MIT'
    for path, expected in {**receipt['inputs'], receipt['binary']: receipt['binary_sha256']}.items():
        assert sha256(Path(path)) == expected, path
    library = ctypes.CDLL(receipt['binary'])
    simplify = library.pine_simplify
    pointer = ctypes.c_void_p
    simplify.argtypes = [pointer, pointer, ctypes.c_size_t, pointer, ctypes.c_size_t, pointer, ctypes.c_size_t,
                        pointer, ctypes.c_size_t, ctypes.c_float, ctypes.POINTER(ctypes.c_float)]
    simplify.restype = ctypes.c_size_t
    return simplify, receipt['donor_revision']


AREA_SCALE_LIMIT = 4.0
AREA_GAIN = 1.0  # 面积补偿目标 = AREA_GAIN × 源面积；由 --area-gain 设置


def triangle_areas(positions, indices):
    a, b, c = (positions[indices[i::3]] for i in range(3))
    return .5 * np.linalg.norm(np.cross(b - a, c - a), axis=1)


def preserve_area(vertices, indices, source_area):
    """R 线保面积：拆开共享顶点，按 sqrt(A_src/A_out) 绕各三角形质心放大剩余三角形。
    只改位置；法线、UV 与材质不变。比例非有限或无面积时返回 None，由调用方回退源几何。"""
    output_area = float(triangle_areas(vertices[:, :3], indices).sum())
    if not (output_area > 0 and source_area > 0):
        return None
    scale = min(AREA_SCALE_LIMIT, AREA_GAIN * source_area / output_area)
    if not math.isfinite(scale):
        return None
    corners = vertices[indices].reshape(-1, 3, vertices.shape[1]).copy()
    centroids = corners[:, :, :3].mean(axis=1, keepdims=True)
    corners[:, :, :3] = centroids + (corners[:, :, :3] - centroids) * math.sqrt(max(1.0, scale))
    return corners.reshape(-1, vertices.shape[1]), np.arange(len(indices), dtype='<u4'), scale


def variant(pieces, label, ratio, simplify):
    area_preserving = label in ('BA', 'CA')
    label = label[0]
    domains = {}
    for material, skeleton, values, indices, _ in pieces:
        if label == 'C' and not skeleton:
            centers = values[indices, :3].mean(axis=1)
            pivot = (values[:, :3].min(axis=0) + values[:, :3].max(axis=0)) * .5
            sections = ((centers > pivot).astype('u1') @ np.array([1, 2, 4], dtype='u1'))
            for section in np.unique(sections):
                domains.setdefault((material, False, int(section)), []).append((values, indices[sections == section]))
        else:
            domains.setdefault((material, skeleton if label == 'C' else False, -1), []).append((values, indices))
    results = []
    for (material, skeleton, section), inputs in sorted(domains.items()):
        vertex_count = 0
        index_parts = []
        for vertices, indices in inputs:
            index_parts.append(indices + vertex_count)
            vertex_count += len(vertices)
        vertices = np.concatenate([vertices for vertices, _ in inputs])
        indices = np.concatenate(index_parts).reshape(-1)
        original_triangles = len(indices) // 3
        error = ctypes.c_float(0)
        area_scale = None
        if label != 'A' and not skeleton:
            source_area = float(triangle_areas(vertices[:, :3], indices).sum())
            used, remap = np.unique(indices, return_inverse=True)
            vertices, inverse = np.unique(vertices[used], axis=0, return_inverse=True)
            indices = inverse[remap].astype('<u4')
            positions = np.ascontiguousarray(vertices[:, :3])
            attributes = np.ascontiguousarray(vertices[:, 3:8])
            output = np.empty_like(indices)
            weights = np.array([.5, .5, .5, 1., 1.], dtype='<f4')
            target = max(1, math.ceil(original_triangles * ratio)) * 3
            count = simplify(output.ctypes.data, indices.ctypes.data, len(indices), positions.ctypes.data, len(positions),
                             attributes.ctypes.data, 5, weights.ctypes.data, target, .05, ctypes.byref(error))
            assert 0 < count <= len(indices) and count % 3 == 0, (label, material, section, count, len(indices), len(vertices))
            indices = output[:count]
            if area_preserving:
                preserved = preserve_area(vertices, indices, source_area)
                assert preserved is not None, (label, material, section, 'area preservation undefined')
                vertices, indices, area_scale = preserved
        used, remap = np.unique(indices, return_inverse=True)
        results.append((material, vertices[used], remap.astype('<u4'), {'material': material, 'section': section,
                        'skeleton': skeleton, 'sourceTriangles': original_triangles, 'triangles': len(indices)//3, 'error': error.value,
                        'areaScale': area_scale}))
    return results


def publish_source(output, original, source, meshes, nodes):
    output.mkdir()
    document = {key: original[key] for key in ('materials', 'textures', 'samplers', 'images')}
    document.update(asset={'version': '2.0'}, scenes=[{'nodes': list(range(len(nodes)))}], scene=0,
                    nodes=nodes, meshes=[], bufferViews=[], accessors=[])
    with (output / 'geometry.bin').open('xb') as stream:
        def accessor(values, kind, component):
            values = np.ascontiguousarray(values)
            offset = stream.tell()
            stream.write(values.tobytes())
            bounds = {'min': values.min(axis=0).tolist(), 'max': values.max(axis=0).tolist()} if kind == 'VEC3' else {}
            view = len(document['bufferViews'])
            document['bufferViews'].append({'buffer': 0, 'byteOffset': offset, 'byteLength': values.nbytes})
            document['accessors'].append({'bufferView': view, 'count': len(values), 'componentType': component, 'type': kind, **bounds})
            return len(document['accessors']) - 1
        for name, domains in meshes:
            primitives = []
            for material, values, indices, _ in domains:
                at = 0
                attributes = {}
                for attribute, width in ATTRIBUTES.items():
                    attributes[attribute] = accessor(values[:, at:at+width].astype('<f4'), f'VEC{width}', 5126)
                    at += width
                primitives.append({'attributes': attributes, 'indices': accessor(indices, 'SCALAR', 5125), 'material': material})
            document['meshes'].append({'name': name, 'primitives': primitives})
        document['buffers'] = [{'uri': 'geometry.bin', 'byteLength': stream.tell()}]
    for image in document['images']:
        uri = Path(image['uri'])
        assert not uri.is_absolute() and '..' not in uri.parts
        target = output / uri
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / uri, target)
    (output / 'scene.gltf').write_text(json.dumps(document, separators=(',', ':')), encoding='utf8')


def main():
    parser = argparse.ArgumentParser()
    for name in ('source', 'metadata', 'meshopt-receipt', 'output'):
        parser.add_argument(f'--{name}', required=True, type=Path)
    parser.add_argument('--only', help='comma-separated variant names, e.g. BA50,CA50')
    parser.add_argument('--area-gain', type=float, default=1.0, help='area-preservation target as a fraction of source area')
    args = parser.parse_args()
    global AREA_GAIN
    AREA_GAIN = args.area_gain
    document = load_json(args.source / 'forest.gltf')
    pine_pieces, transforms, matrix_error = pine_geometry(document, args.source, args.metadata)
    broadleaf_pieces = synth_geometry(document['materials'])
    simplify, revision = mesh_simplifier(args.meshopt_receipt)
    args.output.mkdir()
    report = {'prototype': PROTOTYPE, 'sourceGltfSha256': sha256(args.source / 'forest.gltf'),
              'sidecars': {path.name: sha256(path) for path in [args.source / 'source-assembly.json',
                args.source / 'placement-identities.u32.bin', args.source / 'placement-expected.f32.bin',
                args.metadata / 'prototypes.json', args.metadata / 'roots.f32.bin']},
              'meshoptimizer': revision, 'rootCount': len(transforms), 'maxMatrixError': matrix_error,
              'broadleaf': {'kind': 'synthetic', 'seed': 0xE0E025},
              'specimens': {name: {'translation': translation,
                'min': np.min([part[2][:,:3].min(axis=0) for part in pieces], axis=0).tolist(),
                'max': np.max([part[2][:,:3].max(axis=0) for part in pieces], axis=0).tolist()}
                for name, pieces, translation in [('pine', pine_pieces, [160,0,0]), ('broadleaf', broadleaf_pieces, [180,0,0])]},
              'domains': [{'material': part[0], 'skeleton': part[1], 'source': part[4]} for part in pine_pieces], 'variants': {}}
    reference = [('pine', variant(pine_pieces, 'A', 1, simplify)), ('broadleaf', variant(broadleaf_pieces, 'A', 1, simplify))]
    options = [('A', 1.), ('B', .5), ('C', .5), ('B', .25), ('C', .25), ('BA', .5), ('CA', .5), ('C', .75), ('CA', .75)]
    if args.only:
        options = [option for option in options if (option[0] if option[0] == 'A' else f'{option[0]}{int(option[1]*100)}') in args.only.split(',')]
    for label, ratio in options:
        name = label if label == 'A' else f'{label}{int(ratio*100)}'
        meshes = reference if label == 'A' else [('pine', variant(pine_pieces, label, ratio, simplify)),
                                                 ('broadleaf', variant(broadleaf_pieces, label, ratio, simplify))]
        nodes = [{'name': f'pine:{ordinal}', 'mesh': 0, 'matrix': transforms[ordinal].T.reshape(-1).tolist()}
                 for ordinal in sorted(transforms)]
        nodes.extend([{'name': 'isolated-pine', 'mesh': 0, 'translation': [160, 0, 0]},
                      {'name': 'isolated-broadleaf', 'mesh': 1, 'translation': [180, 0, 0]}])
        for coverage in ([100] if label == 'A' else [50, 100]):
            output = args.output / (name if coverage == 100 else f'{name}-half')
            all_meshes = meshes if coverage == 100 else meshes + reference
            count = len(transforms)
            chosen = set(sorted(range(count), key=lambda index: hashlib.sha256(nodes[index]['name'].encode()).digest())[:count//2])
            placements = [{**node, 'mesh': 2} if coverage == 50 and index < count and index not in chosen else node
                          for index, node in enumerate(nodes)]
            publish_source(output, document, args.source, all_meshes, placements)
            report['variants'][output.name] = {'sourceSha256': sha256(output / 'scene.gltf'), 'bufferSha256': sha256(output / 'geometry.bin'),
                'placements': {node['name']: node['mesh'] for node in placements},
                'geometry': {mesh: [item[3] for item in domains] for mesh, domains in meshes}}
    with (args.output / 'recipe.json').open('x', encoding='utf8') as stream:
        json.dump(report, stream, indent=2)


if __name__ == '__main__':
    main()
