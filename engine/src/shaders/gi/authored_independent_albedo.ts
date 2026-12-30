/** Hemispherical single-scatter reflectance for authored no-Fresnel GGX/Beckmann.
 * This is only the existing isotropic incident aggregate cache domain, not a
 * directional source/material replacement. Source BRDF = D*G/(4*nv*nl).
 * Integrate cosine-distributed outgoing v and NDF-sampled half h with
 * p(h)=D(h)*nh; reflect l=2(v.h)h-v. Its normalized estimator is
 * G*(v.h)/(nv*nh) on positive support. Fixed 96x96x128 midpoint quadrature;
 * independent half-step 128x128x192 holdout max errors 5.47e-5/5.32e-5.
 * Cycles Beckmann rational Smith Lambda, no Schlick or multi-scatter term.
 */
const GGX = Object.freeze([1,0.9999998,0.9999974,0.9999865,0.9999468,0.9998576,0.9996964,0.9994249,0.9990054,0.9984115,0.997615,0.9965973,0.995336,0.9938061,0.9919848,0.9898421,0.9873499,0.9844816,0.9812117,0.9775128,0.9733629,0.9687387,0.9636189,0.9579943,0.9518366,0.9451398,0.9379004,0.9300949,0.921735,0.9128096,0.9033304,0.8932931,0.8827169,0.8716064,0.8599775,0.8478493,0.8352397,0.8221698,0.808665,0.79475,0.7804545,0.7658076,0.7508406,0.7355872,0.720081,0.7043581,0.6884545,0.672404,0.6562451,0.6400124,0.6237443,0.6074716,0.5912306,0.5750549,0.5589732,0.5430157,0.5272141,0.5115919,0.4961709,0.4809761,0.4660265,0.4513468,0.4369465,0.4228403,0.4090386]);
const BECKMANN = Object.freeze([1,1,1,1,1,1,1,1,0.9999936,0.9999504,0.9998437,0.9996739,0.9994581,0.9992056,0.9989153,0.9985587,0.9981246,0.9976079,0.9970048,0.9962982,0.9954719,0.9945198,0.9934218,0.99217,0.9907461,0.9891371,0.98733,0.9853083,0.983058,0.9805642,0.9778123,0.9747868,0.9714726,0.9678566,0.9639229,0.9596595,0.9550516,0.9500864,0.9447524,0.9390376,0.9329307,0.9264222,0.9195058,0.9121672,0.9044041,0.8962119,0.8875804,0.8785129,0.8690037,0.8590549,0.8486672,0.8378436,0.8265913,0.8149161,0.8028306,0.7903473,0.777483,0.764255,0.7506874,0.7368035,0.7226319,0.7082016,0.6935456,0.6786956,0.6636888]);
export function authoredIndependentCacheEnergy(kind:number,roughness:number):number {
  const table=kind===1?GGX:kind===2?BECKMANN:undefined;
  if(!table)return 0;
  const t=Math.max(0,Math.min(1,roughness))*64,i=Math.min(63,Math.floor(t));return table[i]!+(table[i+1]!-table[i]!)*(t-i);
}
function emitZeroSpillCacheLutWgsl(name: string, table: readonly number[]): string {
  const cases: string[] = [];
  for (let i = 0; i < table.length; i += 4) {
    const v0 = (table[i] ?? 1.0).toFixed(7);
    const v1 = (table[i + 1] ?? table[i] ?? 1.0).toFixed(7);
    const v2 = (table[i + 2] ?? table[i] ?? 1.0).toFixed(7);
    const v3 = (table[i + 3] ?? table[i] ?? 1.0).toFixed(7);
    cases.push(`    case ${i >>> 2}u: { q = vec4f(${v0}, ${v1}, ${v2}, ${v3}); }`);
  }
  return `fn ${name}(idx: u32) -> f32 {\n  var q = vec4f(1.0);\n  switch (idx >> 2u) {\n${cases.join("\n")}\n    default: {}\n  }\n  return select(select(q.x, q.y, (idx & 1u) != 0u), select(q.z, q.w, (idx & 1u) != 0u), (idx & 2u) != 0u);\n}`;
}
export const AUTHORED_INDEPENDENT_CACHE_ENERGY_WGSL = /* wgsl */ `
${emitZeroSpillCacheLutWgsl("ee_cache_ggx_at", GGX)}
${emitZeroSpillCacheLutWgsl("ee_cache_beckmann_at", BECKMANN)}
fn ee_cache_independent_energy(kind:u32,r:f32)->f32{
  if kind!=1u&&kind!=2u {return 0.0;}
  let t=clamp(r,0.0,1.0)*64.0;let i=min(63u,u32(t));let f=t-f32(i);
  if kind==1u {return mix(ee_cache_ggx_at(i),ee_cache_ggx_at(i+1u),f);}
  return mix(ee_cache_beckmann_at(i),ee_cache_beckmann_at(i+1u),f);
}
`;
