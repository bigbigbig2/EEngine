"""V0b C1 烘焙诊断分析（CPU）：读取 v0-c1-bake.mjs 诊断 pass 的 [reverse-Z depth, key0, key1]，
统计到卡平面的有符号距离直方图、薄片内覆盖、两侧并集、SSE1/SSE4 对比、20 个分配三角中心的赢家类别，
以及生产视角下“投影并集”内的真实 MASK 占比。
用法：python v0-c1-diag.py <source dir> <output dir> <diag dir> <smoke bake dir>"""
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

source, output, diag, smoke = (Path(a) for a in sys.argv[1:5])
SS, SIZE = 4, 2048
planes = json.loads((output / 'c1-canopy-near-cropA' / 'planes.json').read_text(encoding='utf-8'))
tile = planes['tiles'][0]
eps = tile['epsilonM']
metas = {m['id']: m for m in map(json.loads, (diag / 'cards.jsonl').read_text(encoding='utf-8').splitlines())}


def load(pid):
    m = metas[pid]
    raw = np.frombuffer(gzip.decompress((diag / 'diag' / f'{pid}.dkk.gz').read_bytes()), '<u4').reshape(m['roi']['h'], m['roi']['w'], 3)
    depth = raw[..., 0].copy().view('<f4')
    empty = (raw[..., 1] == m['emptyKey']) & (raw[..., 2] == m['emptyKey'])
    return m, depth, empty, raw


def signed(pid):
    """到卡平面的有符号距离（+ = 朝相机一侧），按卡片朝向排列（−侧相机按列镜像）。"""
    m, depth, empty, _ = load(pid)
    z = np.where(empty | (depth <= 0), np.inf, m['near'] / np.maximum(depth, 1e-30))
    s = report['distanceM'] - z
    if m['side'] < 0:
        s, empty = s[:, ::-1], empty[:, ::-1]
    return m, s, empty


forest = canopy.Forest(source)
entry = json.loads((output / 'recipe.json').read_text(encoding='utf-8'))['cropA']['canopy-near-cropA']
crop, _ = forest.crop(entry['crop']['center'], entry['crop']['side'])
origin = np.array(entry['crop']['center'], dtype='f8') - entry['crop']['side'] / 2
V = canopy.tile_triangles(forest.scene, crop, origin, tuple(tile['tile']))
assign = np.load(output / 'c1-canopy-near-cropA' / f"tile-{tile['tile'][0]}-{tile['tile'][1]}.assign.npy")
rng = np.random.default_rng(20261127)
report = {'epsilonM': eps, 'distanceM': 100, 'binM': eps / 2, 'cards': {}}
bins = np.arange(-4, 16.5, .5) * eps
for c in (0, 1):
    card = tile['cardList'][c]
    tu, tv = card['texels']
    union = np.asarray(Image.open(smoke / 'preview' / f'0-{c}.union.png')) > 0
    union_area = union.sum() * (eps / SS) ** 2
    out = {'projectedUnionM2': float(union_area), 'passes': {}}
    slabs = {}
    for pid in [p for p in metas if p.startswith(f'0-{c}.') and not p.endswith('prod')]:
        m, s, empty = signed(pid)
        assert s.shape == union.shape, (pid, s.shape, union.shape)
        hit = ~empty
        slab = hit & (np.abs(s) <= eps)
        slabs[pid] = slab
        hist, _ = np.histogram(s[hit & np.isfinite(s)], bins=bins)
        out['passes'][pid] = {'sse': m['sse'], 'side': m['side'], 'nearMarginM': m['nearMargin'],
                              'hitSubsamples': int(hit.sum()), 'slabSubsamples': int(slab.sum()),
                              'frontBeyondEps': int((hit & (s > eps)).sum()), 'behindBeyondEps': int((hit & (s < -eps)).sum()),
                              'slabCoverageOverUnion': float(slab.sum() * (eps / SS) ** 2 / union_area),
                              'slabInsideUnionFraction': float((slab & union).sum() / max(slab.sum(), 1)),
                              'histogramHalfEpsFrom-4eps': hist.tolist(),
                              'work': m['work'], 'truncated': m['truncated']}
    for sse in (4, 1):
        a, b = slabs.get(f'0-{c}.s{sse}.pos'), slabs.get(f'0-{c}.s{sse}.neg')
        if a is not None and b is not None:
            both = a | b
            out[f'twoSidedSse{sse}'] = {'slabSubsamples': int(both.sum()),
                                        'coverageOverUnion': float(both.sum() * (eps / SS) ** 2 / union_area)}
    # (iv) 20 个分配三角中心在 SSE4 正侧窄薄片 / 宽 near 下的赢家类别
    if c == 0:
        T = V[assign == c].astype('f8')
        pick = rng.choice(len(T), 20, replace=False)
        U, Vv, corner = (np.array(card[k]) for k in ('axisU', 'axisV', 'corner'))
        rows = []
        for pid in (f'0-{c}.s4.pos.wide', f'0-{c}.s1.pos.wide'):
            m, s, empty = signed(pid)
            cats = {'empty': 0, 'inSlab': 0, 'front': 0, 'behind': 0}
            for t in T[pick]:
                q = t.mean(0) - corner
                x, y = int((q @ U) / (eps / SS)), int(union.shape[0] - 1 - (q @ Vv) / (eps / SS))
                if not (0 <= x < union.shape[1] and 0 <= y < union.shape[0]):
                    continue
                v = s[y, x]
                cats['empty' if empty[y, x] else 'inSlab' if abs(v) <= eps else 'front' if v > eps else 'behind'] += 1
            rows.append({'pass': pid, **cats})
        out['triangleCentres'] = rows
    # 生产视角：投影并集像素内有赢家的比例（真实 MASK 占比），并集按生产相机光栅化分配三角
    pid = f'0-{c}.prod'
    m, depth, empty, _ = load(pid)
    P, Vm = (np.array(m[k], dtype='f8').reshape(4, 4).T for k in ('projection', 'view'))
    T = V[assign == c].astype('f8').reshape(-1, 3)
    clip = (P @ Vm @ np.c_[T, np.ones(len(T))].T).T
    ndc = clip[:, :2] / clip[:, 3:4]
    px = np.c_[(ndc[:, 0] + 1) / 2 * SIZE - m['roi']['x'], (1 - ndc[:, 1]) / 2 * SIZE - m['roi']['y']].reshape(-1, 3, 2)
    img = Image.new('L', (m['roi']['w'] * 4, m['roi']['h'] * 4), 0)
    draw = ImageDraw.Draw(img)
    for tri in px * 4:
        draw.polygon([tuple(map(float, p)) for p in tri], fill=255)
    prod_union = np.asarray(img).reshape(m['roi']['h'], 4, m['roi']['w'], 4).mean((1, 3)) / 255
    w = prod_union
    out['production'] = {'roi': m['roi'], 'unionPixels': float(w.sum()), 'work': m['work'], 'truncated': m['truncated'],
                         'trueMaskOccupancy': float(((~empty) * w).sum() / max(w.sum(), 1e-9)),
                         'trueMaskOccupancyFullyInside': float((~empty)[w >= .99].mean()) if (w >= .99).any() else None}
    occ = out['production']['trueMaskOccupancy']
    for key, val in list(out['passes'].items()):
        val['slabCoverageOverUnionTimesMask'] = val['slabCoverageOverUnion'] / occ if occ else None
    for sse in (4, 1):
        k = f'twoSidedSse{sse}'
        if k in out:
            out[k]['coverageOverUnionTimesMask'] = out[k]['coverageOverUnion'] / occ if occ else None
    report['cards'][f'0:{c}'] = out
(diag / 'analysis.json').write_text(json.dumps(report, indent=1), encoding='utf8')
for cid, out in report['cards'].items():
    print(cid, 'union m2', round(out['projectedUnionM2'], 3), 'trueMask', round(out['production']['trueMaskOccupancy'], 3),
          'prodTrunc', out['production']['truncated'])
    for pid, v in out['passes'].items():
        print('  ', pid, 'sse', v['sse'], 'hit', v['hitSubsamples'], 'slab', v['slabSubsamples'], 'front>e', v['frontBeyondEps'],
              'behind>e', v['behindBeyondEps'], 'cov/union', round(v['slabCoverageOverUnion'], 4),
              'cov/(union*mask)', round(v['slabCoverageOverUnionTimesMask'] or 0, 4), 'trunc', v['truncated'])
        print('      hist', v['histogramHalfEpsFrom-4eps'])
    for sse in (4, 1):
        if f'twoSidedSse{sse}' in out:
            print('   two-sided sse', sse, {k: round(x, 4) if isinstance(x, float) else x for k, x in out[f'twoSidedSse{sse}'].items()})
    if 'triangleCentres' in out:
        print('   centres', out['triangleCentres'])
