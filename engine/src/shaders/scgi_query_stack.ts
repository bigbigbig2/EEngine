/** RadeonRays MIT stack adaptation; notice is retained in scgi_query_scene.ts.
 * Two depth-64 trees plus sentinel fit 136 words. No cross-lane barriers. */
export const SCGI_QUERY_STACK_WORDS = 136;
export function scgiQueryStackWgsl(capacity: number): string {
  return /* wgsl */ `
// RadeonRays c8890b96 (MIT), PushStack/PopStack: lane-private LDS hot
// blocks and checked storage spill. No wave-size or cross-lane dependency.
var<workgroup> stack_hot: array<u32, 1024>;
var<private> stack_lane: u32;
var<private> stack_ray: u32;
var<private> stack_depth: u32;
var<private> stack_local: u32;
var<private> stack_peak: u32;
var<private> stack_spills: u32;
fn stack_push(node: u32) -> bool {
  if (stack_depth >= 136u) { return false; }
  if (stack_local == 16u) {
    let begin = 8u + ${capacity}u + stack_ray * 136u + stack_depth - 16u;
    for (var word = 0u; word < 16u; word++) {
      atomicStore(&ray_route[begin + word], stack_hot[stack_lane * 16u + word]);
    }
    stack_local = 0u;
    stack_spills++;
  }
  stack_hot[stack_lane * 16u + stack_local] = node;
  stack_local++;
  stack_depth++;
  stack_peak = max(stack_peak, stack_depth);
  return true;
}
fn stack_pop() -> u32 {
  if (stack_depth == 0u) { return 0xffffffffu; }
  if (stack_local == 0u) {
    let begin = 8u + ${capacity}u + stack_ray * 136u + stack_depth - 16u;
    for (var word = 0u; word < 16u; word++) {
      stack_hot[stack_lane * 16u + word] = atomicLoad(&ray_route[begin + word]);
    }
    stack_local = 16u;
  }
  stack_depth--;
  stack_local--;
  return stack_hot[stack_lane * 16u + stack_local];
}
`;
}
