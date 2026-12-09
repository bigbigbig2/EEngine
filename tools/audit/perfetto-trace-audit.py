#!/usr/bin/env python3
"""
EEngine Layer 4 Chrome Perfetto / Dawn Trace SQL & Root-Cause Analyzer.

Parses Chrome DevTools Protocol tracing captures (JSON or .pftrace) collected with
categories `disabled-by-default-gpu.dawn,gpu,v8,toplevel,latency,devtools.timeline`.
Uses Perfetto TraceProcessor SQL when available, with a fast zero-overhead Chrome
trace JSON parser so long-frame root causes (shader compile vs V8 GC vs writeBuffer
vs mapAsync vs Dawn encode) are always attributed accurately.
"""
import argparse
import json
import os
import statistics
from collections import defaultdict


def classify_slice(name, cat):
    n = (name or "").lower()
    c = (cat or "").lower()
    if "createcomputepipeline" in n or "createrenderpipeline" in n or "createshadermodule" in n or "compile" in n and ("wgsl" in n or "tint" in n or "hlsl" in n or "dxc" in n or "pipeline" in n):
        return "shader_pipeline_compile"
    if "v8.gc" in n or "majorGC" in (name or "") or "minorGC" in (name or "") or "garbage" in n or "gc" in c.split(","):
        return "v8_gc"
    if "mapasync" in n or "readback" in n or "waitfor" in n or "onsubmittedworkdone" in n:
        return "gpu_sync_readback"
    if "writebuffer" in n or "writetexture" in n or "copytexture" in n or "upload" in n:
        return "gpu_upload"
    if "dawn" in c or "dawn" in n or "webgpu" in n or "queue::submit" in n or "commandencoder" in n:
        return "dawn_encode_submit"
    if "fireanimationframe" in n or "animationframe" in n:
        return "raf_frame"
    if "runmicrotasks" in n or "evaluate" in n or "functioncall" in n:
        return "js_main_thread"
    return "other"


def analyze_chrome_json_trace(trace_path):
    with open(trace_path, "r", encoding="utf-8", errors="ignore") as f:
        data = json.load(f)
    events = data.get("traceEvents", data) if isinstance(data, dict) else data

    bucket_dur_ms = defaultdict(float)
    bucket_count = defaultdict(int)
    top_events = defaultdict(list)
    raf_frames = []
    compile_events = []
    gc_events = []

    for ev in events:
        if not isinstance(ev, dict):
            continue
        ph = ev.get("ph")
        if ph != "X":
            continue
        dur_us = ev.get("dur", 0)
        if not dur_us or dur_us <= 0:
            continue
        dur_ms = dur_us / 1000.0
        name = ev.get("name", "")
        cat = ev.get("cat", "")
        ts_ms = (ev.get("ts", 0) or 0) / 1000.0
        bucket = classify_slice(name, cat)
        bucket_dur_ms[bucket] += dur_ms
        bucket_count[bucket] += 1
        if dur_ms >= 0.5:
            top_events[bucket].append((dur_ms, name, ts_ms))
        if bucket == "raf_frame" or name in ("FireAnimationFrame", "RunTask") and dur_ms >= 4.0:
            if name == "FireAnimationFrame":
                raf_frames.append({"tsMs": round(ts_ms, 2), "durMs": round(dur_ms, 3), "name": name})
        if bucket == "shader_pipeline_compile" and dur_ms >= 0.2:
            compile_events.append({"tsMs": round(ts_ms, 2), "durMs": round(dur_ms, 3), "name": name})
        if bucket == "v8_gc" and dur_ms >= 0.5:
            gc_events.append({"tsMs": round(ts_ms, 2), "durMs": round(dur_ms, 3), "name": name})

    # Attribute Top-10 longest rAF frames to overlapping compile / GC / upload / Dawn spikes
    raf_sorted = sorted(raf_frames, key=lambda x: x["durMs"], reverse=True)[:10]
    for frame in raf_sorted:
        t0 = frame["tsMs"]
        t1 = t0 + frame["durMs"]
        causes = defaultdict(float)
        for bname, items in top_events.items():
            if bname in ("raf_frame", "other"):
                continue
            for dur, _, ts in items:
                if ts >= t0 - 0.5 and ts <= t1 + 0.5:
                    causes[bname] += dur
        frame["attributedCausesMs"] = {k: round(v, 3) for k, v in sorted(causes.items(), key=lambda kv: kv[1], reverse=True)}
        frame["primaryCause"] = max(causes.items(), key=lambda kv: kv[1])[0] if causes else "js_or_gpu_throttle"

    durs = [f["durMs"] for f in raf_frames]
    durs_sorted = sorted(durs)

    def pct(arr, p):
        if not arr:
            return 0.0
        idx = min(len(arr) - 1, max(0, int(round((p / 100.0) * (len(arr) - 1)))))
        return round(arr[idx], 3)

    summary_buckets = {}
    for b, total_ms in sorted(bucket_dur_ms.items(), key=lambda kv: kv[1], reverse=True):
        top3 = sorted(top_events[b], key=lambda x: x[0], reverse=True)[:5]
        summary_buckets[b] = {
            "totalMs": round(total_ms, 3),
            "count": bucket_count[b],
            "topSlices": [{"name": n, "durMs": round(d, 3)} for d, n, _ in top3],
        }

    return {
        "parser": "chrome-json-trace",
        "tracePath": trace_path,
        "totalEvents": len(events),
        "rafFrameStats": {
            "count": len(durs),
            "meanMs": round(statistics.mean(durs), 3) if durs else 0.0,
            "p50Ms": pct(durs_sorted, 50),
            "p95Ms": pct(durs_sorted, 95),
            "p99Ms": pct(durs_sorted, 99),
            "maxMs": round(max(durs), 3) if durs else 0.0,
            "jankOver20ms": sum(1 for d in durs if d > 20.0),
            "jankOver33ms": sum(1 for d in durs if d > 33.3),
        },
        "shaderCompileTotalMs": round(sum(e["durMs"] for e in compile_events), 3),
        "shaderCompileEventCount": len(compile_events),
        "v8GcTotalMs": round(sum(e["durMs"] for e in gc_events), 3),
        "v8GcEventCount": len(gc_events),
        "buckets": summary_buckets,
        "top10LongFrames": raf_sorted,
    }


def analyze_perfetto_proto(trace_path):
    from perfetto.trace_processor import TraceProcessor

    tp = TraceProcessor(trace=trace_path)
    try:
        rows = list(tp.query("""
            SELECT name, COUNT(*) AS cnt,
                   ROUND(SUM(dur) / 1e6, 3) AS total_ms,
                   ROUND(MAX(dur) / 1e6, 3) AS max_ms,
                   ROUND(AVG(dur) / 1e6, 3) AS avg_ms
            FROM slice
            WHERE dur > 0
            GROUP BY name
            ORDER BY total_ms DESC
            LIMIT 40
        """))
        top_slices = [
            {
                "name": r.name,
                "count": int(r.cnt),
                "totalMs": float(r.total_ms),
                "maxMs": float(r.max_ms),
                "avgMs": float(r.avg_ms),
                "bucket": classify_slice(r.name, ""),
            }
            for r in rows
        ]
        return {
            "parser": "perfetto-trace-processor-sql",
            "tracePath": trace_path,
            "topSlices": top_slices,
        }
    finally:
        tp.close()


def main():
    parser = argparse.ArgumentParser(description="EEngine Layer 4 Perfetto / Chrome Dawn Trace Analyzer")
    parser.add_argument("--trace", required=True, help="Path to Chrome JSON trace or .pftrace")
    parser.add_argument("--out", required=True, help="Output JSON report path")
    args = parser.parse_args()

    if args.trace.lower().endswith(".pftrace"):
        report = analyze_perfetto_proto(args.trace)
    else:
        report = analyze_chrome_json_trace(args.trace)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
