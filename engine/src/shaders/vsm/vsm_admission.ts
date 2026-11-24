import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";
import { VSM_ADMISSION_ABI } from "../../gpu/GpuVsmAdmissionAbi.js";

/** Local screen-benefit admission, not a donor allocator port. Raw demand is
 * immutable. Log2 score tiers bound ranking cost; page-key order breaks ties. */
export const VSM_ADMISSION_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
struct Constants {
  control: vec4u,
  dimensions: vec4u,
  identity: vec4u,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
};
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read> raw: array<u32>;
@group(0) @binding(2) var<storage, read> scores: array<u32>;
@group(0) @binding(3) var<storage, read_write> admitted: array<u32>;
// Histogram[32], cutoff tier, cutoff capacity, raw fine count, admitted count.
struct Request {
  virtual_page: u32,
  slot: u32,
  world: vec2i,
};
struct Requests {
  fine_count: u32,
  written: u32,
  overflow: u32,
  generation: u32,
  records: array<Request>,
};
@group(0) @binding(5) var<storage, read_write> scan: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> requests: Requests;
@group(0) @binding(7) var<storage, read_write> indirect: array<u32>;
@group(0) @binding(8) var<storage, read> active_words: array<u32>;
@group(0) @binding(4) var<storage, read_write> statistics: array<atomic<u32>>;
var<workgroup> prefix: array<vec4u, 64>;
var<workgroup> local_histogram: array<atomic<u32>, 32>;

fn score_tier(page: u32) -> u32 {
  return firstLeadingBit(max(1u, scores[page]));
}
fn coarse_page(page: u32) -> bool {
  return vsm_page_entry_coordinates(page, constants.dimensions.x).y == 5u;
}

@compute @workgroup_size(64)
fn histogram(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  var bits = 0u;
  var word = 0u;
  if (id.x < active_words[3]) {
    word = active_word(id.x);
    bits = raw[word];
  }
  while (bits != 0u) {
    let bit = firstTrailingBit(bits);
    bits &= bits - 1u;
    let page = word * 32u + bit;
    if (page < constants.dimensions.z && !coarse_page(page)) {
      atomicAdd(&local_histogram[score_tier(page)], 1u);
    }
  }
  workgroupBarrier();
  if (lane < 32u) {
    let count = atomicLoad(&local_histogram[lane]);
    if (count != 0u) {
      atomicAdd(&statistics[lane], count);
    }
  }
}

@compute @workgroup_size(1)
fn cutoff() {
  var remaining = constants.control.z - constants.identity.z;
  var total = 0u;
  var tier = 0u;
  var allowance = 0u;
  var found = false;
  for (var i = 32u; i > 0u; i--) {
    let count = atomicLoad(&statistics[i - 1u]);
    total += count;
    if (!found) {
      if (count >= remaining) {
        tier = i - 1u;
        allowance = remaining;
        found = true;
      } else {
        remaining -= count;
      }
    }
  }
  if (!found) {
    allowance = atomicLoad(&statistics[0]);
  }
  atomicStore(&statistics[${VSM_ADMISSION_ABI.cutoffTierWord}], tier);
  atomicStore(&statistics[${VSM_ADMISSION_ABI.cutoffAllowanceWord}], allowance);
  atomicStore(&statistics[${VSM_ADMISSION_ABI.rawFineCountWord}], total);
  atomicStore(&statistics[${VSM_ADMISSION_ABI.admittedFineCountWord}], min(total, constants.control.z - constants.identity.z));
}

fn word_count() -> u32 {
  return (constants.dimensions.z + 31u) / 32u;
}
fn group_count() -> u32 {
  return (active_words[3] + 63u) / 64u;
}
fn max_groups() -> u32 { return (word_count() + 63u) / 64u; }
fn active_word(index: u32) -> u32 {
  return active_words[4u + (word_count() + 31u) / 32u + index];
}
fn scan_lanes(lane: u32, value: vec4u) -> vec4u {
  prefix[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride *= 2u) {
    var prior = vec4u(0u);
    if (lane >= stride) {
      prior = prefix[lane - stride];
    }
    workgroupBarrier();
    prefix[lane] += prior;
    workgroupBarrier();
  }
  return prefix[lane] - value;
}

// One lane per raw bitset word: coarse, above-cutoff and cutoff-tie counts.
// Deterministic page-key order survives parallel admission and compaction.
@compute @workgroup_size(64)
fn count_admitted(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let tier = atomicLoad(&statistics[${VSM_ADMISSION_ABI.cutoffTierWord}]);
  var value = vec4u(0u);
  var bits = 0u;
  if (id.x < active_words[3]) {
    bits = raw[active_word(id.x)];
  }
  while (bits != 0u) {
    let bit = firstTrailingBit(bits);
    bits &= bits - 1u;
    let page = active_word(id.x) * 32u + bit;
    if (page >= constants.dimensions.z) { continue; }
    if (coarse_page(page)) {
      value.x++;
    } else {
      let priority = score_tier(page);
      value.y += select(0u, 1u, priority > tier);
      value.z += select(0u, 1u, priority == tier);
    }
  }
  let base = scan_lanes(lane, value);
  if (id.x < active_words[3]) { scan[id.x] = base; }
  if (lane == 63u) { scan[word_count() + group.x] = base + value; }
}

@compute @workgroup_size(64)
fn prefix_admitted(@builtin(local_invocation_index) lane: u32) {
  let groups = group_count();
  let span = (groups + 63u) / 64u;
  let begin = lane * span;
  var value = vec4u(0u);
  for (var group = begin; group < min(begin + span, groups); group++) {
    value += scan[word_count() + group];
  }
  var base = scan_lanes(lane, value);
  for (var group = begin; group < min(begin + span, groups); group++) {
    scan[word_count() + max_groups() + group] = base;
    base += scan[word_count() + group];
  }
  if (lane == 63u) {
    let total = prefix[63];
    let fine = total.y + min(total.z, atomicLoad(&statistics[${VSM_ADMISSION_ABI.cutoffAllowanceWord}]));
    requests.fine_count = fine;
    requests.written = total.x + fine;
    requests.overflow = 0u;
    requests.generation = constants.control.x;
    // Preserve request dispatch while offset 0 becomes the miss dispatch.
    indirect[4] = (total.x + fine + 63u) / 64u;
    indirect[5] = 1u;
    indirect[6] = 1u;
    scan[word_count() + max_groups() * 2u] = vec4u(total.x, fine, 0u, 0u);
  }
}

@compute @workgroup_size(64)
fn admit(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= active_words[3]) { return; }
  let groups = max_groups();
  let total = scan[word_count() + max_groups() * 2u];
  let base = scan[id.x] + scan[word_count() + groups + id.x / 64u];
  let tier = atomicLoad(&statistics[${VSM_ADMISSION_ABI.cutoffTierWord}]);
  let allowance = atomicLoad(&statistics[${VSM_ADMISSION_ABI.cutoffAllowanceWord}]);
  var coarse_at = base.x;
  var fine_at = total.x + base.y + min(base.z, allowance);
  var rank = base.z;
  let word = active_word(id.x);
  var bits = raw[word];
  var selected = 0u;
  while (bits != 0u) {
    let bit = firstTrailingBit(bits);
    bits &= bits - 1u;
    let page = word * 32u + bit;
    if (page >= constants.dimensions.z) { continue; }
    let coarse = coarse_page(page);
    var accepted = coarse;
    if (!coarse) {
      let priority = score_tier(page);
      accepted = priority > tier || (priority == tier && rank < allowance);
      if (priority == tier) { rank++; }
    }
    if (!accepted) { continue; }
    selected |= 1u << bit;
    let coordinate = vsm_page_entry_coordinates(page, constants.dimensions.x);
    let clip = constants.clips[coordinate.x];
    let minimum = vsm_window_minimum(clip, coordinate.y, constants.dimensions.x);
    let axis = vsm_storage_axis(constants.dimensions.x, coordinate.y);
    let wrapped = coordinate.zw;
    let world = minimum + vec2i(i32(vsm_floor_mod(i32(wrapped.x) - minimum.x, axis)),
      i32(vsm_floor_mod(i32(wrapped.y) - minimum.y, axis)));
    let index = select(fine_at, coarse_at, coarse);
    requests.records[index] = Request(page, VSM_INVALID_SLOT, world);
    if (coarse) { coarse_at++; } else { fine_at++; }
  }
  admitted[word] = selected;
}
`;

/** Producer-only write layout, separate from indirect/read consumers. */
export const VSM_COMPACT_DEMAND_WORDS_WGSL = /* wgsl */ `
struct Constants {
  control: vec4u,
  dimensions: vec4u,
  identity: vec4u,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
};
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(8) var<storage, read_write> active_words: array<u32>;
var<workgroup> prefix: array<vec4u, 64>;
fn word_count() -> u32 { return (constants.dimensions.z + 31u) / 32u; }
fn scan_lanes(lane: u32, value: vec4u) -> vec4u {
  prefix[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride *= 2u) {
    var prior = vec4u(0u);
    if (lane >= stride) { prior = prefix[lane - stride]; }
    workgroupBarrier();
    prefix[lane] += prior;
    workgroupBarrier();
  }
  return prefix[lane] - value;
}
// Scan only one bit per demand word, then visit set bits. No global append,
// arrival-order tie breaking, max-domain histogram or receiver ticket counter.
@compute @workgroup_size(64)
fn compact_words(@builtin(local_invocation_index) lane: u32) {
  let summaries = (word_count() + 31u) / 32u;
  let span = (summaries + 63u) / 64u;
  let begin = lane * span;
  let end = min(begin + span, summaries);
  var count = 0u;
  for (var word = begin; word < end; word++) { count += countOneBits(active_words[4u + word]); }
  let base = scan_lanes(lane, vec4u(count, 0u, 0u, 0u));
  var at = base.x;
  for (var word = begin; word < end; word++) {
    var bits = active_words[4u + word];
    while (bits != 0u) {
      let bit = firstTrailingBit(bits);
      bits &= bits - 1u;
      active_words[4u + summaries + at] = word * 32u + bit;
      at++;
    }
  }
  if (lane == 63u) {
    let total = base.x + count;
    active_words[0] = (total + 63u) / 64u;
    active_words[1] = 1u;
    active_words[2] = 1u;
    active_words[3] = total;
  }
}
`;
