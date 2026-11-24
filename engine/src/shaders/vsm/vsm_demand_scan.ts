import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";

/** Compact only admitted requests. Touch marks each unique record hit/miss;
 * stable coarse/fine prefix preserves the original page-key allocation order. */
export const VSM_DEMAND_SCAN_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
struct Constants {
  control: vec4u,
  dimensions: vec4u,
  identity: vec4u,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
};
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
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read_write> missing: array<Request>;
@group(0) @binding(2) var<storage, read_write> scan: array<vec4u>;
@group(0) @binding(3) var<storage, read> requests: Requests;
@group(0) @binding(4) var<storage, read_write> indirect: array<u32>;
var<workgroup> prefix: array<vec4u, 64>;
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
fn word_count() -> u32 { return (constants.dimensions.z + 31u) / 32u; }
fn group_count() -> u32 { return (word_count() + 63u) / 64u; }
fn miss_scan_offset() -> u32 { return word_count() + group_count() * 2u + 1u; }
fn miss_group_count() -> u32 { return (requests.written + 63u) / 64u; }

@compute @workgroup_size(64)
fn prefix_misses(@builtin(local_invocation_index) lane: u32) {
  let groups = miss_group_count();
  let span = (groups + 63u) / 64u;
  let begin = lane * span;
  let offset = miss_scan_offset() + constants.control.y;
  var value = vec4u(0u);
  for (var group = begin; group < min(begin + span, groups); group++) { value += scan[offset + group]; }
  var base = scan_lanes(lane, value);
  for (var group = begin; group < min(begin + span, groups); group++) {
    scan[offset + (constants.control.y + 63u) / 64u + group] = base;
    base += scan[offset + group];
  }
  if (lane == 63u) {
    let total = prefix[63];
    scan[word_count() + group_count() * 2u] = total;
    indirect[0] = (total.x + total.y + 63u) / 64u;
    indirect[1] = 1u;
    indirect[2] = 1u;
    indirect[8] = select(0u, 1u, total.x + total.y != 0u);
    indirect[9] = 1u;
    indirect[10] = 1u;
  }
}
@compute @workgroup_size(64)
fn scatter_misses(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= requests.written) { return; }
  let request = requests.records[id.x];
  if (request.slot != VSM_INVALID_SLOT) { return; }
  let offset = miss_scan_offset();
  let total = scan[word_count() + group_count() * 2u];
  let base = scan[offset + id.x] +
    scan[offset + constants.control.y + (constants.control.y + 63u) / 64u + id.x / 64u];
  let coarse = id.x < requests.written - requests.fine_count;
  missing[select(total.x + base.y, base.x, coarse)] = request;
}
`;
