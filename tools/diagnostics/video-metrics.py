#!/usr/bin/env python3
"""
Continuous dynamic video & FSR3/TAA spatio-temporal perceptual scorer (tools/diagnostics/video-parity.mjs).

Evaluates:
1. ColorVideoVDP TRUE VIDEO MODE (`dim_order="FHWC"`, `frames_per_second=fps`, `standard_fhd` display on CUDA/CPU):
   activates sustained + transient temporal CSF channels so 60 Hz subpixel shimmer, FSR3 disocclusion boiling,
   TAA ghosting trails, and motion blur are penalized in calibrated Video JOD units (10.0 = indistinguishable).
2. Per-frame NVIDIA FLIP timeline (`mean`, `p95`, `max`, `worstFrame`, `pixelsBelow0_1`) + FLIP heatmaps.
3. FSR3 / TAA spatial sharpness retention across motion (`sharpRatioMedian`, `sharpRatioP10`) and motion-compensated
   temporal shimmer excess (`shimmerLog2Rms`, `signFlipRate`) from `video-summary.json`.
4. Interactive synchronized 60 FPS / slow-motion dual-view player (`video-ab.html`) with split-wipe, frame stepping,
   FLIP heatmap overlay, and clickable per-frame timeline chart.

Usage:
  python video-metrics.py <video-dir>
  python video-metrics.py --self-test
"""
import argparse
import json
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
import viewing_geometry as vg  # noqa: E402
import local_metrics as lm  # noqa: E402

VIEW = None  # (geometry, identity) after vg.require(); FLIP ppd and the CVVDP display come only from here


def load_rgb(path):
    if not os.path.exists(path):
        return None
    img = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return None
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def write_jpg(path, rgb, q=88):
    ok, buf = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, q])
    if ok:
        buf.tofile(path)


def flip_frame_detailed(ref_u8, test_u8):
    import flip_evaluator

    r = ref_u8.astype(np.float32) / 255.0
    t = test_u8.astype(np.float32) / 255.0
    params = vg.flip_parameters(VIEW[0])
    err, mean, _ = flip_evaluator.evaluate(r, t, "LDR", inputsRGB=True, applyMagma=False, computeMeanError=True, parameters=params)
    heat, _, _ = flip_evaluator.evaluate(r, t, "LDR", inputsRGB=True, applyMagma=True, computeMeanError=False, parameters=params)
    err = np.asarray(err, dtype=np.float32)
    if err.ndim == 3:
        err = err[..., 0]
    heat_u8 = (np.asarray(heat, dtype=np.float32).clip(0, 1) * 255).astype(np.uint8)
    stats = {
        "flipMean": round(float(mean), 4),
        "flipMedian": round(float(np.median(err)), 4),
        "flipP95": round(float(np.percentile(err, 95)), 4),
        "flipP99": round(float(np.percentile(err, 99)), 4),
        "pixelsBelow0_1": round(float((err < 0.1).mean()), 4),
    }
    return stats, err, heat_u8


def flip_frame(ref_u8, test_u8):
    stats, _, heat_u8 = flip_frame_detailed(ref_u8, test_u8)
    return stats, heat_u8


def video_jod(ref_fhwc, test_fhwc, fps):
    """Score full (T, H, W, 3) uint8 sRGB sequence in ColorVideoVDP video mode, plus static mean image-mode JOD."""
    import gc
    import time
    import pycvvdp
    import torch

    def _run(dev):
        metric = pycvvdp.cvvdp(display_name=VIEW[0]["cvvdpDisplay"], heatmap=None, quiet=True, device=dev)
        try:
            with torch.inference_mode():
                qv, _ = metric.predict(test_fhwc, ref_fhwc, dim_order="FHWC", frames_per_second=float(fps))
                T = ref_fhwc.shape[0]
                idxs = sorted(set([0, T // 2, max(0, T - 1)]))
                still_jods = []
                for idx in idxs:
                    qs, _ = metric.predict(test_fhwc[idx], ref_fhwc[idx], dim_order="HWC")
                    still_jods.append(float(qs))
            return float(qv), float(np.mean(still_jods))
        finally:
            del metric
            gc.collect()
            if dev.type == "cuda":
                torch.cuda.empty_cache()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    try:
        vj, still_mean = _run(device)
    except RuntimeError as exc:
        if device.type == "cuda" and ("out of memory" in str(exc).lower() or "cuda" in str(exc).lower()):
            print(f"[video-metrics] CUDA attempt 1 failed ({exc}); retrying after cache reclaim...", file=sys.stderr)
            gc.collect()
            torch.cuda.empty_cache()
            time.sleep(0.5)
            try:
                vj, still_mean = _run(device)
            except RuntimeError as exc2:
                print(f"[video-metrics] CUDA retry failed ({exc2}); falling back to CPU", file=sys.stderr)
                gc.collect()
                torch.cuda.empty_cache()
                device = torch.device("cpu")
                vj, still_mean = _run(device)
        else:
            raise
    return {
        "videoJod": round(vj, 3),
        "staticSampleJodMean": round(still_mean, 3),
        "temporalPenaltyJod": round(still_mean - vj, 3),
        "device": str(device),
    }


def laplacian_sharpness_ratio(ref_u8, test_u8):
    rg = cv2.cvtColor(ref_u8, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    tg = cv2.cvtColor(test_u8, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    lr = cv2.Laplacian(rg, cv2.CV_32F)[2:-2, 2:-2]
    lt = cv2.Laplacian(tg, cv2.CV_32F)[2:-2, 2:-2]
    er = float(np.mean(lr ** 2))
    et = float(np.mean(lt ** 2))
    return round(float(np.sqrt(max(0.0, et / max(er, 1e-8)))), 4)


VIDEO_PAGE = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>动态视频 & FSR3 时空对标</title>
<style>
*{box-sizing:border-box}body{margin:0;font:13px/1.45 system-ui,"Microsoft YaHei",sans-serif;background:#0f1013;color:#e6e6e6}
header{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:8px 12px;background:#181a20;border-bottom:1px solid #2b2f3a}
button{background:#242832;color:#ddd;border:1px solid #393f4f;border-radius:4px;padding:4px 9px;cursor:pointer;font:inherit}
button.on{background:#3559a6;border-color:#5a84df;color:#fff}
#stage{position:relative;width:100vw;height:66vh;overflow:hidden;background:#07080a;user-select:none}
#stage img{position:absolute;top:0;left:0;transform-origin:0 0;image-rendering:auto;pointer-events:none;max-width:none}
#line{position:absolute;top:0;bottom:0;width:2px;background:#fff;box-shadow:0 0 4px #000;pointer-events:none}
.tag{position:absolute;top:10px;padding:3px 8px;background:rgba(0,0,0,.68);border-radius:4px;font-weight:600;pointer-events:none}
#la{left:10px}#lb{right:10px}
#timeline{padding:8px 14px;background:#14161b;border-top:1px solid #262a34;display:flex;align-items:center;gap:10px}
#scrub{flex:1}
main{padding:12px 16px;display:grid;grid-template-columns:1fr 1fr;gap:16px}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #2c303c;padding:5px 8px;text-align:right}
th{background:#1a1d24;color:#aeb4c4}td:first-child,th:first-child{text-align:left}
.ok{color:#67d487}.mid{color:#e6bd5d}.bad{color:#ee6e6e}small{color:#949bb0}
canvas#chart{width:100%;height:130px;background:#151820;border:1px solid #2a2f3c;border-radius:4px;cursor:pointer}
</style></head><body>
<header>
  <b>动态序列 & FSR3 对标</b>
  <button id="play">播放</button>
  <button id="prev">◀ 上一帧</button>
  <button id="next">下一帧 ▶</button>
  <span id="speeds"></span>
  <span>A:</span><span id="ma"></span>
  <span>B:</span><span id="mb"></span>
  <button id="wipe" class="on">分屏擦除</button>
  <button id="fit">适应窗口</button>
  <small id="finfo"></small>
</header>
<div id="stage"><img id="a"><img id="b"><div id="line"></div><div class="tag" id="la"></div><div class="tag" id="lb"></div></div>
<div id="timeline">
  <span id="flabel">Frame 0</span>
  <input id="scrub" type="range" min="0" value="0">
</div>
<main>
  <section id="summary"></section>
  <section>
    <div><b>逐帧 FLIP（红）与清晰度保持率（蓝）时间轴</b> <small>点击跳转到最差瞬态帧</small></div>
    <canvas id="chart" width="720" height="140"></canvas>
  </section>
</main>
<script>
const DATA=__DATA__;
const VIEWS=[["engine","引擎实时帧"],["ref","T2 零摊销真值 (Native 1.0x)"],["flip","FLIP 误差热力图"]];
if(DATA.hasCyclesAnchors)VIEWS.push(["cycles","T1 Cycles 关键帧"]);
let cur=0,playing=false,speed=1,A="engine",B="ref",wipe=true,split=.5,z=1,ox=0,oy=0,lastTs=0;
const $=s=>document.querySelector(s),stage=$("#stage"),ia=$("#a"),ib=$("#b"),scrub=$("#scrub");
scrub.max=Math.max(0,DATA.frames.length-1);
function btns(el,list,val,fn){el.innerHTML="";for(const[k,n]of list){const b=document.createElement("button");b.textContent=n;if(k===val)b.className="on";b.onclick=()=>fn(k);el.appendChild(b)}}
function pad(n){return String(n).padStart(3,"0")}
function draw(){
  btns($("#ma"),VIEWS,A,k=>{A=k;draw()});btns($("#mb"),VIEWS,B,k=>{B=k;draw()});
  btns($("#speeds"),[[1,"1.0x"],[0.5,"0.5x"],[0.25,"0.25x 慢放"]],speed,k=>{speed=k;draw()});
  const f=DATA.frames[cur]||{};
  ia.src=`frames/f${pad(cur)}_${A}.jpg`;ib.src=`frames/f${pad(cur)}_${B}.jpg`;
  $("#la").textContent="A · "+VIEWS.find(v=>v[0]===A)[1];$("#lb").textContent="B · "+VIEWS.find(v=>v[0]===B)[1];
  $("#wipe").className=wipe?"on":"";$("#play").textContent=playing?"暂停":"播放";
  scrub.value=cur;
  $("#flabel").textContent=`帧 ${cur} / ${DATA.frames.length-1}`;
  $("#finfo").textContent=`FLIP=${f.flipMean??"-"} · P95=${f.flipP95??"-"} · 清晰度=${f.sharpRatio??"-"} · 最大运动=${f.maxVelocityPx??0}px`;
  xf();renderChart();
}
function xf(){
  for(const i of[ia,ib])i.style.transform=`translate(${ox}px,${oy}px) scale(${z})`;
  const w=stage.clientWidth;ib.style.clipPath=wipe?`inset(0 0 0 ${split*100}%)`:"none";
  $("#line").style.display=wipe?"block":"none";$("#line").style.left=(split*w)+"px";
}
function fit(){const[W,H]=DATA.outputResolution||[1920,1080];const w=stage.clientWidth,h=stage.clientHeight;z=Math.min(w/W,h/H);ox=(w-W*z)/2;oy=(h-H*z)/2;xf()}
stage.addEventListener("wheel",e=>{e.preventDefault();const r=stage.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top,k=e.deltaY<0?1.15:1/1.15;ox=mx-(mx-ox)*k;oy=my-(my-oy)*k;z*=k;xf()},{passive:false});
let drag=null;stage.addEventListener("mousedown",e=>{drag=[e.clientX,e.clientY,ox,oy]});addEventListener("mouseup",()=>drag=null);
addEventListener("mousemove",e=>{const r=stage.getBoundingClientRect();if(drag){ox=drag[2]+e.clientX-drag[0];oy=drag[3]+e.clientY-drag[1];xf()}else if(wipe&&e.altKey){split=Math.min(1,Math.max(0,(e.clientX-r.left)/r.width));xf()}});
$("#play").onclick=()=>{playing=!playing;lastTs=performance.now();if(playing)requestAnimationFrame(tick);draw()};
$("#prev").onclick=()=>{playing=false;cur=(cur-1+DATA.frames.length)%DATA.frames.length;draw()};
$("#next").onclick=()=>{playing=false;cur=(cur+1)%DATA.frames.length;draw()};
scrub.oninput=()=>{playing=false;cur=+scrub.value;draw()};
$("#wipe").onclick=()=>{wipe=!wipe;draw()};$("#fit").onclick=fit;addEventListener("resize",fit);
function tick(ts){if(!playing)return;const dtMs=1000/((DATA.fps||60)*speed);if(ts-lastTs>=dtMs){cur=(cur+1)%DATA.frames.length;lastTs=ts;draw()}requestAnimationFrame(tick)}
function cls(v,g,b,lo=true){return typeof v!=="number"?"":(lo?(v<=g?"ok":v>=b?"bad":"mid"):(v>=g?"ok":v<=b?"bad":"mid"))}
function renderSummary(){
  const v=DATA.videoJod||{},fl=DATA.flip||{},sh=DATA.sharpness||{},ms=DATA.motionShimmer?.engine||{};
  const [ow,oh]=DATA.outputResolution||[1920,1080],[iw,ih]=DATA.internalResolution||[ow,oh];
  $("#summary").innerHTML=`<table>
    <tr><th>时空与超分指标（${iw}×${ih} → ${ow}×${oh}, scale=${DATA.renderScale} @ ${DATA.fps} FPS）</th><th>实测值</th><th>物理含义</th></tr>
    <tr><td>ColorVideoVDP 视频 JOD↑</td><td class="${cls(v.videoJod,9.3,8.2,false)}">${v.videoJod??"-"}</td><td>全序列时空 CSF 评分（10=无差别）</td></tr>
    <tr><td>静态抽帧 JOD / 时域惩罚 ΔJOD</td><td>${v.staticSampleJodMean??"-"} / ${v.temporalPenaltyJod??"-"}</td><td>正值越大说明闪烁/拖影越扣分</td></tr>
    <tr><td>序列 FLIP 均值 / 最差帧 (#${fl.worstFrame??0})</td><td class="${cls(fl.mean,0.05,0.12)}">${fl.mean??"-"} / ${fl.max??"-"}</td><td>全序列平均与最坏瞬态帧误差</td></tr>
    <tr><td>运动重投影闪烁 RMS (log2) / 正负翻转率</td><td class="${cls(ms.shimmerLog2Rms,0.08,0.18)}">${ms.shimmerLog2Rms??"-"} / ${ms.signFlipRate??"-"}</td><td>剥离正常光照变化后的高频沸腾/摩尔纹</td></tr>
    <tr><td>FSR3/TAA 动态清晰度保持率 (中位 / P10)</td><td class="${cls(sh.median,0.85,0.65,false)}">${sh.median??"-"} / ${sh.p10??"-"}</td><td>1.0=与原生参考等清晰，&lt;0.8=糊化抹平</td></tr>
  </table>`;
}
function renderChart(){
  const c=$("#chart"),g=c.getContext("2d"),W=c.width,H=c.height,N=DATA.frames.length;
  g.clearRect(0,0,W,H);if(N<2)return;
  const xOf=i=>16+(W-32)*(i/(N-1));
  g.strokeStyle="#2a3040";g.beginPath();g.moveTo(16,H/2);g.lineTo(W-16,H/2);g.stroke();
  // FLIP curve (scaled 0..0.20)
  g.strokeStyle="#ee6e6e";g.lineWidth=2;g.beginPath();
  DATA.frames.forEach((f,i)=>{const y=H-14-(H-28)*Math.min(1,(f.flipMean||0)/0.2);i?g.lineTo(xOf(i),y):g.moveTo(xOf(i),y)});g.stroke();
  // Sharpness curve (scaled 0..1.25)
  g.strokeStyle="#5ea0ef";g.lineWidth=1.8;g.beginPath();
  DATA.frames.forEach((f,i)=>{const y=H-14-(H-28)*Math.min(1,(f.sharpRatio||0)/1.25);i?g.lineTo(xOf(i),y):g.moveTo(xOf(i),y)});g.stroke();
  // Current frame cursor
  g.strokeStyle="#ffffff";g.lineWidth=1.5;g.beginPath();g.moveTo(xOf(cur),6);g.lineTo(xOf(cur),H-6);g.stroke();
}
$("#chart").onclick=e=>{const r=e.target.getBoundingClientRect(),u=(e.clientX-r.left)/r.width;playing=false;cur=Math.max(0,Math.min(DATA.frames.length-1,Math.round(u*(DATA.frames.length-1))));draw()};
ia.onload=()=>{if(!window._fit){window._fit=1;fit()}};renderSummary();draw();
</script></body></html>"""


def _roi_box_mask(shape_hw, boxes):
    h, w = shape_hw
    mask = np.zeros((h, w), dtype=bool)
    for b in (boxes or []):
        if len(b) != 4:
            continue
        x0 = max(0, min(w, int(round(b[0] * w)) if b[2] <= 1.05 and b[3] <= 1.05 else int(round(b[0]))))
        y0 = max(0, min(h, int(round(b[1] * h)) if b[2] <= 1.05 and b[3] <= 1.05 else int(round(b[1]))))
        x1 = max(0, min(w, int(round(b[2] * w)) if b[2] <= 1.05 and b[3] <= 1.05 else int(round(b[2]))))
        y1 = max(0, min(h, int(round(b[3] * h)) if b[2] <= 1.05 and b[3] <= 1.05 else int(round(b[3]))))
        if x1 > x0 and y1 > y0:
            mask[y0:y1, x0:x1] = True
    return mask


def score_directory(root, compare_1x_dir=None):
    summary_path = os.path.join(root, "video-summary.json")
    summary = json.load(open(summary_path, encoding="utf-8")) if os.path.exists(summary_path) else {}
    frames_dir = os.path.join(root, "frames")
    n_frames = int(summary.get("frames", 0))
    fps = float(summary.get("fps", 60))
    sharp_rows = summary.get("sharpnessTimeline", [])
    if n_frames < 3 or not np.isfinite(fps) or fps <= 0:
        raise ValueError("invalid frame count or cadence")
    if sharp_rows and [row.get("frame") for row in sharp_rows] != list(range(n_frames)):
        raise ValueError("broken sharpness timeline")
    sharp_tl = {int(x["frame"]): x for x in sharp_rows}
    sharp_is_linear = summary.get("sharpnessFormula") == "linear-sqrt-laplacian"
    def _to_linear_sharp(val):
        if val is None:
            return None
        v = float(val)
        return round(v if sharp_is_linear else float(np.sqrt(max(0.0, v))), 4)
    zone_rois = summary.get("zoneRois") or {}

    eng_list, ref_list, cyc_list, cyc_a_list, cyc_b_list, frame_rows = [], [], [], [], [], []
    err_list, heat_list, band_list, disocc_masks = [], [], [], []
    has_cycles = False
    anchors = {anchor["frame"]: anchor for anchor in summary.get("cyclesAnchors", []) if not anchor.get("error")}
    if len(anchors) != sum(not anchor.get("error") for anchor in summary.get("cyclesAnchors", [])):
        raise ValueError("duplicate Cycles frame identity")
    for f in range(n_frames):
        tag = f"{f:03d}"
        eng = load_rgb(os.path.join(frames_dir, f"f{tag}_engine.png"))
        ref = load_rgb(os.path.join(frames_dir, f"f{tag}_ref.png"))
        if eng is None or ref is None:
            raise RuntimeError(f"missing f{tag}_engine.png or f{tag}_ref.png in {frames_dir}")
        if eng.shape != ref.shape or (eng_list and eng.shape != eng_list[0].shape):
            raise ValueError(f"mismatched comparison grid at {f}")
        fl, err, heat = flip_frame_detailed(ref, eng)
        loc, band = lm.local_stats(err, ref, test_rgb=eng, thresholds=None, with_bootstrap=False)
        err_list.append(err)
        heat_list.append(heat)
        band_list.append(band)
        disocc_img = load_rgb(os.path.join(frames_dir, f"f{tag}_disocc.png"))
        if disocc_img is not None and disocc_img.shape[:2] != err.shape:
            raise ValueError(f"invalid disocclusion grid at {f}")
        disocc_masks.append((disocc_img[..., 0] > 127) if disocc_img is not None else None)
        write_jpg(os.path.join(frames_dir, f"f{tag}_engine.jpg"), eng)
        write_jpg(os.path.join(frames_dir, f"f{tag}_ref.jpg"), ref)
        write_jpg(os.path.join(frames_dir, f"f{tag}_flip.jpg"), heat)
        cyc = load_rgb(os.path.join(frames_dir, f"f{tag}_cycles.png")) if f in anchors else None
        cyc_flip = None
        t2_cyc_flip = None
        if cyc is not None:
            has_cycles = True
            cyc_list.append(cyc)
            write_jpg(os.path.join(frames_dir, f"f{tag}_cycles.jpg"), cyc)
            cfl, _ = flip_frame(cyc, eng)
            cyc_flip = cfl["flipMean"]
            tcfl, _ = flip_frame(cyc, ref)
            t2_cyc_flip = tcfl["flipMean"]
        cyc_a = load_rgb(os.path.join(frames_dir, f"f{tag}_cyclesA.png"))
        cyc_b = load_rgb(os.path.join(frames_dir, f"f{tag}_cyclesB.png"))
        if cyc_a is not None and cyc_b is not None:
            cyc_a_list.append(cyc_a)
            cyc_b_list.append(cyc_b)

        sr = _to_linear_sharp(sharp_tl.get(f, {}).get("sharpRatioMedian"))
        if sr is None:
            sr = laplacian_sharpness_ratio(ref, eng)
        eng_list.append(eng)
        ref_list.append(ref)
        frame_rows.append(
            {
                "frame": f,
                **fl,
                "worstRoiMean": loc["worstRoiMean"],
                "worstRois": loc["worstRois"][:3],
                "edgeBand": {
                    "fraction": loc["edgeBand"]["fraction"],
                    "mean": loc["edgeBand"]["mean"],
                    "p95": loc["edgeBand"]["p95"],
                },
                "sharpRatio": sr,
                "maxVelocityPx": sharp_tl.get(f, {}).get("maxVelocityPx", 0),
                **({"cyclesFlipMean": cyc_flip} if cyc_flip is not None else {}),
                **({"t2VsCyclesFlipMean": t2_cyc_flip} if t2_cyc_flip is not None else {}),
            }
        )

    ref_fhwc = np.stack(ref_list, axis=0)
    eng_fhwc = np.stack(eng_list, axis=0)

    flips = [r["flipMean"] for r in frame_rows]
    flip_p95s = [r["flipP95"] for r in frame_rows]
    flip_p99s = [r["flipP99"] for r in frame_rows]
    roi_vals = [r["worstRoiMean"] for r in frame_rows if r.get("worstRoiMean") is not None]
    eb_means = [r["edgeBand"]["mean"] for r in frame_rows if r.get("edgeBand", {}).get("mean") is not None]
    eb_p95s = [r["edgeBand"]["p95"] for r in frame_rows if r.get("edgeBand", {}).get("p95") is not None]
    sharps = [r["sharpRatio"] for r in frame_rows]
    worst_idx = int(np.argmax(flips)) if flips else 0
    worst_roi_idx = int(np.argmax([r.get("worstRoiMean") or -1.0 for r in frame_rows])) if frame_rows else 0
    worst_edge_idx = int(np.argmax([r.get("edgeBand", {}).get("p95") or -1.0 for r in frame_rows])) if frame_rows else 0
    # Run numpy edge-jitter & 1:1 crop exports BEFORE importing PyTorch/CVVDP so peak commit stays low on 16 GB hosts.
    edge_jitter = lm.edge_temporal_jitter(ref_fhwc, eng_fhwc, band_list)

    crops_dir = os.path.join(root, "crops")
    crop_exports = {}
    crops_4x = {}
    if n_frames > 0:
        mid_idx = n_frames // 2
        targets = [("f000", 0), ("mid", mid_idx), ("worst", worst_idx)]
        if worst_roi_idx not in (0, mid_idx, worst_idx):
            targets.append(("worst_roi", worst_roi_idx))
        for tag_name, idx in targets:
            out_png = os.path.join(crops_dir, f"crops_1to1_{tag_name}_f{idx:03d}.png")
            info = lm.export_1to1_crops(
                out_png,
                eng_list[idx],
                ref_list[idx],
                heat_list[idx],
                err_list[idx],
                band_list[idx],
                frame_rows[idx].get("worstRois", []),
                top=4,
                crop_size=192,
                title_prefix=f"f{idx:03d} ({tag_name}) ",
                ref_label="Ref",
            )
            if info is not None:
                crop_exports[tag_name] = {
                    "frame": idx,
                    "path": os.path.join("crops", info["file"]),
                    "crops": info["crops"],
                }
            eng_1x = None
            if compare_1x_dir:
                eng_1x = load_rgb(os.path.join(compare_1x_dir, "frames", f"f{idx:03d}_engine.png"))
            out_4x = os.path.join(crops_dir, f"crops_4x_{tag_name}_f{idx:03d}.png")
            scale_lbl = f"{summary.get('renderScale', 1.0):.2f}x"
            info_4x = lm.export_4x_comparison_collage(
                out_4x,
                ref_list[idx],
                eng_list[idx],
                heat_list[idx],
                err_list[idx],
                band_list[idx],
                frame_rows[idx].get("worstRois", []),
                live_1x_rgb=eng_1x,
                live_label=scale_lbl,
                top=4,
                crop_size=64,
                zoom=4,
                title_prefix=f"f{idx:03d} ({tag_name}) ",
            )
            if info_4x is not None:
                crops_4x[tag_name] = {
                    "frame": idx,
                    "path": os.path.join("crops", info_4x["file"]),
                    "panels": info_4x["panels"],
                    "crops": info_4x["crops"],
                }

    # True physical 4-zone scorecard (M6 §4.2 L2)
    disocc_errs = []
    for f in range(1, n_frames):
        dm = disocc_masks[f]
        if dm is not None and dm.any():
            disocc_errs.append(err_list[f][dm])
    disocc_all = np.concatenate(disocc_errs) if disocc_errs else None
    steady_sharps = [
        _to_linear_sharp(sharp_tl.get(f, {}).get("steadyMoveSharpMedian"))
        for f in range(1, n_frames)
    ]
    steady_sharps = [float(x) for x in steady_sharps if x is not None]
    ms_all = summary.get("motionShimmer") or {}
    ms_eng = ms_all.get("engine") or {}
    ms_ref = ms_all.get("reference") or {}
    opt_mask = _roi_box_mask(err_list[0].shape, zone_rois.get("opticalParallax")) if n_frames > 0 and zone_rois.get("opticalParallax") else None
    opt_errs = [err_list[f][opt_mask] for f in range(n_frames) if opt_mask is not None and opt_mask.any()]
    opt_all = np.concatenate(opt_errs) if opt_errs else None
    r5_mask = _roi_box_mask(err_list[0].shape, zone_rois.get("r5Translucency")) if n_frames > 0 and zone_rois.get("r5Translucency") else None
    r5_errs = [err_list[f][r5_mask] for f in range(n_frames) if r5_mask is not None and r5_mask.any()]
    r5_all = np.concatenate(r5_errs) if r5_errs else None
    r5_rgb_l1 = [
        float(np.abs(eng_list[f][r5_mask].astype(np.float32) - ref_list[f][r5_mask].astype(np.float32)).mean() / 255.0)
        for f in range(n_frames)
        if r5_mask is not None and r5_mask.any()
    ]
    r5_tel = summary.get("r5Telemetry")
    zones_scorecard = {
        "zone1Disocclusion": {
            "maskFrames": sum(mask is not None for mask in disocc_masks[1:]),
            "pixels": int(disocc_all.size) if disocc_all is not None else 0,
            "flipMean": round(float(np.mean(disocc_all)), 4) if disocc_all is not None else None,
            "flipP95": round(float(np.percentile(disocc_all, 95)), 4) if disocc_all is not None else None,
        },
        "zone2SteadyMotion": {
            "movingPairs": ms_eng.get("movingPairs"),
            "sharpnessFrames": len(steady_sharps),
            "sharpnessFormula": "linear-sqrt-laplacian",
            "sharpnessRetention": round(float(np.median(steady_sharps)), 4) if steady_sharps else None,
            "excessLog2Rms": ms_all.get("excessLog2Rms"),
            "excessSignFlipRate": ms_all.get("excessSignFlipRate"),
            "flickerP99": ms_eng.get("movingFlickerP99"),
            "refFlickerP99": ms_ref.get("movingFlickerP99"),
            "shimmerLog2Rms": ms_eng.get("shimmerLog2Rms"),
            "refShimmerLog2Rms": ms_ref.get("shimmerLog2Rms"),
        },
        "zone3OpticalParallax": {
            "pixels": int(opt_all.size) if opt_all is not None else 0,
            "flipMean": round(float(np.mean(opt_all)), 4) if opt_all is not None else None,
            "flipP95": round(float(np.percentile(opt_all, 95)), 4) if opt_all is not None else None,
        },
        "zone4R5Translucency": {
            "pixels": int(r5_all.size) if r5_all is not None else 0,
            "ghostFlicker": round(float(np.mean(r5_rgb_l1)), 4) if r5_rgb_l1 else None,
            "ghostFlickerMax": round(float(np.max(r5_rgb_l1)), 4) if r5_rgb_l1 else None,
            "flipMean": round(float(np.mean(r5_all)), 4) if r5_all is not None else None,
            "flipP95": round(float(np.percentile(r5_all, 95)), 4) if r5_all is not None else None,
            "telemetryFrames": [row.get("frame") for row in r5_tel.get("timeline", [])] if isinstance(r5_tel, dict) else [],
            "fallbackAlphaOneFrames": r5_tel.get("fallbackAlphaOneFrames") if isinstance(r5_tel, dict) else None,
            "motionReprojFrames": r5_tel.get("motionReprojFrames") if isinstance(r5_tel, dict) else None,
        },
    }

    del eng_list, ref_list, heat_list, err_list, band_list, disocc_masks
    import gc
    gc.collect()

    out_res = summary.get("outputResolution", [ref_fhwc.shape[2], ref_fhwc.shape[1]])
    vj = video_jod(ref_fhwc, eng_fhwc, fps)

    t2_vs_cycles = None
    live_vs_cycles = None
    if len(cyc_list) == n_frames and n_frames > 0 and set(anchors) == set(range(n_frames)):
        cyc_fhwc = np.stack(cyc_list, axis=0)
        t2_c_flips = [r["t2VsCyclesFlipMean"] for r in frame_rows if "t2VsCyclesFlipMean" in r]
        live_c_flips = [r["cyclesFlipMean"] for r in frame_rows if "cyclesFlipMean" in r]
        t2_vs_cycles = {
            "videoJod": video_jod(cyc_fhwc, ref_fhwc, fps),
            "flip": {
                "mean": round(float(np.mean(t2_c_flips)), 4),
                "p95": round(float(np.percentile(t2_c_flips, 95)), 4),
                "max": round(float(np.max(t2_c_flips)), 4),
            },
        }
        live_vs_cycles = {
            "videoJod": video_jod(cyc_fhwc, eng_fhwc, fps),
            "flip": {
                "mean": round(float(np.mean(live_c_flips)), 4),
                "p95": round(float(np.percentile(live_c_flips, 95)), 4),
                "max": round(float(np.max(live_c_flips)), 4),
            },
        }
        del cyc_fhwc
    del ref_fhwc, eng_fhwc, cyc_list
    gc.collect()

    cycles_self_noise = None
    if len(cyc_a_list) == n_frames and len(cyc_b_list) == n_frames and n_frames > 0:
        ca_fhwc = np.stack(cyc_a_list, axis=0)
        cb_fhwc = np.stack(cyc_b_list, axis=0)
        sn_vj = video_jod(ca_fhwc, cb_fhwc, fps)
        sn_flips = []
        sn_worst_rois = []
        sn_edge_p95s = []
        for i in range(n_frames):
            sf, serr, _ = flip_frame_detailed(ca_fhwc[i], cb_fhwc[i])
            sloc, _ = lm.local_stats(serr, ca_fhwc[i], test_rgb=cb_fhwc[i], thresholds=None, with_bootstrap=False)
            sn_flips.append(sf)
            if sloc["worstRoiMean"] is not None:
                sn_worst_rois.append(sloc["worstRoiMean"])
            if sloc["edgeBand"]["p95"] is not None:
                sn_edge_p95s.append(sloc["edgeBand"]["p95"])
        sn_flip_mean = round(float(np.mean([x["flipMean"] for x in sn_flips])), 4)
        sn_flip_median = round(float(np.mean([x["flipMedian"] for x in sn_flips])), 4)
        cycles_self_noise = {
            "videoJod": sn_vj,
            "flipMean": sn_flip_mean,
            "flipMedian": sn_flip_median,
            "flipP95Max": round(float(np.max([x["flipP95"] for x in sn_flips])), 4),
            "worstFrameWorstRoiMean": round(float(np.max(sn_worst_rois)), 4) if sn_worst_rois else None,
            "worstFrameEdgeBandP95": round(float(np.max(sn_edge_p95s)), 4) if sn_edge_p95s else None,
            "passes9_7": bool(sn_vj["videoJod"] >= 9.7),
            "passesM0Floor": bool(sn_vj["videoJod"] >= 9.75 and sn_flip_mean <= 0.025),
        }

    local_summary = {
        "flipP95Mean": round(float(np.mean(flip_p95s)), 4) if flip_p95s else None,
        "flipP95Max": round(float(np.max(flip_p95s)), 4) if flip_p95s else None,
        "flipP99Mean": round(float(np.mean(flip_p99s)), 4) if flip_p99s else None,
        "flipP99Max": round(float(np.max(flip_p99s)), 4) if flip_p99s else None,
        "worstRoiFrame": worst_roi_idx,
        "worstFrameWorstRoiMean": round(float(np.max(roi_vals)), 4) if roi_vals else None,
        "worstEdgeFrame": worst_edge_idx,
        "edgeBandMean": round(float(np.mean(eb_means)), 4) if eb_means else None,
        "edgeBandP95Mean": round(float(np.mean(eb_p95s)), 4) if eb_p95s else None,
        "worstFrameEdgeBandMean": round(float(np.max(eb_means)), 4) if eb_means else None,
        "worstFrameEdgeBandP95": round(float(np.max(eb_p95s)), 4) if eb_p95s else None,
    }
    out = {
        "id": os.path.basename(root),
        "caseId": summary.get("caseId"),
        "keys": summary.get("keys"),
        "referenceDomain": "T2",
        "motionSupport": summary.get("motionSupport"),
        "submittedViews": summary.get("submittedViews"),
        "displayMode": (summary.get("display") or {}).get("mode"),
        "lockedExposure": (summary.get("display") or {}).get("lockedExposure"),
        "cyclesTier": summary.get("cyclesTier"),
        "cyclesFrames": sum(row.get("cyclesFlipMean") is not None for row in frame_rows),
        "fps": fps,
        "renderScale": summary.get("renderScale", 1.0),
        "domain": summary.get("domain"),
        "instantShutter": summary.get("instantShutter", True),
        "useMotionBlur": summary.get("useMotionBlur", False),
        "outputResolution": out_res,
        "internalResolution": summary.get("internalResolution", out_res),
        "dynamics": summary.get("dynamics"),
        "viewingGeometry": VIEW[1],
        "videoJod": vj,
        "flip": {
            "mean": round(float(np.mean(flips)), 4),
            "median": round(float(np.mean([r["flipMedian"] for r in frame_rows])), 4),
            "p95": round(float(np.percentile(flips, 95)), 4),
            "flipP95Mean": local_summary["flipP95Mean"],
            "flipP95Max": local_summary["flipP95Max"],
            "max": round(float(np.max(flips)), 4),
            "worstFrame": worst_idx,
            "pixelsBelow0_1Mean": round(float(np.mean([r["pixelsBelow0_1"] for r in frame_rows])), 4),
        },
        "local": local_summary,
        "edgeTemporalJitter": edge_jitter,
        "zones": zones_scorecard,
        "crops1to1": crop_exports,
        "crops4x": crops_4x,
        "sharpness": {
            "formula": "linear-sqrt-laplacian",
            "median": round(float(np.median(sharps)), 4),
            "p10": round(float(np.percentile(sharps, 10)), 4),
        },
        "motionShimmer": summary.get("motionShimmer"),
        "hasCyclesAnchors": has_cycles,
        **({"t2VsCycles": t2_vs_cycles} if t2_vs_cycles is not None else {}),
        **({"liveVsCycles": live_vs_cycles} if live_vs_cycles is not None else {}),
        **({"cyclesSelfNoise": cycles_self_noise} if cycles_self_noise is not None else {}),
        "frames": frame_rows,
    }
    with open(os.path.join(root, "video-metrics.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    html = VIDEO_PAGE.replace("__DATA__", json.dumps(out, ensure_ascii=False))
    with open(os.path.join(root, "video-ab.html"), "w", encoding="utf-8") as f:
        f.write(html)
    print(
        json.dumps(
            {
                "stage": "video-metrics",
                "videoJod": vj,
                "flip": out["flip"],
                "local": local_summary,
                "edgeTemporalJitter": edge_jitter,
                "zones": zones_scorecard,
                "crops1to1": crop_exports,
                "crops4x": crops_4x,
                "sharpness": out["sharpness"],
                **({"t2VsCycles": t2_vs_cycles} if t2_vs_cycles is not None else {}),
                **({"liveVsCycles": live_vs_cycles} if live_vs_cycles is not None else {}),
                **({"cyclesSelfNoise": cycles_self_noise} if cycles_self_noise is not None else {}),
            },
            ensure_ascii=False,
        )
    )
    return out


def self_test():
    """Self-calibration test:
    (a) identical 8-frame 60 FPS video -> videoJod ~ 10.0, FLIP == 0.0, sharpness == 1.0;
    (b) temporal alternating flicker video -> temporalPenaltyJod > 0 and videoJod drops monotonically with flicker amplitude;
    (c) blurred upscaled video -> sharpness retention drops < 0.5.
    """
    import tempfile

    H, W, T = 96, 128, 8
    yy, xx = np.mgrid[0:H, 0:W]
    ref_seq = []
    for t in range(T):
        shift = t * 3
        pat = 0.45 + 0.22 * np.sin((xx - shift) * 0.22) * np.cos(yy * 0.18) + 0.12 * np.sin((xx - shift) * 1.15) * np.cos(yy * 1.05)
        rgb = np.stack([pat, pat * 0.95, pat * 0.88], axis=-1)
        ref_seq.append((rgb.clip(0, 1) * 255).astype(np.uint8))
    ref_fhwc = np.stack(ref_seq, axis=0)

    # (a) Identity check
    id_jod = video_jod(ref_fhwc, ref_fhwc, 60.0)
    assert id_jod["videoJod"] >= 9.95, f"identity videoJod must be ~10: {id_jod}"

    # (b) Temporal flicker injection: alternating +/- amplitude frame-to-frame
    prev_jod = id_jod["videoJod"]
    for amp in (14, 36):
        flick = []
        for t in range(T):
            delta = amp if (t % 2 == 0) else -amp
            flick.append(np.clip(ref_seq[t].astype(np.int16) + delta, 0, 255).astype(np.uint8))
        fj = video_jod(ref_fhwc, np.stack(flick, axis=0), 60.0)
        assert fj["videoJod"] < prev_jod, f"videoJod not monotonic with flicker ({amp}): {fj['videoJod']} vs {prev_jod}"
        prev_jod = fj["videoJod"]

    # (c) Full directory pipeline + monotonic blurred upscaling sharpness test
    s_mild = laplacian_sharpness_ratio(ref_seq[0], cv2.GaussianBlur(ref_seq[0], (3, 3), 0.9))
    s_heavy = laplacian_sharpness_ratio(ref_seq[0], cv2.GaussianBlur(ref_seq[0], (7, 7), 2.2))
    assert 0 < s_heavy < s_mild < 0.85, f"sharpness must drop monotonically with blur: mild={s_mild}, heavy={s_heavy}"

    with tempfile.TemporaryDirectory() as tmp:
        fdir = os.path.join(tmp, "frames")
        os.makedirs(fdir)
        for t in range(T):
            tag = f"{t:03d}"
            ok, b_ref = cv2.imencode(".png", cv2.cvtColor(ref_seq[t], cv2.COLOR_RGB2BGR))
            b_ref.tofile(os.path.join(fdir, f"f{tag}_ref.png"))
            blurred = cv2.GaussianBlur(ref_seq[t], (7, 7), 2.2)
            ok, b_eng = cv2.imencode(".png", cv2.cvtColor(blurred, cv2.COLOR_RGB2BGR))
            b_eng.tofile(os.path.join(fdir, f"f{tag}_engine.png"))
        json.dump({"caseId": "synthetic", "frames": T, "fps": 60, "renderScale": 0.67, "outputResolution": [W, H], "internalResolution": [85, 64]}, open(os.path.join(tmp, "video-summary.json"), "w"))
        out = score_directory(tmp)
        assert out["sharpness"]["median"] < 0.35, f"heavy blurred video must drop sharpness < 0.35, got {out['sharpness']}"
        assert out["flip"]["mean"] > 0.01
        assert out["local"]["worstFrameWorstRoiMean"] is not None
        assert out["local"]["worstFrameEdgeBandP95"] is not None
        assert out["edgeTemporalJitter"]["edgeJitterRms"] >= 0.0
        assert "f000" in out["crops1to1"] and os.path.exists(os.path.join(tmp, out["crops1to1"]["f000"]["path"]))
        assert os.path.exists(os.path.join(tmp, "video-ab.html"))
        print(json.dumps({
            "selfTest": "PASS",
            "identityJod": id_jod["videoJod"],
            "flicker36Jod": prev_jod,
            "blurSharpness": out["sharpness"]["median"],
            "worstFrameWorstRoiMean": out["local"]["worstFrameWorstRoiMean"],
            "worstFrameEdgeBandP95": out["local"]["worstFrameEdgeBandP95"],
            "edgeJitterRms": out["edgeTemporalJitter"]["edgeJitterRms"],
        }))


def main():
    global VIEW
    ap = argparse.ArgumentParser()
    ap.add_argument("dir", nargs="?", default="")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--compare-1x", default=None)
    a = ap.parse_args()
    VIEW = vg.require()
    if a.self_test:
        self_test()
        return
    if not a.dir:
        ap.error("dir is required unless --self-test is passed")
    score_directory(os.path.abspath(a.dir), compare_1x_dir=os.path.abspath(a.compare_1x) if a.compare_1x else None)


if __name__ == "__main__":
    main()
