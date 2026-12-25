/** Screen-benefit admission statistics, shared by GPU producer and diagnostics. */
export const VSM_ADMISSION_ABI = Object.freeze({
  histogramWords: 32,
  cutoffTierWord: 32,
  cutoffAllowanceWord: 33,
  rawFineCountWord: 34,
  admittedFineCountWord: 35,
  byteLength: 36 * 4
});

/** Header: indirect XYZ, active-word count. Then one bit per demand word and
 * a sorted active-word list. Every domain word fits; no append overflow. */
export function vsmDemandWordsBytes(entries: number): number {
  const words = Math.ceil(entries / 32);
  return (4 + Math.ceil(words / 32) + words) * 4;
}

export const VSM_RESIDENCY_INDIRECT = Object.freeze({
  misses: 0,
  requests: 16,
  collectSlots: 32,
  dirtyCommit: 48,
  byteLength: 64
});

/** Private work-only flag; never publish into page/meta flags. */
export const VSM_WORK_FULL_UNIFIED = 1 << 8;
export const VSM_PAGE_WORK_WORDS = 8;
export const VSM_PAGE_WORK_HEADER_BYTES = 16;
export const VSM_PAGE_WORK_WGSL = /* wgsl */ `
const VSM_WORK_FULL_UNIFIED: u32 = ${VSM_WORK_FULL_UNIFIED}u;
struct VsmPageWork {
  virtual_page: u32,
  slot: u32,
  cell: f32,
  generation: u32,
  flags: u32,
  atlas_origin: u32,
  world: vec2i,
}
struct VsmAllocation {
  attempted: u32,
  written: u32,
  overflow: u32,
  generation: u32,
  records: array<VsmPageWork>,
}
`;
