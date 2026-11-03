/** XeGTAO a5b1686c7ea37788eeb3576b5be47f7c03db532c (MIT).
 * ambient_occlusion.va.fs::gtaoMultiBounce, Jimenez et al. 2016.
 * See render/ao/LICENSE-XeGTAO.txt. No history or extra GPU product.
 */
export const NATIVE_DIFFUSE_AO_WGSL = /* wgsl */ `
// XeGTAO a5b1686 (MIT), ambient_occlusion.va.fs::gtaoMultiBounce.
// Apply once to environment diffuse; direct light and qualified Surfel GI stay separate.
fn native_diffuse_multi_bounce(visibility: f32, albedo: vec3f) -> vec3f {
  let a = 2.0404 * albedo - vec3f(0.3324);
  let b = -4.7951 * albedo + vec3f(0.6417);
  let c = 2.7552 * albedo + vec3f(0.6903);
  return max(vec3f(visibility), ((visibility * a + b) * visibility + c) * visibility);
}
`;
