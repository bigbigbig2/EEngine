/** Integer Kronecker evaluation avoids f32 index precision loss. The four
 * published recurrence constants are mathematical sampling parameters, not
 * Unity code. Distinct dimensions and epoch rotations remain explicit. */
export const SCGI_SAMPLING_WGSL = /* wgsl */ `
fn scgi_hash(value: u32) -> u32 {
  var x = value;
  x = (x ^ (x >> 16u)) * 0x7feb352du;
  x = (x ^ (x >> 15u)) * 0x846ca68bu;
  return x ^ (x >> 16u);
}
fn scgi_patch_seed(slot: u32, lifetime: u32) -> u32 {
  return scgi_hash(slot ^ scgi_hash(lifetime));
}
fn scgi_kronecker(seed: u32, index: u32, epoch: u32, dimension: u32) -> f32 {
  let alpha = array<u32, 4>(3242174889u, 2447445414u, 3316612456u, 1538627358u);
  let rotation = seed + 3646589397u * (dimension / 4u) + scgi_hash(epoch);
  let shuffled = (index + seed) & 1048575u;
  let value = rotation + alpha[dimension % 4u] * shuffled;
  return f32(value >> 8u) * (1.0 / 16777216.0);
}
fn scgi_kronecker2(seed: u32, index: u32, epoch: u32, dimension: u32) -> vec2f {
  return vec2f(scgi_kronecker(seed, index, epoch, dimension * 2u),
    scgi_kronecker(seed, index, epoch, dimension * 2u + 1u));
}
`;
