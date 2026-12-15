#!/usr/bin/env python3
"""
Perceptual scores + A/B page for a renderer comparison directory (tools/diagnostics/compare-renderers.mjs).

For every pose: engine / EEVEE / Cycles images (all through the engine's own display transform) are scored
against Cycles with NVIDIA FLIP (LDR, display-referred) and ColorVideoVDP (JOD, image mode, CUDA when available),
both under the single viewing geometry of viewing-geometry.json (lib/viewing_geometry.py; mismatch = INVALID,
exit 2). A display self-check compares the CPU engine display transform of
the engine's linear frame with the engine's real on-screen pixels (screenshot); the scores are only meaningful
when that check passes.
Writes metrics.json, per-pose FLIP heatmaps and JPEG views, and ab.html (A/B switch, wipe, zoom, heatmaps,
phenomenon scorecard kept in localStorage and exportable as JSON).

Usage: python compare-metrics.py <compare-dir> [--scorecard scorecard.json]
"""
import argparse
import json
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
import viewing_geometry as vg  # noqa: E402

VIEW = None  # (geometry, identity) after vg.require()

PHENOMENA = [
    ("soft-shadow", "软阴影 / 半影", "离遮挡物越远阴影越软；窗格光斑边缘"),
    ("contact-shadow", "接触阴影", "物体贴地处的暗线、桌腿与杯子"),
    ("color-bleed", "色溢", "红 / 绿墙把相邻白墙、天花板染色"),
    ("multi-bounce", "多次弹射", "无直射光区域（走廊、背光面）的亮度与过渡"),
    ("sky-falloff", "天光衰减", "从天井 / 窗口向室内逐渐变暗"),
    ("roughness-continuity", "粗糙度连续", "金属阶梯由镜面到磨砂无断档"),
    ("metal-reflection", "金属反射", "铬球 / 金球倒影清晰，无噪点色块"),
    ("clearcoat", "清漆", "车漆球与木地板的清漆高光层"),
    ("specular-occlusion", "镜面遮蔽", "缝隙、凹处、物体下方反射变暗"),
    ("local-lights", "局部光", "点光衰减、聚光光斑、面光灯箱照明"),
    ("emissive-lighting", "自发光照亮", "灯牌照亮周围墙面"),
    ("transparency", "透明 / 玻璃", "玻璃隔断可见、透出背后场景"),
    ("texture-detail", "纹理细节", "砖缝法线、木纹、大理石纹理与粗糙度变化"),
    ("artifacts", "无瑕疵", "无马赛克、噪点、漏光、撕裂、闪烁"),
]


def load_rgb(path):
    # cv2.imread cannot open non-ASCII Windows paths (the repo lives under "EEngine - 副本").
    if not os.path.exists(path):
        return None
    img = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return None
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def flip_ldr(ref, test):
    import flip_evaluator
    r = ref.astype(np.float32) / 255.0
    t = test.astype(np.float32) / 255.0
    params = vg.flip_parameters(VIEW[0])
    err, mean, _ = flip_evaluator.evaluate(r, t, "LDR", inputsRGB=True, applyMagma=False, computeMeanError=True, parameters=params)
    heat, _, _ = flip_evaluator.evaluate(r, t, "LDR", inputsRGB=True, applyMagma=True, computeMeanError=False, parameters=params)
    err = np.asarray(err, dtype=np.float32)
    if err.ndim == 3:
        err = err[..., 0]
    return float(mean), err, np.asarray(heat, dtype=np.float32)


_cvvdp = None


def jod(ref, test):
    global _cvvdp
    try:
        import pycvvdp
        import torch
        if _cvvdp is None:
            device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
            _cvvdp = pycvvdp.cvvdp(display_name=VIEW[0]["cvvdpDisplay"], heatmap=None, quiet=True, device=device)
        q, _ = _cvvdp.predict(test, ref, dim_order="HWC")
        return round(float(q), 3)
    except Exception as e:  # report, do not fail the whole run
        return f"error: {e}"


def write_jpg(path, rgb, q=90):
    ok, buf = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, q])
    if ok:
        buf.tofile(path)


# ---- R0-3 (refactoring plan V2 §2.9): local and pre-tonemap statistics. REPORT only by default until explicit
# thresholds (e.g. worstRoiMeanMax / hdrFlipMeanMax) are calibrated against the multi-seed floor and approved.
ROI_SIZE = 64
ROI_STRIDE = 32
EDGE_DILATE = 5
BOOT_BLOCK = 32
BOOT_N = 200
EV_RANGE = (-6, 6)
EV_MIN_PIXELS = 1000
REC709_Y = (0.2126, 0.7152, 0.0722)


def worst_rois(err, size=ROI_SIZE, stride=ROI_STRIDE, top=5):
    """Mean error of every size x size window (stride), the `top` worst non-overlapping ones."""
    h, w = err.shape
    if h < size or w < size:
        return []
    ii = cv2.integral(err.astype(np.float64))
    cand = []
    for y in range(0, h - size + 1, stride):
        for x in range(0, w - size + 1, stride):
            s = ii[y + size, x + size] - ii[y, x + size] - ii[y + size, x] + ii[y, x]
            cand.append((s / (size * size), x, y))
    cand.sort(reverse=True)
    picked = []
    for m, x, y in cand:
        if all(abs(x - px) >= size or abs(y - py) >= size for _, px, py in picked):
            picked.append((m, x, y))
        if len(picked) == top:
            break
    return [{"x": int(x), "y": int(y), "size": size, "mean": round(float(m), 4)} for m, x, y in picked]


def edge_band(ref_rgb, dilate=EDGE_DILATE):
    """Reference Canny edges dilated to a band (depth / normal / ID edges join once the compare dir exports them)."""
    e = cv2.Canny(cv2.cvtColor(ref_rgb, cv2.COLOR_RGB2GRAY), 50, 150)
    return cv2.dilate(e, np.ones((dilate, dilate), np.uint8)) > 0


def block_bootstrap(err, stat, block=BOOT_BLOCK, n=BOOT_N, seed=0):
    """95% interval of stat(err) resampling whole blocks, so spatially correlated errors are not counted as independent."""
    h, w = err.shape
    by, bx = h // block, w // block
    if by * bx < 2:
        return None
    blocks = err[:by * block, :bx * block].reshape(by, block, bx, block).swapaxes(1, 2).reshape(by * bx, block * block)
    rng = np.random.default_rng(seed)
    num_blocks = len(blocks)
    if stat is np.mean:
        # Exact identity for equal-sized blocks: mean of resampled pixels == mean of resampled block means (1024x less memory).
        block_means = blocks.mean(axis=1, dtype=np.float64)
        vals = [float(block_means[rng.integers(0, num_blocks, num_blocks)].mean()) for _ in range(n)]
    else:
        # Reuse a single scratch buffer across resamples so CUDA-heavy Windows processes do not hit commit exhaustion.
        scratch = np.empty_like(blocks)
        vals = []
        for _ in range(n):
            np.take(blocks, rng.integers(0, num_blocks, num_blocks), axis=0, out=scratch)
            vals.append(float(stat(scratch.ravel())))
    lo, hi = np.percentile(vals, [2.5, 97.5])
    return [round(float(lo), 4), round(float(hi), 4)]


def local_stats(err, ref_rgb):
    band = edge_band(ref_rgb)
    rois = worst_rois(err)
    p95 = lambda a: float(np.percentile(a, 95))
    p95_inplace = lambda a: float(np.percentile(a, 95, overwrite_input=True))
    return {
        "verdict": "REPORT",
        "flipP95": round(p95(err), 4),
        "flipP99": round(float(np.percentile(err, 99)), 4),
        "flipP999": round(float(np.percentile(err, 99.9)), 4),
        "worstRoiMean": rois[0]["mean"] if rois else None,
        "worstRois": rois,
        "edgeBand": {"fraction": round(float(band.mean()), 4),
                     "mean": round(float(err[band].mean()), 4) if band.any() else None,
                     "p95": round(p95(err[band]), 4) if band.any() else None},
        "ci95": {"mean": block_bootstrap(err, np.mean), "p95": block_bootstrap(err, p95_inplace)},
        "noiseFloor": "PENDING: needs a second-seed reference (oracles t1-seed-noise.mjs)",
    }


def luminance709(lin):
    return lin[..., 0] * REC709_Y[0] + lin[..., 1] * REC709_Y[1] + lin[..., 2] * REC709_Y[2]


def ev_band_bias(eng_lin, ref_lin, ev_range=EV_RANGE, min_pixels=EV_MIN_PIXELS):
    """Signed luminance bias sum(E-C)/sum(C) per EV band of the reference relative to its median (dark-region masking)."""
    ye, yc = luminance709(eng_lin), luminance709(ref_lin)
    pos = yc > 0
    if not pos.any():
        return []
    med = float(np.median(yc[pos]))
    ev = np.floor(np.log2(np.maximum(yc, 1e-30) / med))
    out = []
    for k in range(ev_range[0], ev_range[1] + 1):
        m = pos & (ev == k) if ev_range[0] < k < ev_range[1] else pos & ((ev <= k) if k == ev_range[0] else (ev >= k))
        n = int(m.sum())
        if n < min_pixels:
            continue
        out.append({"ev": k, "pixels": n, "signedBias": round(float((ye[m] - yc[m]).sum() / yc[m].sum()), 4)})
    return out


def load_f32(path, shape):
    if not os.path.exists(path):
        return None
    a = np.fromfile(path, dtype=np.float32)
    h, w = shape
    return a.reshape(h, w, 3) if a.size == h * w * 3 else None


def pu21_psnr(eng_lin, ref_lin, peak_nits):
    from pycvvdp.utils import PU
    pu = PU()
    e = pu.encode(np.clip(luminance709(eng_lin) * peak_nits, pu.L_min, pu.L_max))
    c = pu.encode(np.clip(luminance709(ref_lin) * peak_nits, pu.L_min, pu.L_max))
    mse = float(np.mean((np.asarray(e) - np.asarray(c)) ** 2))
    return round(20 * np.log10(pu.peak) - 10 * np.log10(max(mse, 1e-12)), 3)


def hdr_stats(d, shape):
    """Pre-tonemap statistics on the exposed linear frames (engine.f32 / cycles.f32, same space as the display input)."""
    e, c = load_f32(os.path.join(d, "engine.f32"), shape), load_f32(os.path.join(d, "cycles.f32"), shape)
    if e is None or c is None:
        return None
    try:
        with open(os.path.join(d, "display.json"), encoding="utf-8") as f:
            exposure = float(json.load(f)["exposure"])
    except (OSError, ValueError, KeyError, TypeError):
        return {"verdict": "INVALID", "reason": "display.json lacks the frame exposure"}
    nonfinite = int((~np.isfinite(e)).sum() + (~np.isfinite(c)).sum())  # counted before sanitizing
    e = np.clip(np.nan_to_num(e * exposure, nan=0.0, posinf=0.0, neginf=0.0), 0, None)
    c = np.clip(np.nan_to_num(c * exposure, nan=0.0, posinf=0.0, neginf=0.0), 0, None)
    import flip_evaluator
    herr, hmean, _ = flip_evaluator.evaluate(c, e, "HDR", inputsRGB=False, applyMagma=False, computeMeanError=True,
                                             parameters=vg.flip_parameters(VIEW[0]))
    herr = np.asarray(herr, dtype=np.float32)
    if herr.ndim == 3:
        herr = herr[..., 0]
    yc = luminance709(c)
    hi = yc > 8 * float(np.median(yc[yc > 0])) if (yc > 0).any() else np.zeros_like(yc, bool)
    return {
        "verdict": "REPORT",
        "nonFinite": nonfinite,
        "hdrFlipMean": round(float(hmean), 4),
        "hdrFlipMedian": round(float(np.median(herr)), 4),
        "hdrFlipP95": round(float(np.percentile(herr, 95)), 4),
        "highlight": {"fraction": round(float(hi.mean()), 4),
                      "hdrFlipP95": round(float(np.percentile(herr[hi], 95)), 4) if hi.any() else None},
        "pu21PsnrDb": pu21_psnr(e, c, VIEW[0]["peakNits"]),
        "evBands": ev_band_bias(e, c),
    }


def pose_metrics(d, pose_summary=None):
    eng, cyc, eev = (load_rgb(os.path.join(d, f"{k}.png")) for k in ("engine", "cycles", "eevee"))
    if eng is None or cyc is None:
        return None
    out = {}
    shot = load_rgb(os.path.join(d, "engine_display.png"))
    lin = load_rgb(os.path.join(d, "engine_linear.png"))
    if lin is None:  # pre-2026-12-10 layout: engine.png was the CPU display of linear_hdr
        lin = eng
    if shot is not None and lin is not None and shot.shape == lin.shape:
        # Self-check of the CPU engine display transform (used for Cycles / EEVEE) against the real on-screen
        # pixels. Under M0 G-6 (`hdrChannel == "post_translucency_hdr"`), `engine_linear.png` already includes
        # Post-TSR Separate Translucency so ALL pixels (including transparent glass) are checked with 0% exclusion!
        keep = np.ones(shot.shape[:2], dtype=bool)
        is_post_trans = isinstance(pose_summary, dict) and pose_summary.get("hdrChannel") == "post_translucency_hdr"
        mk = None if is_post_trans else load_rgb(os.path.join(d, "transparent_mask.png"))
        if mk is not None:
            keep = cv2.dilate((mk[..., 0] > 127).astype(np.uint8), np.ones((7, 7), np.uint8)) == 0
        diff = np.abs(shot.astype(np.int16) - lin.astype(np.int16)).max(axis=2)
        m, err, _ = flip_ldr(shot, lin)
        dk, ek = diff[keep], err[keep]
        out["displaySelfCheck"] = {
            "hdrChannel": pose_summary.get("hdrChannel", "linear_hdr") if isinstance(pose_summary, dict) else "linear_hdr",
            "meanAbsDiff255": round(float(dk.mean()), 3),
            "p99AbsDiff255": float(np.percentile(dk, 99)),
            "flip": round(float(ek.mean()), 4),
            "excludedTransparentFraction": round(float(1 - keep.mean()), 4),
            "pass": bool(ek.mean() < 0.02 and np.percentile(dk, 99) <= 6),
        }
    for name, img in (("engine", eng), ("eevee", eev)):
        if img is None:
            continue
        m, err, heat = flip_ldr(cyc, img)
        out[name] = {
            "flipMean": round(m, 4),
            "flipMedian": round(float(np.median(err)), 4),
            "flipP95": round(float(np.percentile(err, 95)), 4),
            "pixelsBelow0_1": round(float((err < 0.1).mean()), 4),
            "jod": jod(cyc, img),
        }
        if name == "engine":
            out[name]["local"] = local_stats(err, cyc)
            hdr = hdr_stats(d, eng.shape[:2])
            if hdr is not None:
                out[name]["hdr"] = hdr
        write_jpg(os.path.join(d, f"flip_{name}.jpg"), np.clip(heat * 255, 0, 255).astype(np.uint8))
    pair = np.full((540 + 28, 960 * 2 + 8, 3), 20, np.uint8)
    for k, img in enumerate((eng, cyc)):
        pair[28:, k * 968:k * 968 + 960] = cv2.resize(img, (960, 540), interpolation=cv2.INTER_AREA)
        cv2.putText(pair, ("EEngine", "Cycles")[k], (k * 968 + 8, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (235, 235, 235), 1, cv2.LINE_AA)
    write_jpg(os.path.join(d, "ab_pair.jpg"), pair, 88)
    if eev is not None:
        tri = np.full((540, 960 * 3 + 12, 3), 255, np.uint8)
        for k, img in enumerate((eng, eev, cyc)):
            tri[:, k * 966:k * 966 + 960] = cv2.resize(img, (960, 540), interpolation=cv2.INTER_AREA)
        write_jpg(os.path.join(d, "triptych.jpg"), tri, 88)
    for k, img in (("engine", eng), ("eevee", eev), ("cycles", cyc), ("engine_display", shot)):
        if img is not None:
            write_jpg(os.path.join(d, f"{k}.jpg"), img)
    g = load_rgb(os.path.join(d, "cycles_glass.png"))
    if g is not None:
        write_jpg(os.path.join(d, "cycles_glass.jpg"), g)
    return out


PAGE = r"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>引擎 vs Cycles · A/B</title>
<style>
:root{color-scheme:dark}body{margin:0;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;background:#111;color:#ddd}
header{display:flex;gap:8px;align-items:center;padding:8px 12px;background:#1b1b1b;flex-wrap:wrap;position:sticky;top:0;z-index:5}
button{background:#2a2a2a;color:#ddd;border:1px solid #444;border-radius:4px;padding:4px 10px;cursor:pointer}
button.on{background:#3d6cff;border-color:#3d6cff;color:#fff}
#stage{position:relative;overflow:hidden;height:calc(100vh - 230px);background:#000;cursor:grab}
#stage img{position:absolute;left:0;top:0;transform-origin:0 0;image-rendering:auto;user-select:none;-webkit-user-drag:none}
#b{clip-path:inset(0 0 0 50%)}#line{position:absolute;top:0;bottom:0;width:2px;background:#fff8;pointer-events:none}
.lbl{position:absolute;top:8px;padding:2px 8px;background:#000a;border-radius:3px;pointer-events:none;font-weight:600}
#metrics{padding:8px 12px;display:flex;gap:24px;flex-wrap:wrap}table{border-collapse:collapse}td,th{border:1px solid #333;padding:3px 8px;text-align:left}
.ok{color:#6c6}.bad{color:#f66}.mid{color:#fc6}#card{padding:8px 12px 40px}select{background:#222;color:#ddd;border:1px solid #444}
small{color:#999}
</style></head><body>
<header><b>姿态</b><span id="poses"></span><span style="width:16px"></span><b>A</b><span id="ma"></span><b>B</b><span id="mb"></span>
<button id="wipe">分割滑块</button><button id="fit">适配</button><small>空格 A/B 互换 · 1–6 切换 B · 滚轮缩放 · 拖动平移</small></header>
<div id="stage"><img id="a"><img id="b"><div id="line"></div><div class="lbl" id="la" style="left:8px"></div><div class="lbl" id="lb" style="right:8px"></div></div>
<div id="metrics"></div><div id="card"></div>
<script>
const DATA=__DATA__;const PH=__PH__;
const VIEWS=[["engine","引擎"],["cycles","Cycles"],["eevee","EEVEE"],["cycles_glass","Cycles 物理玻璃"],["flip_engine","FLIP 引擎↔Cycles"],["flip_eevee","FLIP EEVEE↔Cycles"],["engine_display","引擎屏幕截图"]];
let pose=DATA.poses[0].id,A="engine",B="cycles",wipe=true,split=.5,z=1,ox=0,oy=0;
const $=s=>document.querySelector(s),stage=$("#stage"),ia=$("#a"),ib=$("#b");
function btns(el,list,cur,fn){el.innerHTML="";for(const[k,n]of list){const b=document.createElement("button");b.textContent=n;if(k===cur)b.className="on";b.onclick=()=>fn(k);el.appendChild(b)}}
function draw(){btns($("#poses"),DATA.poses.map(p=>[p.id,p.label||p.id]),pose,k=>{pose=k;draw()});btns($("#ma"),VIEWS,A,k=>{A=k;draw()});btns($("#mb"),VIEWS,B,k=>{B=k;draw()});
ia.src=`${pose}/${A}.jpg`;ib.src=`${pose}/${B}.jpg`;$("#la").textContent="A · "+VIEWS.find(v=>v[0]===A)[1];$("#lb").textContent="B · "+VIEWS.find(v=>v[0]===B)[1];$("#wipe").className=wipe?"on":"";xf();metrics();card()}
function xf(){for(const i of[ia,ib])i.style.transform=`translate(${ox}px,${oy}px) scale(${z})`;const w=stage.clientWidth;ib.style.clipPath=wipe?`inset(0 0 0 ${split*100}%)`:"none";ib.style.opacity=wipe?1:1;$("#line").style.display=wipe?"block":"none";$("#line").style.left=(split*w)+"px"}
function fit(){const w=stage.clientWidth,h=stage.clientHeight;z=Math.min(w/1920,h/1080);ox=(w-1920*z)/2;oy=(h-1080*z)/2;xf()}
stage.addEventListener("wheel",e=>{e.preventDefault();const r=stage.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top,k=e.deltaY<0?1.15:1/1.15;ox=mx-(mx-ox)*k;oy=my-(my-oy)*k;z*=k;xf()},{passive:false});
let drag=null;stage.addEventListener("mousedown",e=>{drag=[e.clientX,e.clientY,ox,oy,e.shiftKey]});addEventListener("mouseup",()=>drag=null);
addEventListener("mousemove",e=>{const r=stage.getBoundingClientRect();if(drag){ox=drag[2]+e.clientX-drag[0];oy=drag[3]+e.clientY-drag[1];xf()}else if(wipe&&e.altKey){split=Math.min(1,Math.max(0,(e.clientX-r.left)/r.width));xf()}});
stage.addEventListener("dblclick",e=>{const r=stage.getBoundingClientRect();split=(e.clientX-r.left)/r.width;xf()});
addEventListener("keydown",e=>{if(e.target.tagName==="SELECT"||e.target.tagName==="TEXTAREA")return;if(e.code==="Space"){e.preventDefault();[A,B]=[B,A];draw()}const n=+e.key;if(n>=1&&n<=VIEWS.length){B=VIEWS[n-1][0];draw()}});
$("#wipe").onclick=()=>{wipe=!wipe;draw()};$("#fit").onclick=fit;addEventListener("resize",fit);
const cls=(v,good,bad,lower=true)=>typeof v!=="number"?"":(lower?(v<=good?"ok":v>=bad?"bad":"mid"):(v>=good?"ok":v<=bad?"bad":"mid"));
function metrics(){const p=DATA.poses.find(p=>p.id===pose),m=p.metrics||{},th=DATA.thresholds||{jodMin:9.5,flipMeanMax:.05,flipMedianMax:.05,flipBelow01Min:.9};
const medCap=th.flipMedianMax??th.flipMeanMax;
const e=m.engine||{},s=m.displaySelfCheck,gateOk=typeof e.jod==="number"&&e.jod>=th.jodMin&&typeof e.flipMean==="number"&&e.flipMean<=th.flipMeanMax&&(e.flipMedian===undefined||e.flipMedian<=medCap)&&typeof e.pixelsBelow0_1==="number"&&e.pixelsBelow0_1>=th.flipBelow01Min&&s?.pass===true;
const conv=p.convergence;
const row=(n,x)=>x?`<tr><td>${n}</td><td class="${cls(x.flipMean,th.flipMeanMax,th.flipMeanMax*2.5)}">${x.flipMean}</td><td class="${cls(x.flipMedian,medCap,medCap*2.5)}">${x.flipMedian??""}</td><td>${x.flipP95}</td><td class="${cls(x.pixelsBelow0_1,th.flipBelow01Min,Math.max(0,th.flipBelow01Min-.15),false)}">${(x.pixelsBelow0_1*100).toFixed(1)}%</td><td class="${cls(x.jod,th.jodMin,th.jodMin-1.5,false)}">${x.jod}</td><td>${x.meanLumRatioToCycles??""}</td></tr>`:"";
$("#metrics").innerHTML=`<table><tr><th>对 Cycles（门禁：JOD≥${th.jodMin} · FLIP均值/中位≤${th.flipMeanMax}/${medCap} · &lt;0.1≥${(th.flipBelow01Min*100).toFixed(0)}%）</th><th>FLIP 均值↓</th><th>FLIP 中位↓</th><th>FLIP P95↓</th><th>FLIP&lt;0.1 像素↑</th><th>JOD↑ (10=无差别)</th><th>平均亮度比</th></tr>${row("引擎",m.engine&&{...m.engine,meanLumRatioToCycles:p.lum?.engine})}${row("EEVEE",m.eevee&&{...m.eevee,meanLumRatioToCycles:p.lum?.eevee})}</table>
<div>门禁判定：<span class="${gateOk?"ok":"bad"}">${gateOk?"通过（达标 ≥95% 光追对标线）":"未通过"}</span>${conv?` · 收敛漂移 drift <span class="${conv.converged?"ok":"mid"}">${conv.drift}</span> (${conv.settleFrames}f)` : ""} · 显示变换自检：${s?`<span class="${s.pass?"ok":"bad"}">${s.pass?"通过":"未通过"}</span> FLIP ${s.flip} · 平均差 ${s.meanAbsDiff255}/255 · P99 ${s.p99AbsDiff255}/255`:"无截图"}<br><small>${p.display?`曝光 ${p.display.exposure} · tonemap ${p.display.toneMapping} · RCAS ${p.display.rcasStrength} · 未实现：${(p.display.unsupported||[]).join("、")||"无"}`:""}</small><br><small>${(p.warnings||[]).join("<br>")}</small></div>`}
const KEY="parity-scorecard:"+DATA.id;function load(){try{return JSON.parse(localStorage.getItem(KEY))||DATA.scorecard||{}}catch{return DATA.scorecard||{}}}
function card(){const sc=load(),cur=sc[pose]||{};let h=`<h3>现象打分卡 · ${pose}</h3><table><tr><th>现象</th><th>看什么</th><th>判定</th><th>备注</th></tr>`;
for(const[k,n,d]of PH){const v=cur[k]||{};h+=`<tr><td>${n}</td><td><small>${d}</small></td><td><select data-k="${k}">${["","到位","接近","差距大","不适用"].map(o=>`<option ${o===(v.s||"")?"selected":""}>${o}</option>`).join("")}</select></td><td><textarea data-n="${k}" rows="1" cols="60">${v.n||""}</textarea></td></tr>`}
h+=`</table><p><button id="exp">导出打分卡 JSON</button> <small>判定保存在浏览器本地；首次打开时预填的是工具 / 助手的初判，以你的判定为准。</small></p>`;$("#card").innerHTML=h;
for(const el of document.querySelectorAll("[data-k],[data-n]"))el.onchange=()=>{const sc=load();sc[pose]=sc[pose]||{};const k=el.dataset.k||el.dataset.n;sc[pose][k]=sc[pose][k]||{};if(el.dataset.k)sc[pose][k].s=el.value;else sc[pose][k].n=el.value;localStorage.setItem(KEY,JSON.stringify(sc))};
$("#exp").onclick=()=>{const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify(load(),null,2)],{type:"application/json"}));a.download=`scorecard-${DATA.id}.json`;a.click()}}
ia.onload=()=>{if(!window._fitted){window._fitted=1;fit()}};draw();
</script></body></html>"""


DEFAULT_PARITY_THRESHOLDS = {
    "jodMin": 9.5,
    "flipMeanMax": 0.05,
    "flipMedianMax": 0.05,
    "flipBelow01Min": 0.9,
    "scorecardAllPass": True,
}


def collect_poses(summary, root, metrics_fn, labels):
    """Score every pose of summary.json. A pose that failed to render or lacks engine / Cycles images is kept in
    `invalid` with its reason instead of being skipped, so parity.mjs can judge it against the requested set
    (refactoring plan V2 §2.6, A1)."""
    poses, invalid = [], []
    for entry in summary.get("poses", []):
        pid = entry.get("id")
        if "error" in entry:
            invalid.append({"id": pid, "reason": f"render failed: {entry['error']}"})
            continue
        try:
            m = metrics_fn(os.path.join(root, pid), entry)
        except TypeError:
            m = metrics_fn(os.path.join(root, pid))
        if m is None:
            invalid.append({"id": pid, "reason": "engine.png or cycles.png missing or unreadable"})
            continue
        poses.append({
            "id": pid,
            "label": labels.get(pid, pid),
            "metrics": m,
            "cycles": entry.get("cycles"),
            "lum": {"engine": entry.get("engine", {}).get("meanLumRatioToCycles"), "eevee": entry.get("eevee", {}).get("meanLumRatioToCycles")},
            "display": entry.get("display"),
            "convergence": entry.get("convergence"),
            "warnings": entry.get("warnings", []),
        })
    return poses, invalid


def main():
    global VIEW
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("--scorecard", default="")
    ap.add_argument("--thresholds", default="")
    a = ap.parse_args()
    VIEW = vg.require()
    root = os.path.abspath(a.dir)
    thresholds = dict(DEFAULT_PARITY_THRESHOLDS)
    if a.thresholds and os.path.exists(a.thresholds):
        with open(a.thresholds, encoding="utf-8") as f:
            raw_th = json.load(f)
            if isinstance(raw_th.get("parity"), dict):
                thresholds.update(raw_th["parity"])
    with open(os.path.join(root, "summary.json"), encoding="utf-8") as f:
        summary = json.load(f)
    labels = summary.get("labels", {})
    poses, invalid = collect_poses(summary, root, pose_metrics, labels)
    for p in poses:
        print(json.dumps({"pose": p["id"], **p["metrics"]}, ensure_ascii=False), flush=True)
    for p in invalid:
        print(json.dumps({"pose": p["id"], "invalid": p["reason"]}, ensure_ascii=False), flush=True)
    scorecard = {}
    if a.scorecard and os.path.exists(a.scorecard):
        with open(a.scorecard, encoding="utf-8") as f:
            scorecard = json.load(f)
    data = {
        "id": os.path.basename(root),
        "thresholds": thresholds,
        "viewingGeometry": VIEW[1],
        "requested": summary.get("requested"),
        "poses": poses,
        "invalid": invalid,
        "scorecard": scorecard,
    }
    with open(os.path.join(root, "metrics.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    html = PAGE.replace("__DATA__", json.dumps(data, ensure_ascii=False)).replace("__PH__", json.dumps(PHENOMENA, ensure_ascii=False))
    with open(os.path.join(root, "ab.html"), "w", encoding="utf-8") as f:
        f.write(html)
    print(json.dumps({"stage": "done", "page": os.path.join(root, "ab.html"), "invalid": len(invalid)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
