import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { validateAnswers } from "../../../engine/tests/oracle/k-cal0-stream-gpu.mjs";
import { clockInvalidReason } from "./gpu-clock.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const oracleHash = hash(readFileSync(new URL("../../../engine/tests/oracle/k-cal0-stream-gpu.mjs", import.meta.url)));
export const CALIBRATION_PROTOCOL = "eengine-k-cal0-calibration-v2";

export function deviceKey({ adapter, chromeVersion, driverVersion, timestampQuery }) {
  if (!timestampQuery || !chromeVersion || !adapter?.vendor || !(adapter.device || adapter.description)) return null;
  return hash(JSON.stringify([adapter.vendor, adapter.architecture ?? "", adapter.device ?? "", adapter.description ?? "",
    chromeVersion, driverVersion ?? null, oracleHash]));
}

export function validCalibration(record, key) {
  if (!key || record?.protocol !== CALIBRATION_PROTOCOL || record.deviceKey !== key || record.status !== "PASS" ||
      record.quantized !== false || !(Number(record.tickGcdNs) > 0 && Number(record.tickGcdNs) < 1000)) return false;
  if (record.oracleSha256 !== oracleHash || deviceKey({ adapter: record.adapter, chromeVersion: record.chromeVersion,
    driverVersion: record.clock?.before?.driverVersion, timestampQuery: record.device?.features?.includes("timestamp-query") }) !== key) return false;
  try { validateAnswers(record.answers); } catch { return false; }
  const samples = record.clock?.samples;
  if (!Array.isArray(samples) || samples.length < 2 || clockInvalidReason(record.clock) ||
      samples.some((sample) => sample.driverVersion !== record.clock.before?.driverVersion ||
        (record.adapter.description && sample.name !== record.adapter.description))) return false;
  const { streamCopy, streamTriad, fp32Fma, pipeXu } = record.kernels ?? {};
  const fits = (kernel, count, rate, scale) => {
    if (![kernel?.medianMs, count, rate].every((value) => Number.isFinite(value) && value > 0)) return false;
    const lower = (kernel.medianMs - 0.00005) * (rate - 0.005) * scale;
    const upper = (kernel.medianMs + 0.00005) * (rate + 0.005) * scale;
    return lower <= count && count <= upper;
  };
  return fits(streamCopy, streamCopy?.bytesPerDispatch, streamCopy?.bandwidthGBps, 1e6) &&
    fits(streamTriad, streamTriad?.bytesPerDispatch, streamTriad?.bandwidthGBps, 1e6) &&
    fits(fp32Fma, fp32Fma?.flopsPerDispatch, fp32Fma?.tflops, 1e9) &&
    fits(pipeXu, pipeXu?.opsPerDispatch, pipeXu?.gopsPs, 1e6) &&
    record.effectiveBandwidthGBps === Math.max(streamCopy.bandwidthGBps, streamTriad.bandwidthGBps) &&
    record.effectiveFp32Tflops === fp32Fma.tflops && record.effectiveXuGopsPs === pipeXu.gopsPs;
}

export function rendererSnapshot() {
  const renderer = globalThis.__EENGINE_ECP__?.renderer;
  const device = renderer?.device;
  if (!device) throw new Error("render device unavailable");
  const info = device.adapterInfo ?? renderer.adapter_info;
  const adapter = info ? { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description } : null;
  const limits = {};
  for (const key of ["maxComputeWorkgroupSizeX", "maxComputeInvocationsPerWorkgroup", "maxStorageBufferBindingSize", "maxStorageBuffersPerShaderStage"]) {
    limits[key] = device.limits[key];
  }
  return { adapter, limits, features: [...device.features].sort(), timestampQuery: device.features.has("timestamp-query") };
}
