/**
 * Card H2 (VSM 2.0): Packed Single-Binding Culling & Classification Aux Buffer (`vsm_cull_aux`).
 *
 * Packs four GPU products into one contiguous storage buffer (so `ShadowMeshletBounds` stays at
 * 5 <= 15 storage bindings):
 *   1. Header (16 u32)
 *   2. 6-level 2-bit Hierarchical Page Bitmask (HPB) per clip level (13.36 KiB @ 10 clips)
 *   3. SMRT search-envelope dilated 8x4 ReceiverMask per virtual page (~160 KiB)
 *   4. SMRT conservatively dilated deepest receiver light.z (`receiver_min_rz`, ~160 KiB)
 *   5. Incremental static-slot 8x8 conservative Min/Max PageHZB (1.00 MiB @ 4096 slots)
 *
 * Also consumed by Pillar 1 (`SunShadowPass`) 8x4 tile classifier to short-circuit 70-80%
 * fully-lit / fully-umbra tiles before launching `Merged-CWBVH-8` shadow rays.
 */
import {
  VSM_CULL_AUX_HEADER_WORDS,
  VSM_DEPTH_DEFERRAL_WGSL,
  VSM_HPB_MIP_WORD_OFFSETS,
  VSM_HPB_WORDS_PER_CLIP,
  VSM_MAX_CLIP_LEVELS,
  VSM_PAGE_HZB_AXIS,
  VSM_PAGE_HZB_WORDS_PER_SLOT,
  VSM_PAGE_SIZE
} from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_WORK_WGSL } from "../../gpu/GpuVsmAdmissionAbi.js";
import { VSM_RASTER_COMPLETION_WGSL } from "../../gpu/GpuVsmGeometryAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";
import { VSM_PAGE_FLAG_DYNAMIC_ONLY } from "./vsm_foliage_wpo.js";

/**
 * Pure CPU exact mirror of cross-page 8x4 ReceiverMask SMRT search-envelope dilation.
 * Used by Card H2 unit tests to prove 0 px oblique canopy clipping across page borders.
 */
export function dilateSmrtReceiverMaskCpu(
  rawMasks: Uint32Array,
  pagesPerAxis: number,
  dilateSubCellsX: number,
  dilateSubCellsY: number
): Uint32Array {
  const count = pagesPerAxis * pagesPerAxis;
  const out = new Uint32Array(count);
  const rx = Math.max(0, Math.min(8, Math.floor(dilateSubCellsX)));
  const ry = Math.max(0, Math.min(4, Math.floor(dilateSubCellsY)));

  for (let py = 0; py < pagesPerAxis; py++) {
    for (let px = 0; px < pagesPerAxis; px++) {
      const srcMask = rawMasks[py * pagesPerAxis + px]! >>> 0;
      if (srcMask === 0) {
        continue;
      }
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 8; sx++) {
          if (((srcMask >>> (sy * 8 + sx)) & 1) === 0) {
            continue;
          }
          for (let dy = -ry; dy <= ry; dy++) {
            const ny = sy + dy;
            let tpy = py;
            let tsy = ny;
            if (tsy < 0) {
              tpy = (py + pagesPerAxis - 1) % pagesPerAxis;
              tsy += 4;
            } else if (tsy >= 4) {
              tpy = (py + 1) % pagesPerAxis;
              tsy -= 4;
            }
            for (let dx = -rx; dx <= rx; dx++) {
              const nx = sx + dx;
              let tpx = px;
              let tsx = nx;
              if (tsx < 0) {
                tpx = (px + pagesPerAxis - 1) % pagesPerAxis;
                tsx += 8;
              } else if (tsx >= 8) {
                tpx = (px + 1) % pagesPerAxis;
                tsx -= 8;
              }
              const targetPage = tpy * pagesPerAxis + tpx;
              out[targetPage] = (out[targetPage]! | (1 << (tsy * 8 + tsx))) >>> 0;
            }
          }
        }
      }
    }
  }
  return out;
}

/**
 * Shared read-only `vsm_cull_aux` WGSL query helpers (consumed by `ShadowMeshletBounds`
 * and `SunShadowPass` tile classifier). Assumes `vsm_cull_aux: array<u32>` is bound.
 */
export function vsmCullAuxReadWgsl(bufferIdent = "vsm_cull_aux"): string {
  return /* wgsl */ `
const VSM_CULL_AUX_HEADER_WORDS: u32 = ${VSM_CULL_AUX_HEADER_WORDS}u;
const VSM_HPB_WORDS_PER_CLIP: u32 = ${VSM_HPB_WORDS_PER_CLIP}u;
const VSM_PAGE_HZB_WORDS_PER_SLOT: u32 = ${VSM_PAGE_HZB_WORDS_PER_SLOT}u;

fn vsm_cull_aux_valid() -> bool {
  return arrayLength(&${bufferIdent}) >= VSM_CULL_AUX_HEADER_WORDS && (${bufferIdent}[11] & 1u) != 0u;
}

fn vsm_cull_aux_hzb_valid() -> bool {
  return arrayLength(&${bufferIdent}) >= VSM_CULL_AUX_HEADER_WORDS && (${bufferIdent}[11] & 4u) != 0u;
}

fn vsm_cull_aux_hpb_mip_offset(mip: u32) -> u32 {
  switch (mip) {
    case 0u: { return ${VSM_HPB_MIP_WORD_OFFSETS[0]}u; }
    case 1u: { return ${VSM_HPB_MIP_WORD_OFFSETS[1]}u; }
    case 2u: { return ${VSM_HPB_MIP_WORD_OFFSETS[2]}u; }
    case 3u: { return ${VSM_HPB_MIP_WORD_OFFSETS[3]}u; }
    case 4u: { return ${VSM_HPB_MIP_WORD_OFFSETS[4]}u; }
    default: { return ${VSM_HPB_MIP_WORD_OFFSETS[5]}u; }
  }
}

fn vsm_cull_aux_coarse_dirty(clip: u32) -> u32 {
  let word_idx = ${bufferIdent}[4] + clip * VSM_HPB_WORDS_PER_CLIP + ${VSM_HPB_MIP_WORD_OFFSETS[5]}u;
  if (word_idx >= arrayLength(&${bufferIdent})) {
    return 3u;
  }
  return (${bufferIdent}[word_idx] >> 8u) & 3u;
}

fn vsm_cull_aux_read_hpb(clip: u32, mip: u32, sx: u32, sy: u32) -> u32 {
  let hpb_base = ${bufferIdent}[4] + clip * VSM_HPB_WORDS_PER_CLIP + vsm_cull_aux_hpb_mip_offset(mip);
  let axis = max(1u, 64u >> mip);
  let cell = (sy & (axis - 1u)) * axis + (sx & (axis - 1u));
  let word_idx = hpb_base + (cell >> 4u);
  if (word_idx >= arrayLength(&${bufferIdent})) {
    return 3u;
  }
  return (${bufferIdent}[word_idx] >> ((cell & 15u) << 1u)) & 3u;
}

// Conservative 2-bit HPB footprint test: returns bitmask of dirty types overlapping [lo, hi] storage pages.
fn vsm_cull_aux_hpb_overlap(clip: u32, lo: vec2i, hi: vec2i, pages: u32) -> u32 {
  let span = max(hi - lo + vec2i(1), vec2i(1));
  let max_span = u32(max(span.x, span.y));
  var mip = 0u;
  if (max_span > 32u) {
    mip = 5u;
  } else if (max_span > 16u) {
    mip = 4u;
  } else if (max_span > 8u) {
    mip = 3u;
  } else if (max_span > 4u) {
    mip = 2u;
  } else if (max_span > 2u) {
    mip = 1u;
  }
  let m_lo = vec2i(floor(vec2f(lo) / f32(1u << mip)));
  let m_hi = vec2i(floor(vec2f(hi) / f32(1u << mip)));
  let axis = max(1u, pages >> mip);
  var mask = 0u;
  let max_steps = 4;
  let sx_end = min(m_hi.x, m_lo.x + max_steps - 1);
  let sy_end = min(m_hi.y, m_lo.y + max_steps - 1);
  for (var y = m_lo.y; y <= sy_end; y++) {
    let wy = u32(((y % i32(axis)) + i32(axis)) % i32(axis));
    for (var x = m_lo.x; x <= sx_end; x++) {
      let wx = u32(((x % i32(axis)) + i32(axis)) % i32(axis));
      mask |= vsm_cull_aux_read_hpb(clip, mip, wx, wy);
    }
  }
  return mask;
}

fn vsm_cull_aux_dilated_mask(virtual_page: u32) -> u32 {
  let base = ${bufferIdent}[5];
  let idx = base + virtual_page;
  if (idx >= arrayLength(&${bufferIdent})) {
    return 0xffffffffu;
  }
  return ${bufferIdent}[idx];
}

fn vsm_cull_aux_dilated_max_light_z_ordered(virtual_page: u32) -> u32 {
  let base = ${bufferIdent}[6];
  let idx = base + virtual_page;
  if (idx >= arrayLength(&${bufferIdent})) {
    return 0u;
  }
  return ${bufferIdent}[idx];
}

// Reads conservative (min_rz, max_rz) for an 8x8 texel block (bx, by in 0..7) inside a 64x64 physical slot.
fn vsm_cull_aux_page_hzb_minmax(slot: u32, bx: u32, by: u32) -> vec2f {
  let base = ${bufferIdent}[7];
  let idx = base + slot * VSM_PAGE_HZB_WORDS_PER_SLOT + (by & 7u) * 8u + (bx & 7u);
  if (idx >= arrayLength(&${bufferIdent})) {
    return vec2f(0.0, 1.0);
  }
  return unpack2x16unorm(${bufferIdent}[idx]);
}

// Reads conservative whole-page (min_rz, max_rz) across all 64x64 texels of a physical slot (word 64).
fn vsm_cull_aux_page_slot_minmax(slot: u32) -> vec2f {
  let base = ${bufferIdent}[7];
  let idx = base + slot * VSM_PAGE_HZB_WORDS_PER_SLOT + 64u;
  if (idx >= arrayLength(&${bufferIdent})) {
    return vec2f(0.0, 1.0);
  }
  return unpack2x16unorm(${bufferIdent}[idx]);
}
`;
}

/**
 * Compute pipelines that populate `vsm_cull_aux`:
 *   1. `clear_hpb_and_header` — writes 16-word header & clears HPB words (13.36 KiB).
 *   2. `scatter_hpb_dirty` — scatters dirty page bits from `allocation` into HPB mip 0.
 *   3. `reduce_hpb_mips` — reduces HPB mip 0 -> 1..5 (1 WG per clip level).
 *   4. `dilate_smrt_receiver_mask` — cross-page bit-operation SMRT search-envelope dilation of
 *      8x4 ReceiverMask + conservative receiver max light.z (`receiver_min_rz`).
 *   5. `build_page_hzb` — incremental 8x8 Min/Max PageHZB over the <= 48 committed dirty slots.
 */
export const VSM_CULL_AUX_BUILD_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${VSM_PAGE_WORK_WGSL}
${VSM_DEPTH_DEFERRAL_WGSL}

struct CullAuxConstants {
  header_0: vec4u, // clipLevels, pagesPerAxis, virtualEntryCount, residentSlots
  offsets: vec4u,  // hpbOffset, dilatedMaskOffset, dilatedDepthOffset, pageHzbOffset
  control: vec4u,  // generation, atlasPagesPerAxis, smrtDilatePacked (rx | ry<<8), flags
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
};

@group(0) @binding(0) var<uniform> aux_constants: CullAuxConstants;
@group(0) @binding(1) var<storage, read> aux_allocation: VsmAllocation;
@group(0) @binding(2) var<storage, read> aux_receiver_planes: array<u32>;
@group(0) @binding(3) var<storage, read> aux_depth_range: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> aux_out: array<atomic<u32>>;

@compute @workgroup_size(64)
fn clear_hpb_and_header(@builtin(global_invocation_id) id: vec3u) {
  let clip_levels = aux_constants.header_0.x;
  let hpb_offset = aux_constants.offsets.x;
  let hpb_words = clip_levels * ${VSM_HPB_WORDS_PER_CLIP}u;
  if (id.x == 0u) {
    atomicStore(&aux_out[0], aux_constants.header_0.x);
    atomicStore(&aux_out[1], aux_constants.header_0.y);
    atomicStore(&aux_out[2], aux_constants.header_0.z);
    atomicStore(&aux_out[3], aux_constants.header_0.w);
    atomicStore(&aux_out[4], aux_constants.offsets.x);
    atomicStore(&aux_out[5], aux_constants.offsets.y);
    atomicStore(&aux_out[6], aux_constants.offsets.z);
    atomicStore(&aux_out[7], aux_constants.offsets.w);
    let dr = aux_depth_range[0];
    atomicStore(&aux_out[8], bitcast<u32>(dr.x));
    atomicStore(&aux_out[9], bitcast<u32>(dr.y));
    atomicStore(&aux_out[10], bitcast<u32>(dr.z));
    let depth_valid = select(0u, 2u, dr.w != 0.0);
    let existing_hzb = atomicLoad(&aux_out[11]) & 4u;
    atomicStore(&aux_out[11], 1u | depth_valid | existing_hzb | (aux_constants.control.w&8u));
    atomicStore(&aux_out[12], aux_constants.control.x);
    atomicStore(&aux_out[13], aux_constants.control.y);
    atomicStore(&aux_out[14], aux_constants.control.z);
    atomicStore(&aux_out[15], aux_allocation.written);
  }
  if (id.x < hpb_words) {
    atomicStore(&aux_out[hpb_offset + id.x], 0u);
  }
}

@compute @workgroup_size(64)
fn scatter_hpb_dirty(@builtin(global_invocation_id) id: vec3u) {
  let written = min(aux_allocation.written, arrayLength(&aux_allocation.records));
  if (id.x >= written) {
    return;
  }
  let work = aux_allocation.records[id.x];
  if (work.generation != aux_constants.control.x || (work.flags & 2u) == 0u) {
    return;
  }
  let pages = aux_constants.header_0.y;
  let coord = vsm_page_entry_coordinates(work.virtual_page, pages);
  if (coord.x >= aux_constants.header_0.x) {
    return;
  }
  let bits2 = select(1u, 2u, (work.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u) != 0u);
  let clip_base = aux_constants.offsets.x + coord.x * ${VSM_HPB_WORDS_PER_CLIP}u;
  if (coord.y == 0u) {
    let cell = coord.w * 64u + coord.z;
    atomicOr(&aux_out[clip_base + (cell >> 4u)], bits2 << ((cell & 15u) << 1u));
  } else {
    // Coarse mip-5 dirty page marks bits 8..9 + L5/L4 summary so coarse casters are never fine-culled.
    atomicOr(&aux_out[clip_base + ${VSM_HPB_MIP_WORD_OFFSETS[5]}u], 0xffu | (bits2 << 8u));
    atomicOr(&aux_out[clip_base + ${VSM_HPB_MIP_WORD_OFFSETS[4]}u], 0xffffffffu);
  }
}

// 1 workgroup per clip level reduces L0 (256 u32) -> L1 (64) -> L2 (16) -> L3 (4) -> L4 (1) -> L5 (1).
fn hpb_reduce_2x2_pair(row0: u32, row1: u32) -> u32 {
  let merged = row0 | row1;
  var out = 0u;
  for (var i = 0u; i < 8u; i++) {
    let pair = ((merged >> (i * 4u)) | (merged >> (i * 4u + 2u))) & 3u;
    out |= pair << (i * 2u);
  }
  return out;
}

@compute @workgroup_size(64)
fn reduce_hpb_mips(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let clip = wg.x;
  if (clip >= aux_constants.header_0.x) {
    return;
  }
  let base = aux_constants.offsets.x + clip * ${VSM_HPB_WORDS_PER_CLIP}u;
  // L0 (64x64, 4 words/row) -> L1 (32x32, 2 words/row, 64 words total)
  {
    let l1_row = lane >> 1u;
    let l1_col_w = lane & 1u;
    let r0 = l1_row * 2u;
    let r1 = r0 + 1u;
    let a0 = atomicLoad(&aux_out[base + r0 * 4u + l1_col_w * 2u]);
    let b0 = atomicLoad(&aux_out[base + r0 * 4u + l1_col_w * 2u + 1u]);
    let a1 = atomicLoad(&aux_out[base + r1 * 4u + l1_col_w * 2u]);
    let b1 = atomicLoad(&aux_out[base + r1 * 4u + l1_col_w * 2u + 1u]);
    let lo16 = hpb_reduce_2x2_pair(a0, a1);
    let hi16 = hpb_reduce_2x2_pair(b0, b1);
    atomicStore(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[1]}u + lane], lo16 | (hi16 << 16u));
  }
  workgroupBarrier();
  // L1 (32x32, 2 words/row) -> L2 (16x16, 1 word/row, 16 words)
  if (lane < 16u) {
    let r0 = lane * 2u;
    let r1 = r0 + 1u;
    let a0 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[1]}u + r0 * 2u]);
    let b0 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[1]}u + r0 * 2u + 1u]);
    let a1 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[1]}u + r1 * 2u]);
    let b1 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[1]}u + r1 * 2u + 1u]);
    atomicStore(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[2]}u + lane], hpb_reduce_2x2_pair(a0, a1) | (hpb_reduce_2x2_pair(b0, b1) << 16u));
  }
  workgroupBarrier();
  // L2 (16x16, 1 word/row) -> L3 (8x8, 4 words)
  if (lane < 4u) {
    let r0 = lane * 4u;
    let w0 = hpb_reduce_2x2_pair(
      atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[2]}u + r0]),
      atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[2]}u + r0 + 1u])
    );
    let w1 = hpb_reduce_2x2_pair(
      atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[2]}u + r0 + 2u]),
      atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[2]}u + r0 + 3u])
    );
    atomicStore(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[3]}u + lane], w0 | (w1 << 16u));
  }
  workgroupBarrier();
  // L3 (4 words) -> L4 (1 word) -> L5 (1 word)
  if (lane == 0u) {
    let p0 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[3]}u + 0u]);
    let p1 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[3]}u + 1u]);
    let p2 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[3]}u + 2u]);
    let p3 = atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[3]}u + 3u]);
    let l4_lo = hpb_reduce_2x2_pair(p0 & 0xffffu, p0 >> 16u) | (hpb_reduce_2x2_pair(p1 & 0xffffu, p1 >> 16u) << 8u);
    let l4_hi = hpb_reduce_2x2_pair(p2 & 0xffffu, p2 >> 16u) | (hpb_reduce_2x2_pair(p3 & 0xffffu, p3 >> 16u) << 8u);
    let l4 = l4_lo | (l4_hi << 16u) | atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[4]}u]);
    atomicStore(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[4]}u], l4);
    let l5_r0 = hpb_reduce_2x2_pair(l4 & 0xffu, (l4 >> 8u) & 0xffu) & 0xfu;
    let l5_r1 = hpb_reduce_2x2_pair((l4 >> 16u) & 0xffu, (l4 >> 24u) & 0xffu) & 0xfu;
    let l5 = l5_r0 | (l5_r1 << 4u) | atomicLoad(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[5]}u]);
    atomicStore(&aux_out[base + ${VSM_HPB_MIP_WORD_OFFSETS[5]}u], l5);
  }
}

// Cross-page bit-operation SMRT search-envelope dilation of 8x4 ReceiverMask + deepest receiver light.z.
// 1 thread per virtual entry gathers conservatively from the 3x3 neighbor pages in O(1) bit ops (0 atomics!).
fn smrt_shift_row_mask(row8: u32, dx: i32) -> u32 {
  if (dx == 0) { return row8 & 0xffu; }
  if (dx > 0) { return (row8 << u32(dx)) & 0xffu; }
  return (row8 >> u32(-dx)) & 0xffu;
}

@compute @workgroup_size(64)
fn dilate_smrt_receiver_mask(@builtin(global_invocation_id) id: vec3u) {
  let entries = aux_constants.header_0.z;
  if (id.x >= entries) {
    return;
  }
  let pages = aux_constants.header_0.y;
  let coord = vsm_page_entry_coordinates(id.x, pages);
  let mask_out_idx = aux_constants.offsets.y + id.x;
  let depth_out_idx = aux_constants.offsets.z + id.x;
  if (coord.y != 0u || coord.x >= aux_constants.header_0.x) {
    // Coarse mip-5 pages never sub-cell cull.
    atomicStore(&aux_out[mask_out_idx], 0xffffffffu);
    atomicStore(&aux_out[depth_out_idx], 0u);
    return;
  }

  let rx = i32(min(aux_constants.control.z & 0xffu, 4u));
  let ry = i32(min((aux_constants.control.z >> 8u) & 0xffu, 2u));
  let clip = aux_constants.clips[coord.x];
  let window_min = vsm_window_minimum(clip, 0u, pages);
  let world_x = window_min.x + i32(vsm_floor_mod(i32(coord.z) - window_min.x, pages));
  let world_y = window_min.y + i32(vsm_floor_mod(i32(coord.w) - window_min.y, pages));

  let depth_plane = entries;
  let mask_plane = entries * 2u;

  var dilated_mask = 0u;
  var max_depth_ord = 0u;

  for (var npy = -1; npy <= 1; npy++) {
    for (var npx = -1; npx <= 1; npx++) {
      let nw = vec2i(world_x + npx, world_y + npy);
      if (!vsm_world_in_window(nw, clip, 0u, pages)) {
        continue;
      }
      let n_entry = vsm_world_page_entry_index(coord.x, 0u, nw, pages);
      let n_mask = aux_receiver_planes[mask_plane + n_entry];
      if (n_mask == 0u) {
        continue;
      }
      let n_depth = aux_receiver_planes[depth_plane + n_entry];
      if (n_depth > max_depth_ord) {
        max_depth_ord = n_depth;
      }
      // Dilate every 8-bit row of neighbor (npx, npy) into target page (0, 0).
      for (var src_y = 0; src_y < 4; src_y++) {
        let row8 = (n_mask >> u32(src_y * 8)) & 0xffu;
        if (row8 == 0u) {
          continue;
        }
        // Horizontal dilation of 8-bit row by +-rx shifted by npx * 8 into target [0..7].
        var expanded_row = 0u;
        for (var dx = -rx; dx <= rx; dx++) {
          let shift = npx * 8 + dx;
          if (shift > -8 && shift < 8) {
            expanded_row |= smrt_shift_row_mask(row8, shift);
          }
        }
        if (expanded_row == 0u) {
          continue;
        }
        for (var dy = -ry; dy <= ry; dy++) {
          let ty = npy * 4 + src_y + dy;
          if (ty >= 0 && ty < 4) {
            dilated_mask |= expanded_row << u32(ty * 8);
          }
        }
      }
    }
  }

  atomicStore(&aux_out[mask_out_idx], dilated_mask);
  atomicStore(&aux_out[depth_out_idx], max_depth_ord);
}
`;

/**
 * Incremental 8x8 conservative Min/Max PageHZB builder (1 workgroup per newly committed dirty slot).
 * Each thread reduces one 8x8 texel block inside a 64x64 borderless physical slot into pack2x16unorm(min_rz, max_rz).
 */
export const VSM_PAGE_HZB_BUILD_WGSL = /* wgsl */ `
${VSM_PAGE_WORK_WGSL}
${VSM_RASTER_COMPLETION_WGSL}

struct PageHzbConstants {
  control: vec4u, // generation, atlasPagesPerAxis, pageHzbOffsetWords, residentSlots
};

@group(0) @binding(0) var<uniform> hzb_constants: PageHzbConstants;
@group(0) @binding(1) var<storage, read> hzb_allocation: VsmAllocation;
@group(0) @binding(2) var hzb_atlas_depth: texture_depth_2d;
@group(0) @binding(3) var<storage, read_write> hzb_aux_out: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> hzb_raster_status: VsmRasterStatus;

var<workgroup> wg_page_min_q: atomic<u32>;
var<workgroup> wg_page_max_q: atomic<u32>;

@compute @workgroup_size(${VSM_PAGE_HZB_AXIS}, ${VSM_PAGE_HZB_AXIS}, 1)
fn build_page_hzb(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let rec_idx = wg.x;
  let written = min(hzb_allocation.written, arrayLength(&hzb_allocation.records));
  if (rec_idx >= written) {
    return;
  }
  let work = hzb_allocation.records[rec_idx];
  if (work.generation != hzb_constants.control.x || (work.flags & 2u) == 0u) {
    return;
  }
  // R2.08: Skip untouched static slot on DYNAMIC_ONLY pages, and skip freed/unused composite slots.
  let comp_p1 = work.flags >> 16u;
  var slot = work.slot;
  if (wg.y == 0u) {
    if ((work.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u) != 0u) {
      return;
    }
  } else {
    if (comp_p1 == 0u ||
        (rec_idx < 1024u && (hzb_raster_status.dynamic_page_mask[rec_idx >> 5u] & (1u << (rec_idx & 31u))) == 0u)) {
      return;
    }
    slot = comp_p1 - 1u;
  }
  if (slot >= hzb_constants.control.w) {
    return;
  }
  if (lid.x == 0u && lid.y == 0u) {
    atomicStore(&wg_page_min_q, 65535u);
    atomicStore(&wg_page_max_q, 0u);
  }
  workgroupBarrier();

  let atlas_axis = max(1u, hzb_constants.control.y);
  let slot_origin = vec2i(i32((slot % atlas_axis) * ${VSM_PAGE_SIZE}u), i32((slot / atlas_axis) * ${VSM_PAGE_SIZE}u));
  let block_origin = slot_origin + vec2i(i32(lid.x * 8u), i32(lid.y * 8u));
  let dims = vec2i(textureDimensions(hzb_atlas_depth));

  var min_rz = 1.0;
  var max_rz = 0.0;
  for (var y = 0; y < 8; y++) {
    for (var x = 0; x < 8; x++) {
      let c = clamp(block_origin + vec2i(x, y), vec2i(0), dims - vec2i(1));
      let d = textureLoad(hzb_atlas_depth, c, 0);
      min_rz = min(min_rz, d);
      max_rz = max(max_rz, d);
    }
  }
  // R2.10: Conservative 16-bit unorm rounding: floor(min_rz) <= true_min, ceil(max_rz) >= true_max.
  let min_q = min(u32(floor(clamp(min_rz, 0.0, 1.0) * 65535.0)), 65535u);
  let max_q = min(u32(ceil(clamp(max_rz, 0.0, 1.0) * 65535.0)), 65535u);
  let packed = (min_q & 0xffffu) | ((max_q & 0xffffu) << 16u);
  let slot_base = hzb_constants.control.z + slot * ${VSM_PAGE_HZB_WORDS_PER_SLOT}u;
  let out_idx = slot_base + lid.y * 8u + lid.x;
  if (out_idx < arrayLength(&hzb_aux_out)) {
    atomicStore(&hzb_aux_out[out_idx], packed);
  }
  atomicMin(&wg_page_min_q, min_q);
  atomicMax(&wg_page_max_q, max_q);
  workgroupBarrier();
  if (lid.x == 0u && lid.y == 0u) {
    let page_packed = (atomicLoad(&wg_page_min_q) & 0xffffu) | ((atomicLoad(&wg_page_max_q) & 0xffffu) << 16u);
    let page_idx = slot_base + 64u;
    if (page_idx < arrayLength(&hzb_aux_out)) {
      atomicStore(&hzb_aux_out[page_idx], page_packed);
    }
    if (arrayLength(&hzb_aux_out) > 11u) {
      atomicOr(&hzb_aux_out[11], 4u);
    }
  }
}
`;
