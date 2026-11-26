"""V0b C1 冒烟核对（CPU，诊断）：分配给卡片的源三角形在卡平面上的投影并集面积（子样本网格 ε/4，纯几何，不求值材质），
与烘焙出的卡片覆盖比较。用法：python v0-c1-smoke-check.py <source dir> <output dir> <bake dir> <tileIndex> <n cards>"""
import gzip
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

_spec = importlib.util.spec_from_file_location('v0_canopy', Path(__file__).with_name('v0-canopy-fixtures.py'))
canopy = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(canopy)

source, output, bake = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
tile_index, count = int(sys.argv[4]), int(sys.argv[5])
recipe = json.loads((output / 'recipe.json').read_text(encoding='utf-8'))
entry = recipe['cropA']['canopy-near-cropA']
planes = json.loads((output / 'c1-canopy-near-cropA' / 'planes.json').read_text(encoding='utf-8'))
tile = planes['tiles'][tile_index]
forest = canopy.Forest(source)
center, side = entry['crop']['center'], entry['crop']['side']
crop, _ = forest.crop(center, side)
origin = np.array(center, dtype='f8') - side / 2
V = canopy.tile_triangles(forest.scene, crop, origin, tuple(tile['tile']))
assign = np.load(output / 'c1-canopy-near-cropA' / f"tile-{tile['tile'][0]}-{tile['tile'][1]}.assign.npy")
assert len(assign) == len(V)
eps, SS = tile['epsilonM'], 4
rows = []
for c in range(count):
    card = tile['cardList'][c]
    tu, tv = card['texels']
    U, Vv, corner = (np.array(card[k]) for k in ('axisU', 'axisV', 'corner'))
    T = V[assign == c].astype('f8') - corner
    uv = np.stack([T @ U, T @ Vv], -1) / (eps / SS)            # 子样本坐标
    W, H = tu * SS, tv * SS
    img = Image.new('L', (W, H), 0)
    draw = ImageDraw.Draw(img)
    for tri in uv:
        draw.polygon([(float(x), float(H - y)) for x, y in tri], fill=255)   # 行 0 = +V 最远端
    union = np.asarray(img) > 0
    baked = np.frombuffer(gzip.decompress((bake / 'base-color' / f'{tile_index}-{c}.u16x4.gz').read_bytes()), '<u2').reshape(tv, tu, 4)
    cov = baked[..., 0] / 16
    union_area = union.sum() * (eps / SS) ** 2
    baked_area = cov.sum() * eps * eps
    tex_union = union.reshape(tv, SS, tu, SS).mean((1, 3))
    rows.append({'card': c, 'assignedTriangles': int(len(T)), 'sourceAreaM2': card['sourceAreaM2'],
                 'projectedUnionM2': round(float(union_area), 4), 'bakedCoverageM2': round(float(baked_area), 4),
                 'bakedOverUnion': round(float(baked_area / union_area), 4) if union_area else None,
                 'texelsUnionGe05': round(float((tex_union >= .5).mean()), 4),
                 'texelsBakedGe05': round(float((cov >= .5).mean()), 4),
                 'meanBakedCovWhereUnion': round(float(cov[tex_union > 0].mean()), 4) if (tex_union > 0).any() else None})
    Image.fromarray((union * 255).astype('u1')).save(bake / 'preview' / f'{tile_index}-{c}.union.png')
    print(json.dumps(rows[-1]), flush=True)
(bake / 'smoke-check.json').write_text(json.dumps(rows, indent=1), encoding='utf8')
