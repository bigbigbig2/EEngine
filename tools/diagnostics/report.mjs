// Report artefacts: per-pose overview (engine HDR | engine shadow | oracle | diff), one 4-panel 1:1-pixel crop
// per finding, and a static report.html over ledger.json. Only crops and metrics are stored; raw float frames
// are re-captured on demand.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from "./lib/png.mjs";
import { luminance } from "./detectors/numeric.mjs";

const COLORS = {
  outside: [40, 28, 52],
  leak: [255, 40, 40],
  falseShadow: [40, 120, 255],
  edgeTruth: [255, 220, 0],
  edgeEngine: [0, 230, 230]
};

/** Owner colours, index-aligned with OWNERS in attribution/sun-shadow.mjs. */
export const OWNER_COLORS = [
  [255, 40, 40], // vsm/page-not-ready
  [255, 150, 0], // vsm/coarse-fallback
  [255, 230, 0], // vsm/level-fallback
  [200, 0, 255], // vsm/empty-page
  [130, 130, 130], // vsm/outside-clipmap
  [0, 220, 255], // vsm/filter
  [40, 90, 255], // vsm/depth-content
  [0, 210, 90], // bend-sss
  [90, 60, 40], // not-receiver
  [255, 255, 255] // unexplained
];

export function exposureFor(hdr, evalMask) {
  const lums = [];
  for (let i = 0; i < evalMask.length; i += 5) if (evalMask[i]) lums.push(luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]));
  lums.sort((a, b) => a - b);
  const median = lums.length ? lums[lums.length >> 1] : 1;
  return 0.18 / Math.max(median, 1e-6);
}

function tonemap(v, exposure) {
  const x = Math.max(0, v * exposure);
  const t = x / (1 + x);
  return Math.round(255 * Math.pow(t, 1 / 2.2));
}

/** Build the 4 RGBA panels at full resolution. */
export function buildPanels({ width, height, hdr, engine, truth, surface, maps, ownerMap = null }) {
  const n = width * height;
  const exposure = exposureFor(hdr, surface.evalMask);
  const panels = { hdr: new Uint8Array(n * 4), engine: new Uint8Array(n * 4), truth: new Uint8Array(n * 4), diff: new Uint8Array(n * 4), owner: ownerMap ? new Uint8Array(n * 4) : null };
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = tonemap(hdr[i * 3], exposure), g = tonemap(hdr[i * 3 + 1], exposure), b = tonemap(hdr[i * 3 + 2], exposure);
    panels.hdr.set([r, g, b, 255], o);
    const inside = surface.evalMask[i];
    const e = Math.round(255 * Math.min(1, Math.max(0, engine[i])));
    const t = Math.round(255 * Math.min(1, Math.max(0, truth[i])));
    panels.engine.set(inside ? [e, e, e, 255] : [...COLORS.outside, 255], o);
    panels.truth.set(inside ? [t, t, t, 255] : [...COLORS.outside, 255], o);
    let c;
    if (!inside) c = COLORS.outside;
    else if (maps.leak[i]) c = COLORS.leak;
    else if (maps.falseShadow[i]) c = COLORS.falseShadow;
    else if (maps.truthEdge[i]) c = COLORS.edgeTruth;
    else if (maps.engineEdge[i]) c = COLORS.edgeEngine;
    else { const l = Math.round((r + g + b) / 3 * 0.45); c = [l, l, l]; }
    panels.diff.set([...c, 255], o);
    if (panels.owner) {
      const k = ownerMap[i];
      if (k !== 255) panels.owner.set([...OWNER_COLORS[k], 255], o);
      else { const l = inside ? Math.round((r + g + b) / 3 * 0.3) : 20; panels.owner.set([l, l, l, 255], o); }
    }
  }
  return panels;
}

function blit(dst, dstW, dx, dy, src, srcW, srcH, sx, sy, w, h, scale) {
  for (let y = 0; y < h * scale; y++) {
    for (let x = 0; x < w * scale; x++) {
      const px = sx + Math.floor(x / scale), py = sy + Math.floor(y / scale);
      const so = px >= 0 && py >= 0 && px < srcW && py < srcH ? (py * srcW + px) * 4 : -1;
      const d = ((dy + y) * dstW + dx + x) * 4;
      if (so < 0) dst.set([0, 0, 0, 255], d); else { dst[d] = src[so]; dst[d + 1] = src[so + 1]; dst[d + 2] = src[so + 2]; dst[d + 3] = 255; }
    }
  }
}

export function writeOverview(path, panels, width, height) {
  const hw = Math.floor(width / 2), hh = Math.floor(height / 2);
  const out = new Uint8Array(width * height * 4);
  const order = [panels.hdr, panels.engine, panels.truth, panels.diff];
  order.forEach((p, k) => {
    const ox = (k % 2) * hw, oy = Math.floor(k / 2) * hh;
    for (let y = 0; y < hh; y++) for (let x = 0; x < hw; x++) {
      const s = ((y * 2) * width + x * 2) * 4, d = ((oy + y) * width + ox + x) * 4;
      out[d] = p[s]; out[d + 1] = p[s + 1]; out[d + 2] = p[s + 2]; out[d + 3] = 255;
    }
  });
  writeFileSync(path, encodePng(width, height, out));
}

/** Temporal crop: live HDR | settled (truth) HDR | error map (red = chroma smear, yellow = luma lag, purple = disocclusion band). */
export function writeTemporalOverview(path, { width, height, live, settled, maps, band, exposure }) {
  const hw = Math.floor(width / 2), hh = Math.floor(height / 2), outW = hw * 3 + 8;
  const out = new Uint8Array(outW * hh * 4).fill(255);
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < hw; x++) {
      const i = (y * 2) * width + x * 2;
      const put = (k, c) => out.set([...c, 255], (y * outW + k * (hw + 4) + x) * 4);
      put(0, [0, 1, 2].map((c) => tonemap(live[i * 3 + c], exposure)));
      const s = [0, 1, 2].map((c) => tonemap(settled[i * 3 + c], exposure));
      put(1, s);
      const g = Math.round((s[0] + s[1] + s[2]) / 3 * 0.35);
      put(2, band?.[i] ? (maps.bandErr[i] ? [200, 0, 255] : [g + 25, g, g + 35]) : maps.mask[i] ? (maps.dC[i] > 0.06 ? [255, 40, 40] : [255, 220, 0]) : [g, g, g]);
    }
  }
  writeFileSync(path, encodePng(outW, hh, out));
}

export function writeTemporalCrop(path, { width, height, live, settled, maps, band, exposure }, bbox, { size = 96, scale = 3 } = {}) {
  const n = width * height;
  const toRgba = (hdr) => {
    const out = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) out.set([tonemap(hdr[i * 3], exposure), tonemap(hdr[i * 3 + 1], exposure), tonemap(hdr[i * 3 + 2], exposure), 255], i * 4);
    return out;
  };
  const a = toRgba(live), b = toRgba(settled), e = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const g = Math.round((b[i * 4] + b[i * 4 + 1] + b[i * 4 + 2]) / 3 * 0.35);
    let c = [g, g, g];
    if (band?.[i]) c = maps.bandErr[i] ? [200, 0, 255] : [g + 25, g, g + 35];
    else if (maps.mask[i]) c = maps.dC[i] > 0.06 ? [255, 40, 40] : [255, 220, 0];
    e.set([...c, 255], i * 4);
  }
  const cx = Math.round((bbox[0] + bbox[2]) / 2), cy = Math.round((bbox[1] + bbox[3]) / 2);
  const sx = cx - (size >> 1), sy = cy - (size >> 1);
  const pw = size * scale, gap = 4, outW = pw * 3 + gap * 2;
  const out = new Uint8Array(outW * pw * 4).fill(255);
  [a, b, e].forEach((p, k) => blit(out, outW, k * (pw + gap), 0, p, width, height, sx, sy, size, size, scale));
  writeFileSync(path, encodePng(outW, pw, out));
}

/** 4- or 5-panel crop around a finding: 1:1 source pixels enlarged `scale`x (nearest), panels side by side. */
export function writeCrop(path, panels, width, height, bbox, { size = 64, scale = 4 } = {}) {
  const cx = Math.round((bbox[0] + bbox[2]) / 2), cy = Math.round((bbox[1] + bbox[3]) / 2);
  const half = size >> 1;
  const sx = cx - half, sy = cy - half;
  const pw = size * scale, gap = 4;
  const list = [panels.hdr, panels.engine, panels.truth, panels.diff, ...(panels.owner ? [panels.owner] : [])];
  const outW = pw * list.length + gap * (list.length - 1), outH = pw;
  const out = new Uint8Array(outW * outH * 4).fill(255);
  list.forEach((p, k) => blit(out, outW, k * (pw + gap), 0, p, width, height, sx, sy, size, size, scale));
  writeFileSync(path, encodePng(outW, outH, out));
  return [sx, sy, sx + size - 1, sy + size - 1];
}

export function writeReport(dir, ledger) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ledger.json"), JSON.stringify(ledger, null, 2));
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  const badge = (s) => `<b class="${s}">${s}</b>`;
  const rows = ledger.poses.map((p) => `
    <section><h2>${esc(p.id)} ${badge(p.verdict.status)}</h2>
    ${p.invalidReasons?.length ? `<p class="INVALID">${p.invalidReasons.map(esc).join("<br>")}</p>` : ""}
    ${p.overview ? `<img class="ov" src="${esc(p.overview)}"><p class="legend">左上 引擎 HDR · 右上 引擎太阳可见度 · 左下 T0 真值 · 右下 差异（红=漏光 蓝=假阴影 黄=真值阴影边 青=引擎阴影边 紫=不评估）</p>` : ""}
    ${p.attribution ? `<p>归因 ${badge(p.attribution.status === "VALID" ? "PASS" : "INVALID")} ${p.attribution.gate ? `重组 ${esc(p.attribution.gate.matchFraction)}（max ${esc(p.attribution.gate.maxError)}）` : esc(p.attribution.reason ?? "")} · 主 owner <b>${esc(p.attribution.pose?.dominant ?? "—")}</b> ${esc(JSON.stringify(p.attribution.pose?.owners ?? {}))} · VSM 状态 ${esc(JSON.stringify(p.attribution.vsmStatus ?? {}))}</p>` : ""}
    ${(p.counterfactuals ?? []).map((c) => `<p>反事实 ${esc(c.id)}：${c.skipped ? esc(c.skipped) : `归因 ${esc(c.attributedPx)} px，消除后正确 ${esc(c.fixedPx)} px，一致率 <b>${esc(c.agreement)}</b>`}</p>`).join("")}
    ${p.temporal ? `<p>时域 ${badge(p.temporal.status === "VALID" ? "PASS" : "INVALID")} 主 owner <b>${esc(p.temporal.dominant ?? "—")}</b> ${esc(JSON.stringify(p.temporal.owners ?? {}))} · 最大速度 ${esc(p.temporal.maxVelocityPx ?? "")} px/帧${p.temporal.baseline ? ` · 零误报基线 ${esc(JSON.stringify(p.temporal.baseline))}` : ""}${p.temporal.missingPlanes?.length ? ` · 缺 ${esc(p.temporal.missingPlanes.join(","))}` : ""}</p>` : ""}
    ${p.convergenceCurve ? `<p>收敛曲线 ${esc(JSON.stringify(p.convergenceCurve))}</p>` : ""}
    ${p.t1 ? `<p>T1 物理真值 ${badge(p.t1.status === "VALID" ? "PASS" : "INVALID")} ${esc(p.t1.reason ?? "")} 往返 ${esc(JSON.stringify(p.t1.roundTrip ?? {}))} · ${p.t1.cached ? "缓存" : "新渲染"} ${esc(JSON.stringify(p.t1.renderSeconds ?? {}))} · 主 owner <b>${esc(p.t1.mainOwner ?? "—")}</b> ${esc(JSON.stringify(p.t1.ownersBySeed ?? {}))}${p.t1.rois?.length ? ` · ROI ${esc(JSON.stringify(p.t1.rois))}` : ""}</p>` : ""}
    ${p.t1?.overview ? `<img class="ov" src="${esc(p.t1.overview)}"><p class="legend">左 引擎 HDR · 中 T1 Cycles 真值 · 右 误差（红=过亮/漏光 S3 · 蓝=暗洞 S4 · 黑=纯黑 · 橙=块状马赛克 S2 · 紫=不评估）</p>` : ""}
    ${(p.physicalFindings ?? []).map((f) => `<figure><img src="${esc(f.crop)}"><figcaption>${esc(f.seed ?? "")} ${esc(f.kind)} · score ${esc(f.score)} · bbox ${esc(f.bbox.join(","))}${f.attribution ? ` · owner <b>${esc(f.attribution.owner)}</b> ${esc(JSON.stringify(f.attribution))}` : ""} · ${esc(JSON.stringify(f.detail))}<br>左 引擎 · 中 T1 真值 · 右 误差</figcaption></figure>`).join("")}
    ${(p.temporalFindings ?? []).map((f) => `<figure><img src="${esc(f.crop)}"><figcaption>${esc(f.kind)} · score ${esc(f.score)} · bbox ${esc(f.bbox.join(","))}${f.attribution ? ` · owner <b>${esc(f.attribution.owner)}</b> ${esc(JSON.stringify(f.attribution))}` : ""} · ${esc(JSON.stringify(f.detail))}<br>左 运动中 · 中 同位姿收敛真值 · 右 误差（红=色彩拖影 黄=亮度滞后 紫=去遮挡带）</figcaption></figure>`).join("")}
    <table><tr><th>检查</th><th>值</th><th>阈值</th><th>结果</th></tr>
    ${p.verdict.checks.map((c) => `<tr><td>${esc(c.key)}${c.seed ? ` <i>(${c.seed})</i>` : ""}</td><td>${esc(c.value ?? "")}</td><td>${c.max !== undefined ? "≤ " + c.max : c.min !== undefined ? "≥ " + c.min : ""}</td><td>${badge(c.status)}</td></tr>`).join("")}
    </table>
    ${(p.findings ?? []).map((f) => `<figure><img src="${esc(f.crop)}"><figcaption>${esc(f.kind)} · score ${esc(f.score)} · bbox ${esc(f.bbox.join(","))}${f.attribution ? ` · owner <b>${esc(f.attribution.dominant ?? "—")}</b> (${esc(f.attribution.dominantShare)}) ${esc(JSON.stringify(f.attribution.owners))}` : ""} · ${esc(JSON.stringify(f.detail))}</figcaption></figure>`).join("")}
    </section>`).join("");
  writeFileSync(join(dir, "report.html"), `<!doctype html><meta charset="utf-8"><title>${esc(ledger.case.id)}</title>
<style>body{font:13px system-ui;margin:16px;background:#111;color:#ddd}img.ov{max-width:100%}figure{margin:8px 0}figure img{image-rendering:pixelated;max-width:100%}
table{border-collapse:collapse}td,th{border:1px solid #444;padding:2px 6px}.PASS{color:#4c4}.FAIL{color:#f55}.INVALID{color:#fb0}.UNCOVERED{color:#d7f}.PENDING{color:#aaa}.INFO{color:#8af}.legend{color:#999}</style>
<h1>${esc(ledger.case.id)} · 原始诊断 ${badge(ledger.verdict)} · 产品裁决 ${badge(ledger.evidence?.decision?.status ?? "PENDING")}</h1>
<p>HEAD ${esc(ledger.run.head)} · ${esc(ledger.run.startedAt)} · ${esc(ledger.run.adapter ?? "")} · Chrome ${esc(ledger.run.chromeVersion ?? "")} · 阈值 v${esc(ledger.thresholds.version)} (${esc(ledger.thresholds.status)})</p>
${ledger.evidence ? `<p>期望 ${esc(ledger.evidence.expected.length)} · 实到 ${esc(ledger.evidence.actual.length)} · ${Object.entries(ledger.evidence.sets).map(([k, v]) => `${badge(k)} ${esc(v.length)}`).join(" · ")}${ledger.evidence.missing.length ? ` · 缺失 ${esc(ledger.evidence.missing.join(","))}` : ""}${ledger.evidence.duplicate.length ? ` · 重复 ${esc(ledger.evidence.duplicate.join(","))}` : ""}${ledger.evidence.unexpected.length ? ` · 意外 ${esc(ledger.evidence.unexpected.join(","))}` : ""}</p>` : ""}
${rows}`);
}
