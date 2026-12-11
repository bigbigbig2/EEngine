"""
Component ledger analysis (see component-ledger.mjs for the term definitions).

  python component-ledger.py <ledger-dir>

Per pose: engine and Cycles radiance per term, closure checks, per-object breakdown, and each term's share of the
total error. Writes <pose>/ledger.json, <pose>/terms.jpg, ledger.json and report.html in <ledger-dir>.
All statistics are on luminance (Rec.709) over opaque geometry pixels; alpha-blended meshes and sky are excluded.
"""
import html
import json
import os
import sys

import cv2
import numpy as np

TERMS = ["sun", "local", "diffInd", "specInd", "emit"]
LABEL = {
    "sun": "太阳直接光", "local": "局部光直接光", "diffInd": "间接漫反射（天空+反弹）",
    "specInd": "间接镜面（天空+反射）", "emit": "自发光", "total": "合计",
}
W709 = np.array([0.2126, 0.7152, 0.0722], np.float32)


def f32(path, shape):
    a = np.fromfile(path, dtype="<f4")
    return a.reshape(shape)


def cycles_terms(t1_dir, h, w):
    meta = json.load(open(os.path.join(t1_dir, "meta.json"), encoding="utf-8"))
    def plane(group, key, folder=t1_dir, planes=None):
        p = (planes or meta["planes"][group])[key]
        return f32(os.path.join(folder, p["file"]), (h, w, p["components"]))
    m = lambda k: plane("main", k)
    s = lambda k: plane("sun", k)
    comp = os.path.join(t1_dir, "components")
    lm = json.load(open(os.path.join(comp, "local.meta.json"), encoding="utf-8"))
    l = lambda k: plane(None, k, comp, lm["planes"])
    sunD, sunG = s("diffDir") * s("diffCol"), s("glossDir") * s("glossCol")
    locD, locG = l("diffDir") * l("diffCol"), l("glossDir") * l("glossCol")
    mainD, mainG = m("diffDir") * m("diffCol"), m("glossDir") * m("glossCol")
    resD, resG = mainD - sunD - locD, mainG - sunG - locG
    terms = {
        "sun": sunD + sunG,
        "local": locD + locG,
        "diffInd": m("diffInd") * m("diffCol") + resD,
        "specInd": m("glossInd") * m("glossCol") + resG,
        "emit": m("emit"),
        "total": m("combined"),
        # Not a term: Cycles diffuse colour pass = closure weight (Principled base colour x layering under the
        # specular layer, which falls at grazing). Used by the symmetric GI irradiance ratio (gi_split).
        "diffColor": m("diffCol"),
    }
    extra = {
        "sunDiffuse": sunD, "sunSpecular": sunG, "localDiffuse": locD, "localSpecular": locG,
        "diffEnvDirect": resD, "diffMultiBounce": m("diffInd") * m("diffCol"),
        "specEnvDirect": resG, "specMultiBounce": m("glossInd") * m("glossCol"),
    }
    return terms, extra, {"samples": meta.get("samples"), "sunSamples": meta.get("sunSamples"), "localSamples": lm.get("samples"), "denoise": meta.get("denoise")}


def engine_terms(d, h, w):
    """Per-pixel engine terms written by component-ledger.mjs from one full-lighting frame (term_* channels)."""
    e = lambda k: f32(os.path.join(d, f"engine.{k}.f32"), (h, w, 3))
    terms = {t: e(t) for t in TERMS}
    terms["total"] = e("all")
    attributed = np.fromfile(os.path.join(d, "engine.attributed.u8"), dtype=np.uint8).reshape(h, w) > 0
    return terms, attributed


def gi_split(d, h, w, E, C, valid):
    """diffInd = (GI input) x (composition multipliers). GI input = screen-probe GI irradiance/pi x albedo, before
    AO / material occlusion / IBL energy terms. Returns ratios vs Cycles diffInd over non-metal valid pixels.
    Also returns gi x Cycles diffCol: the SAME colour / layering weight as Cycles' diffInd x diffCol, so its ratio
    compares irradiance only (M1 2026-12-11: gi x engine albedo omits the view-dependent 1 - E_spec(n.v) that both
    the engine composition and Cycles apply, which biased the old ratio high at grazing views)."""
    gp = os.path.join(d, "engine.giIrr.f32")
    if not os.path.exists(gp):
        return None, None, None
    gm = json.load(open(os.path.join(d, "engine.giIrr.json"), encoding="utf-8"))
    gi = np.fromfile(gp, dtype="<f4").reshape(gm["height"], gm["width"], 3)
    gi = cv2.resize(gi, (w, h), interpolation=cv2.INTER_LINEAR)
    alb = np.fromfile(os.path.join(d, "engine.albedo.f32"), dtype="<f4").reshape(h, w, 3)
    raw = gi * alb
    m = valid & (lum(alb) > 0.02)
    return raw, m, gi * C["diffColor"]


def lum(a):
    return a @ W709


def tonemap(rgb, exposure):
    x = np.maximum(rgb, 0) * exposure
    return (np.power(x / (1 + x), 1 / 2.2) * 255).clip(0, 255).astype(np.uint8)


def ratio_map(e, c, valid, total_c):
    """log2(E/C) of luminance, blurred, masked; pixels where the term is < 1% of the local total are grey."""
    k = (0, 0)
    le, lc, lt = (cv2.GaussianBlur(lum(x) * valid, k, 5) for x in (e, c, total_c))
    vb = cv2.GaussianBlur(valid.astype(np.float32), k, 5)
    ok = (vb > 0.5) & (lc > 0.01 * np.maximum(lt, 1e-9)) & (lc > 1e-7)
    r = np.where(ok, np.log2(np.maximum(le, 1e-9) / np.maximum(lc, 1e-9)), 0).clip(-2, 2)
    t = (r + 2) / 4  # 0 blue (engine 4x darker) .. 0.5 white .. 1 red (engine 4x brighter)
    out = np.empty(r.shape + (3,), np.float32)
    lo = t < 0.5
    out[..., 0] = np.where(lo, t * 2, 1.0)
    out[..., 1] = np.where(lo, t * 2, 2 - t * 2)
    out[..., 2] = np.where(lo, 1.0, 2 - t * 2)
    out[~ok] = 0.35
    return (out * 255).astype(np.uint8)


def label(img, text):
    img = img.copy()
    cv2.rectangle(img, (0, 0), (img.shape[1], 22), (20, 20, 20), -1)
    cv2.putText(img, text, (6, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (235, 235, 235), 1, cv2.LINE_AA)
    return img


def analyse(pose_dir):
    pose = json.load(open(os.path.join(pose_dir, "pose.json"), encoding="utf-8"))
    h, w = pose["height"], pose["width"]
    objects = json.load(open(os.path.join(pose_dir, "objects.json"), encoding="utf-8"))
    oid = np.fromfile(os.path.join(pose_dir, "objects.u16"), dtype="<u2").reshape(h, w)
    depth = f32(os.path.join(pose_dir, "depth.f32"), (h, w))
    transparent = np.array([o["transparencyMode"] == 2 for o in objects] + [True])
    valid = (oid != 0xFFFF) & np.isfinite(depth) & (depth > 0)
    valid &= ~transparent[np.minimum(oid, len(objects))]
    # Silhouettes: 1 px CPU raster vs renderer coverage differ; drop object edges from statistics.
    edges = cv2.dilate((cv2.Laplacian(oid.astype(np.float32), cv2.CV_32F) != 0).astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    valid &= ~edges
    E, attributed = engine_terms(pose_dir, h, w)
    candidates = int(valid.sum())
    valid &= attributed
    attributed_share = float(valid.sum()) / max(candidates, 1)
    C, CX, cinfo = cycles_terms(pose["t1"], h, w)
    giRaw, giMask, giSym = gi_split(pose_dir, h, w, E, C, valid)
    n = int(valid.sum())
    mean = lambda a, m=valid: float(lum(a)[m].mean()) if m.any() else 0.0
    ct = mean(C["total"])
    rows = {}
    for t in TERMS + ["total"]:
        me, mc = mean(E[t]), mean(C[t])
        err = lum(E[t]) - lum(C[t])
        rows[t] = {
            "engine": me, "cycles": mc, "ratio": (me / mc) if mc > 1e-9 else None,
            "shareOfCyclesTotal": mc / ct if ct > 0 else None,
            "signedErrorShare": float(err[valid].mean()) / ct if ct > 0 else None,  # (E - C) / C_total
            "absErrorShare": float(np.abs(err)[valid].mean()) / ct if ct > 0 else None,  # |E - C| / C_total
        }
    closure = {
        "engine": sum(mean(E[t]) for t in TERMS) / max(mean(E["total"]), 1e-9),
        "cycles": sum(mean(C[t]) for t in TERMS) / max(ct, 1e-9),
    }
    cyclesSplit = {k: mean(v) / ct for k, v in CX.items()}
    giSplit = None
    if giRaw is not None and giMask.any():
        er, ed, cd = mean(giRaw, giMask), mean(E["diffInd"], giMask), mean(C["diffInd"], giMask)
        es = mean(giSym, giMask)
        giSplit = {"giInputOverCycles": er / cd if cd > 1e-9 else None, "compositionFactor": ed / er if er > 1e-9 else None,
                   "diffIndOverCycles": ed / cd if cd > 1e-9 else None, "pixelShare": float(giMask.sum()) / max(n, 1),
                   "giIrradianceOverCycles": es / cd if cd > 1e-9 else None,
                   "cyclesColorOverAlbedo": es / er if er > 1e-9 else None}
    per_object = []
    for i, o in enumerate(objects):
        m = valid & (oid == i)
        frac = m.sum() / max(n, 1)
        if frac < 0.004:
            continue
        rec = {"name": o["name"], "material": o["material"], "pixelShare": float(frac), "terms": {}}
        cto = mean(C["total"], m)
        for t in TERMS + ["total"]:
            me, mc = mean(E[t], m), mean(C[t], m)
            rec["terms"][t] = {"engine": me, "cycles": mc, "ratio": (me / mc) if mc > 1e-9 else None,
                               "share": mc / cto if cto > 0 else None}
        rec["errorShareOfView"] = float((lum(E["total"]) - lum(C["total"]))[m].sum()) / max(float(lum(C["total"])[valid].sum()), 1e-9)
        if giRaw is not None:
            mg = m & giMask
            if mg.sum() > 0.5 * m.sum():
                er, ed, cd = mean(giRaw, mg), mean(E["diffInd"], mg), mean(C["diffInd"], mg)
                es = mean(giSym, mg)
                rec["giSplit"] = {"giInput": er / cd if cd > 1e-9 else None, "composition": ed / er if er > 1e-9 else None,
                                  "giIrradiance": es / cd if cd > 1e-9 else None}
        per_object.append(rec)
    per_object.sort(key=lambda r: abs(r["errorShareOfView"]), reverse=True)

    # Image grid: one row per term (engine | Cycles | log2 ratio), shared exposure from the Cycles total.
    lt = lum(C["total"])[valid]
    exposure = 0.18 / max(float(np.median(lt)) if lt.size else 1.0, 1e-6)
    tw, th = 640, 360
    rows_img = []
    for t in TERMS + ["total"]:
        if rows[t]["cycles"] < 1e-4 * ct and rows[t]["engine"] < 1e-4 * ct:
            continue
        cells = [
            label(cv2.resize(tonemap(E[t], exposure), (tw, th), interpolation=cv2.INTER_AREA), f"EEngine  {t}"),
            label(cv2.resize(tonemap(C[t], exposure), (tw, th), interpolation=cv2.INTER_AREA), f"Cycles  {t}"),
            label(cv2.resize(ratio_map(E[t], C[t], valid, C["total"]), (tw, th), interpolation=cv2.INTER_AREA),
                  f"log2 E/C  {t}  (blue darker, red brighter, +-2)"),
        ]
        rows_img.append(np.concatenate([np.pad(c, ((0, 4), (0, 4), (0, 0))) for c in cells], axis=1))
    grid = np.concatenate(rows_img, axis=0)
    ok, buf = cv2.imencode(".jpg", cv2.cvtColor(grid, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 86])
    buf.tofile(os.path.join(pose_dir, "terms.jpg"))  # cv2.imwrite cannot write non-ASCII paths on Windows
    summary_path = os.path.join(pose_dir, "engine.summary.json")
    drift = json.load(open(summary_path, encoding="utf-8")).get("drift") if os.path.exists(summary_path) else None
    out = {"pose": pose["id"], "pixels": n, "attributedShare": attributed_share, "engineDrift": drift, "exposure": exposure, "giSplit": giSplit,
           "cyclesSamples": cinfo, "terms": rows, "closure": closure, "cyclesSplit": cyclesSplit, "objects": per_object[:14]}
    json.dump(out, open(os.path.join(pose_dir, "ledger.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    return out


def pct(x):
    return "–" if x is None else f"{x * 100:+.1f}%"


def fmt_ratio(x):
    return "–" if x is None else f"{x:.2f}"


def report(root, results):
    rows = []
    for r in results:
        cells = "".join(
            f"<td>{fmt_ratio(r['terms'][t]['ratio'])}<br><small>{pct(r['terms'][t]['shareOfCyclesTotal']).lstrip('+')} | {pct(r['terms'][t]['signedErrorShare'])}</small></td>"
            for t in TERMS + ["total"])
        drift = "–" if r["engineDrift"] is None else f"{r['engineDrift']:.3f}"
        rows.append(f"<tr><th>{r['pose']}</th>{cells}<td>{r['closure']['engine']:.3f} / {r['closure']['cycles']:.3f}</td><td>{drift}</td></tr>")
    head = "".join(f"<th>{LABEL[t]}</th>" for t in TERMS + ["total"])
    sections = []
    for r in results:
        objs = "".join(
            "<tr><td>{}</td><td>{}</td><td>{:.1f}%</td><td>{}</td>{}</tr>".format(
                html.escape(o["name"]), html.escape(o["material"]), o["pixelShare"] * 100, pct(o["errorShareOfView"]),
                "".join(f"<td>{fmt_ratio(o['terms'][t]['ratio'])}<br><small>{pct(o['terms'][t]['share']).lstrip('+')}</small></td>" for t in TERMS + ["total"]))
            for o in r["objects"])
        split = ", ".join(f"{k} {v * 100:.1f}%" for k, v in r["cyclesSplit"].items())
        sections.append(f"""<h2>{r['pose']}</h2>
<p>Cycles 细分（占 Cycles 合计）：{split}</p>
<table><tr><th>物体</th><th>材质</th><th>像素</th><th>误差占全图</th>{head}</tr>{objs}</table>
<img src="{r['pose']}/terms.jpg" style="max-width:100%">""")
    doc = f"""<!doctype html><meta charset="utf-8"><title>分量对账</title>
<style>body{{font:13px system-ui;margin:16px;background:#111;color:#ddd}}table{{border-collapse:collapse;margin:8px 0}}
td,th{{border:1px solid #444;padding:3px 6px;text-align:right}}th{{background:#222}}small{{color:#999}}</style>
<h1>分量对账：EEngine / Cycles</h1>
<p>每格：引擎/Cycles 亮度比；小字：该项占 Cycles 合计的比例 | 该项带符号误差占 Cycles 合计（负 = 引擎偏暗）。引擎分项来自同一帧全光照的逐像素分项输出（不切诊断模式），每机位新页面冷启动。闭合：各项之和 / 合计（引擎 / Cycles）；引擎漂移：抓取帧 / 240 帧前的画面平均亮度，偏离 1 说明 GI 仍未收敛。</p>
<table><tr><th>机位</th>{head}<th>闭合 E / C</th><th>引擎漂移</th></tr>{''.join(rows)}</table>
{''.join(sections)}"""
    open(os.path.join(root, "report.html"), "w", encoding="utf-8").write(doc)


def main():
    root = sys.argv[1]
    results = []
    for name in sorted(os.listdir(root)):
        d = os.path.join(root, name)
        if os.path.isdir(d) and os.path.exists(os.path.join(d, "pose.json")):
            r = analyse(d)
            results.append(r)
            print(json.dumps({"pose": r["pose"], "closure": r["closure"], "drift": r["engineDrift"], "giSplit": r["giSplit"],
                              "ratio": {t: r["terms"][t]["ratio"] for t in TERMS + ["total"]},
                              "share": {t: r["terms"][t]["shareOfCyclesTotal"] for t in TERMS},
                              "errShare": {t: r["terms"][t]["signedErrorShare"] for t in TERMS + ["total"]}}, ensure_ascii=False))
    json.dump(results, open(os.path.join(root, "ledger.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    report(root, results)


if __name__ == "__main__":
    main()
