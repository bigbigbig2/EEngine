import test from "node:test";
import assert from "node:assert/strict";
import {
  VSM_ATTRIBUTE_OPAQUE_SW_BIT,
  VSM_SW_RASTER_MAX_SPAN_TEXELS,
  VSM_SW_RASTER_MAX_BBOX_AREA,
  VSM_RASTER_STATUS_SW_INCIDENCES_OFFSET,
  VSM_RASTER_STATUS_HW_INCIDENCES_OFFSET,
  planVsmSwRasterCapacity
} from "../../.test-dist/gpu/GpuVsmGeometryAbi.js";
import { VSM_PAGE_SIZE, VSM_BORDER } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
import { vsmTriangleStreamWgsl } from "../../.test-dist/shaders/vsm/vsm_geometry.js";
import {
  VSM_ATLAS_SW_FLUSH_WGSL,
  VSM_SEED_DYNAMIC_SW_FROM_STATIC_WGSL
} from "../../.test-dist/shaders/vsm/vsm_atlas_raster.js";

test("planVsmSwRasterCapacity sizes L2-resident unified and separated pools accurately", () => {
  const pitch = VSM_PAGE_SIZE + VSM_BORDER * 2;
  assert.equal(VSM_BORDER, 0);
  assert.equal(pitch, 64);
  const pageTexels = pitch * pitch;
  assert.equal(pageTexels, 4096);

  const unified = planVsmSwRasterCapacity(48, VSM_PAGE_SIZE, VSM_BORDER, false, 24 * 1024 * 1024, 128 * 1024 * 1024);
  assert.equal(unified.enabled, true);
  assert.equal(unified.swPageCapacity, 48);
  assert.equal(unified.layers, 1);
  assert.equal(unified.layerStrideWords, 0);
  assert.equal(unified.bufferBytes, 48 * 4096 * 4);

  const separated = planVsmSwRasterCapacity(
    48,
    VSM_PAGE_SIZE,
    VSM_BORDER,
    true,
    24 * 1024 * 1024,
    128 * 1024 * 1024
  );
  assert.equal(separated.enabled, true);
  assert.equal(separated.swPageCapacity, 48);
  assert.equal(separated.layers, 2);
  assert.equal(separated.layerStrideWords, 48 * 4096);
  assert.equal(separated.bufferBytes, 2 * 48 * 4096 * 4);
});

test("planVsmSwRasterCapacity bounds partial budgets and disables cleanly when too small", () => {
  const tiny = planVsmSwRasterCapacity(2, VSM_PAGE_SIZE, VSM_BORDER, false, 1024, 128 * 1024 * 1024);
  assert.equal(tiny.enabled, false);
  assert.equal(tiny.swPageCapacity, 0);
  assert.equal(tiny.bufferBytes, 16);

  const partial = planVsmSwRasterCapacity(2048, VSM_PAGE_SIZE, VSM_BORDER, false, 100_000, 128 * 1024 * 1024);
  assert.equal(partial.enabled, true);
  assert.equal(partial.swPageCapacity, 6);
  assert.equal(partial.bufferBytes, 6 * 4096 * 4);

  const limitCapped = planVsmSwRasterCapacity(2048, VSM_PAGE_SIZE, VSM_BORDER, true, 64 * 1024 * 1024, 200_000);
  assert.equal(limitCapped.enabled, true);
  assert.equal(limitCapped.swPageCapacity, 6);
  assert.equal(limitCapped.bufferBytes, 2 * 6 * 4096 * 4);
});

test("VSM SW raster ABI constants and WGSL entry points stay aligned", () => {
  assert.equal(VSM_ATTRIBUTE_OPAQUE_SW_BIT, 0x80000000);
  assert.equal(VSM_SW_RASTER_MAX_SPAN_TEXELS, 32);
  assert.equal(VSM_SW_RASTER_MAX_BBOX_AREA, 256);
  assert.equal(VSM_RASTER_STATUS_SW_INCIDENCES_OFFSET, 72);
  assert.equal(VSM_RASTER_STATUS_HW_INCIDENCES_OFFSET, 76);

  const wgsl = vsmTriangleStreamWgsl(1, 2, true, false);
  assert.match(wgsl, /fn clear_sw_depth\(/);
  assert.match(wgsl, /fn vsm_sw_raster_triangle\(/);
  assert.match(wgsl, /atomicMax\(&sw_depth\[/);
  assert.match(wgsl, /var<workgroup> wg_lx: array<f32, 256>/);
  assert.match(wgsl, /sw_incidences: atomic<u32>/);
  assert.match(wgsl, /hw_incidences: atomic<u32>/);

  assert.match(VSM_ATLAS_SW_FLUSH_WGSL, /fn flush_sw_page\(/);
  assert.match(VSM_ATLAS_SW_FLUSH_WGSL, /fn flush_sw_depth\(/);
  assert.match(VSM_SEED_DYNAMIC_SW_FROM_STATIC_WGSL, /fn seed_dynamic_sw\(/);
  assert.match(VSM_SEED_DYNAMIC_SW_FROM_STATIC_WGSL, /max\(static_d, cur_dyn\)/);
});
