// HTML reports for the GI effect tests.
//   writeReport(dir, metrics, poses)   layer 2/3 lab output (run.mjs)
//   node report.mjs --sun <gpu-oracle gi-sun-bounce JSON> [outDir]   layer 1
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const num = (v, d = 4) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(d) : v === null || v === undefined ? "—" : esc(v));
const rgb = (c) => (Array.isArray(c) ? `(${c.map((v) => num(v, 3)).join(", ")})` : "—");
const STYLE = `<style>
body{font:13px/1.45 system-ui,"Microsoft YaHei",sans-serif;margin:24px;background:#111;color:#ddd}
h1,h2,h3{color:#fff;font-weight:600}h2{margin-top:36px;border-bottom:1px solid #333;padding-bottom:4px}
table{border-collapse:collapse;margin:8px 0}td,th{border:1px solid #333;padding:3px 8px;text-align:left;vertical-align:top}
th{background:#1d1d1d}.pass{color:#5fd068}.fail{color:#ff6b6b;font-weight:600}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.grid figure{margin:0}.grid img{width:100%;display:block;border:1px solid #333}
figcaption{color:#aaa;font-size:12px;padding:2px 0}.swatch{display:inline-block;width:12px;height:12px;border:1px solid #555;vertical-align:middle;margin-right:4px}
svg{background:#181818;border:1px solid #333}.note{color:#999}
</style>`;

function verdictTable(verdicts) {
  return `<table><tr><th>组</th><th>检查项</th><th>实测</th><th>阈值</th><th>结果</th><th>说明</th></tr>${verdicts.map((v) =>
    `<tr><td>${esc(v.group)}</td><td>${esc(v.name)}</td><td>${num(v.value)}</td><td>${esc(v.limit)}</td><td class="${v.info ? "note" : v.pass ? "pass" : "fail"}">${v.info ? "参考" : v.pass ? "PASS" : "FAIL"}</td><td class="note">${esc(v.note ?? "")}</td></tr>`).join("")}</table>`;
}

function chart(title, series, { height = 140, width = 900, max = null } = {}) {
  const all = series.flatMap((s) => s.values.filter(Number.isFinite));
  const top = max ?? Math.max(1e-6, ...all);
  const n = Math.max(...series.map((s) => s.values.length), 2);
  const lines = series.map((s) => {
    const points = s.values.map((v, i) => (Number.isFinite(v) ? `${(i / (n - 1)) * width},${height - (Math.min(v, top) / top) * height}` : null)).filter(Boolean).join(" ");
    return `<polyline fill="none" stroke="${s.color}" stroke-width="1.5" points="${points}"/>`;
  }).join("");
  const legend = series.map((s) => `<span class="swatch" style="background:${s.color}"></span>${esc(s.name)}`).join(" &nbsp; ");
  return `<h3>${esc(title)}</h3><div>${legend} <span class="note">（纵轴上限 ${num(top, 4)}）</span></div><svg width="${width}" height="${height}">${lines}</svg>`;
}

function swatch(c, scale) {
  if (!Array.isArray(c)) return "";
  const s = (v) => Math.round(255 * Math.min(1, Math.max(0, v * scale) / (1 + Math.max(0, v * scale))) ** (1 / 2.2));
  return `<span class="swatch" style="background:rgb(${s(c[0])},${s(c[1])},${s(c[2])})"></span>`;
}

export async function writeReport(dir, metrics, poses) {
  const failed = metrics.verdicts.filter((v) => !v.pass).length;
  let html = `<!doctype html><meta charset="utf-8"><title>GI 效果测试 ${esc(metrics.scene)}</title>${STYLE}
<h1>GI 效果测试：${esc(metrics.scene)}（第 2、3 层）</h1>
<p>${esc(metrics.started)} → ${esc(metrics.ended ?? "")}；${metrics.quick ? "快速模式；" : ""}<b class="${failed ? "fail" : "pass"}">${failed ? `${failed} 项失败` : "全部通过"}</b>（共 ${metrics.verdicts.length} 项）。
光照：sky ×${num(metrics.lighting?.skyLuminanceScale, 2)}，太阳 ${metrics.lighting?.solarEnabled ? "开" : "关"}，环境 ${esc(metrics.lighting?.source ?? "")}。</p>
<h2>判定</h2>${verdictTable(metrics.verdicts)}
<p class="note">D 是 GI 输出的间接漫反射（线性 E/π），D 图用同一机位的同一曝光：全部光照 / 只有太阳（天空 0）/ 只有天空（太阳关）；洋红色 = 无支撑。“阴影区光色”= 关 GI 时最暗 35% 且反照率非黑的像素上 Σ最终画面 / Σ反照率。</p>`;
  for (const entry of metrics.poses) {
    const n = entry.name;
    const rays = Object.entries(entry.rays?.classes ?? {}).map(([k, v]) => `${esc(k)} ${num(v.fraction * 100, 1)}%（能量 ${num(v.energyShare * 100, 1)}%）`).join("；");
    const raysSun = Object.entries(entry.raysSun?.classes ?? {}).map(([k, v]) => `${esc(k)} ${num(v.energyShare * 100, 1)}%`).join("；");
    const scale = entry.dAll.scale;
    html += `<h2>机位 ${esc(n)}</h2><p class="note">位置 ${rgb(entry.position)} → ${rgb(entry.target)}；GI 就绪用时 ${num(entry.settle?.ms, 0)} ms</p>
<div class="grid">
<figure><img src="${n}-gi-off.png"><figcaption>最终画面，GI 关</figcaption></figure>
<figure><img src="${n}-gi-on.png"><figcaption>最终画面，GI 开</figcaption></figure>
<figure><img src="${n}-albedo.png"><figcaption>Base color</figcaption></figure>
<figure><img src="${n}-D-all.png"><figcaption>D 全部光照 ${swatch(entry.dAll.meanRgb, scale)} 均值 ${rgb(entry.dAll.meanRgb)}，R/B ${num(entry.dAll.redOverBlue, 3)}</figcaption></figure>
<figure><img src="${n}-D-sun.png"><figcaption>D 只有太阳 ${swatch(entry.dSun.meanRgb, scale)} ${rgb(entry.dSun.meanRgb)}，R/B ${num(entry.dSun.redOverBlue, 3)}</figcaption></figure>
<figure><img src="${n}-D-sky.png"><figcaption>D 只有天空 ${swatch(entry.dSky.meanRgb, scale)} ${rgb(entry.dSky.meanRgb)}，R/B ${num(entry.dSky.redOverBlue, 3)}</figcaption></figure>
</div>
<table>
<tr><th>D 亮度：全部 / 太阳 / 天空</th><td>${num(entry.dAll.meanLuminance)} / ${num(entry.dSun.meanLuminance)} / ${num(entry.dSky.meanLuminance)}（太阳占比 ${num(entry.dSun.meanLuminance / entry.dAll.meanLuminance, 3)}）</td></tr>
<tr><th>D 支撑率</th><td>${num(entry.dAll.supportedFraction)}</td></tr>
<tr><th>屏幕射线来源（全部光照）</th><td>${rays}</td></tr>
<tr><th>屏幕射线能量来源（只有太阳）</th><td>${raysSun}</td></tr>
<tr><th>GI 世界目录</th><td>${esc(JSON.stringify(entry.world?.lookup ?? null))}；world gather ${esc(JSON.stringify(entry.world?.gather ?? null))}</td></tr>
<tr><th>阴影区光色（GI 开 / 关）</th><td>${rgb(entry.shadow?.lightOn)} R/B ${num(entry.shadow?.redOverBlueOn, 3)} / ${rgb(entry.shadow?.lightOff)} R/B ${num(entry.shadow?.redOverBlueOff, 3)}；GI 提亮 ×${num(entry.shadow?.giGain, 3)}（像素占比 ${num(entry.shadow?.pixels, 3)}）</td></tr>
</table>`;
  }
  const st = metrics.motion.static;
  html += `<h2>稳定性</h2><p>静止 ${st?.frames ?? "—"} 帧：D 时域 CV ${num(st?.meanTemporalCv)}，CV &gt; 10% 的像素 ${num(st?.noisyFraction)}。</p>`;
  for (const kind of ["dolly", "pan"]) {
    const m = metrics.motion[kind];
    if (!m) continue;
    const label = kind === "dolly" ? "推移（沿回廊平移 6 m）" : "摇镜（±0.45 rad 往返）";
    html += `<h3>${label}</h3><p>D 闪烁像素 p95 ${num(m.flickerP95)}（均值 ${num(m.flickerMean)}）；运动中 Unknown brick 最多 ${m.maxUnknownBricks}（占 surface ${num(m.unknownBrickFraction)}）；每帧丢失支撑 ${num(m.lostSupportMean)}；
最终画面逐帧变化像素：GI 开 ${num(m.finalChangeMeanOn)} / GI 关 ${num(m.finalChangeMeanOff)}，GI 带来的额外变化 ${num(m.finalExcessChange)}。</p>
${chart("D 逐帧闪烁像素比例（> 20% 变化）", [{ name: "flicker", color: "#ff6b6b", values: m.frames.map((f) => f.flicker) }])}
${chart("D 平均亮度", [{ name: "luminance", color: "#f2c94c", values: m.frames.map((f) => f.luminance) }], { max: null })}
${chart("最终画面逐帧变化像素比例", [{ name: "GI 开", color: "#56ccf2", values: m.finalChangeOn }, { name: "GI 关", color: "#888", values: m.finalChangeOff }])}
${chart("Unknown brick（每 5 帧采样）", [{ name: "unknown", color: "#bb6bd9", values: m.frames.map((f) => f.unknown) }])}
<div class="grid">${[0, 25, 50, 75, 100, 125].filter((i) => i < (m.frames.length)).map((i) =>
      `<figure><img src="${kind}-gi-on-${String(i).padStart(3, "0")}.png"><figcaption>${kind} 第 ${i} 帧 GI 开</figcaption></figure>`).join("")}</div>`;
  }
  if (metrics.pageErrors?.length) html += `<h2>页面错误</h2><pre>${esc(metrics.pageErrors.join("\n"))}</pre>`;
  await writeFile(resolve(dir, "report.html"), html);
}

export async function writeSunReport(jsonPath, outDir) {
  const report = JSON.parse(await readFile(jsonPath, "utf8"));
  const s = report.summary;
  if (!s) throw new Error(`no summary in ${jsonPath}: ${report.error?.message}`);
  await mkdir(outDir, { recursive: true });
  for (const [name, url] of Object.entries(s.images ?? {})) {
    await writeFile(resolve(outDir, `${name}.png`), Buffer.from(String(url).split(",")[1], "base64"));
  }
  let html = `<!doctype html><meta charset="utf-8"><title>GI 太阳反弹效果测试</title>${STYLE}
<h1>GI 效果测试第 1 层：解析场景的太阳反弹与颜色</h1>
<p>${esc(s.scope)}<br>参考：${esc(s.reference)}<br>太阳 ${rgb(s.lighting.sun)}，天空 ${rgb(s.lighting.sky)}。
结果：<b class="${s.failures.length ? "fail" : "pass"}">${s.failures.length ? `${s.failures.length} 项失败` : "全部通过"}</b>。</p>
${s.failures.length ? `<ul>${s.failures.map((f) => `<li class="fail">${esc(f)}</li>`).join("")}</ul>` : ""}`;
  for (const scene of s.scenes) {
    html += `<h2>${esc(scene.name)}</h2><div class="grid">${["sun", "sky", "both"].map((c) =>
      `<figure><img src="${scene.name}-${c}-frame.png"><figcaption>${c}：最终画面</figcaption></figure>`).join("")}${["sun", "sky", "both"].map((c) =>
      `<figure><img src="${scene.name}-${c}-D.png"><figcaption>${c}：D（洋红 = 无支撑）</figcaption></figure>`).join("")}</div>
<table><tr><th>区域</th><th>光照</th><th>D 实测</th><th>参考</th><th>能量比</th><th>R/B 实测 / 参考</th><th>G/B 实测 / 参考</th><th>太阳占比 实测 / 参考</th></tr>`;
    scene.cases.sun.regions.forEach((_, index) => {
      for (const c of ["sun", "sky", "both"]) {
        const r = scene.cases[c].regions[index];
        html += `<tr><td>${esc(r.name)}</td><td>${c}</td><td>${rgb(r.measured)}</td><td>${rgb(r.reference)}</td><td>${num(r.energyRatio, 3)}</td><td>${num(r.redOverBlue.measured, 3)} / ${num(r.redOverBlue.reference, 3)}</td><td>${num(r.greenOverBlue.measured, 3)} / ${num(r.greenOverBlue.reference, 3)}</td><td>${r.sunShare ? `${num(r.sunShare.measured, 3)} / ${num(r.sunShare.reference, 3)}` : ""}</td></tr>`;
      }
    });
    html += `</table>`;
  }
  await writeFile(resolve(outDir, "report.html"), html);
  return resolve(outDir, "report.html");
}

if (process.argv[2] === "--sun") {
  const json = resolve(process.argv[3]);
  const out = resolve(process.argv[4] ?? resolve(dirname(json), "gi-sun-bounce-report"));
  console.log(await writeSunReport(json, out));
}
