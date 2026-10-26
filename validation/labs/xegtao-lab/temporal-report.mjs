import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const directory = resolve(process.argv[2]);
const report = JSON.parse(await readFile(resolve(directory, 'report.json'), 'utf8'));
if (!report.passed) throw new Error('A failed run cannot produce a passing quality report');
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const number = value => value.toFixed(7);
const percent = value => `${(100 * value).toFixed(2)}%`;
const images = new Map();
for (const result of report.study.results) {
  images.set(result.scenario.name, (await readFile(resolve(directory, `${result.scenario.name}.png`))).toString('base64'));
}
const sections = report.study.results.map(result => {
  const rows = result.regions.map(region => `<tr><td>${escape(region.name)}</td>
    <td>${number(region.rawAO.temporalRms)}</td><td>${number(region.finalAO.temporalRms)}</td>
    <td>${number(region.inputHDR.temporalRms)}</td><td>${number(region.historyHDR.temporalRms)}</td>
    <td>${number(region.sharpenedHDR.temporalRms)}</td>
    <td>${percent(region.coverage.mean)}</td><td>${percent(region.confidence.mean)}</td>
    <td>${region.resolve ? percent(region.resolve.currentAlpha.mean) : '—'}</td>
    <td>${region.resolve ? percent(region.resolve.outsideVarianceBox.mean) : '—'}</td>
    <td>${region.resolve ? percent(region.resolve.rectificationDistanceYCoCg.nonzeroFraction) : '—'}</td></tr>`).join('');
  return `<section id="${escape(result.scenario.name)}"><h2>${escape(result.scenario.name)}</h2>
    <p>预热 ${result.warmupFrames} 帧，测量 64 帧；全部 history valid。
    ${result.denoiseOracle ? `降噪源公式：${result.denoiseOracle.pixels.toLocaleString()} 像素，最大 ${result.denoiseOracle.max} LSB，超过 1 LSB：${result.denoiseOracle.overOneByte}。` : 'AO 关闭。'}</p>
    <div class="scroll"><table><thead><tr><th>ROI</th><th>Raw AO RMS</th><th>Final AO RMS</th>
    <th>Input HDR RMS</th><th>Pre-RCAS RMS</th><th>Post-RCAS RMS</th><th>Coverage</th><th>Confidence</th>
    <th>当前帧 α 均值</th><th>超方差盒比例</th><th>实际裁剪比例</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p>图前两列为第一个测量帧的 AO，恢复 raw working scale；后三列为逐像素线性 HDR 亮度时间 RMS ×20，统一量程，无自动对比度。2×最近邻显示。它不是 RGB 最终画面。</p>
    <img width="720" height="816" alt="AO 与时域波动诊断" src="data:image/png;base64,${images.get(result.scenario.name)}">
    <p class="note">${escape(result.note)}</p></section>`;
}).join('');
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>XeGTAO · 降噪与真实时域诊断</title><style>
body{margin:32px auto;padding:0 24px;max-width:1440px;background:#0c1220;color:#e5e7eb;font:15px/1.65 system-ui}
h1,h2{color:#fff}h1{font-size:28px}section{margin-top:38px;border-top:1px solid #374151;padding-top:10px}
a{color:#93c5fd}nav{display:flex;gap:16px;flex-wrap:wrap}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums}
th,td{padding:8px;text-align:right;white-space:nowrap;border-bottom:1px solid #374151}td:first-child,th:first-child{text-align:left}
img{max-width:100%;height:auto;border:1px solid #374151}.note{color:#a7b0bf}strong{color:#86efac}
</style><h1>XeGTAO · 降噪与真实时域诊断</h1>
<p><strong>真实生产图读取 + 固定源独立公式对照</strong> · ${escape(report.chrome.version)} · ${escape(report.hostGpu)}</p>
<p>完整 Bistro，1280×720，High / FP32 / 原 18 个 horizon samples / 1 遍 denoise / beta 1.2。未改变生产滤波、样本、锐化或历史策略。
前两场固定投影分离 AO 相位噪声，随后开关 AO、jitter，并做缓慢移动与停止。</p>
<p>空间降噪来源为 XeGTAO 的固定 MIT revision a5b1686c7ea37788eeb3576b5be47f7c03db532c。
XeGTAO 演示外接 Intel TAA；本项目现有 Native Temporal 来自 AMD，不能把两者称为相同的时间滤波。
Resolve 探针用同帧真实 bindings 在生产 Resolve 前重放 ROI，删除全部 history stores，只记录 α / 裁剪 / 锁。</p>
<p>时间 RMS 测量波动，不直接测量正确性；jitter / 移动场景包含真实材质、几何变化。AO 开关的方差不能直接相减当作纯 AO 方差。
慢移不是运动补偿误差或拖影资格；尚无 ray-traced ground truth。静态梯度也不能单独证明细节正确。</p>
<nav>${report.study.results.map(result => `<a href="#${escape(result.scenario.name)}">${escape(result.scenario.name)}</a>`).join('')}</nav>
${sections}</html>`;
await writeFile(resolve(directory, 'quality.html'), html);
console.log(resolve(directory, 'quality.html'));
