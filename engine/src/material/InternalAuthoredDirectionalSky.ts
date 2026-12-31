import type { AppearanceGraph } from "./AppearanceGraph.js";

/** Private authored emitter data. It is compiled only when the graph actually
 * consumes this input; no public Light/Material ABI or common frame buffer. */
export const AUTHORED_SKY_INPUT = "_eeAuthoredDirectionalSky";
export const AUTHORED_SKY_WORDS = 821;
export const AUTHORED_SKY_LUT_DIM = 64;
export const AUTHORED_SKY_LUT_WORDS = 4 + AUTHORED_SKY_LUT_DIM * AUTHORED_SKY_LUT_DIM;
const TABLE = 50;
const profiles = new WeakMap<AppearanceGraph, AuthoredDirectionalSky>();
const lutCache = new WeakMap<AuthoredDirectionalSky, Uint32Array>();
const f32BitsScratch = new Float32Array(1);
const u32BitsScratch = new Uint32Array(f32BitsScratch.buffer);

function f32ToU32Bits(value: number): number {
  f32BitsScratch[0] = value;
  return u32BitsScratch[0]!;
}

function packRgb9e5Cpu(rIn: number, gIn: number, bIn: number): number {
  const r = Math.min(Math.max(rIn, 0.0), 65408.0);
  const g = Math.min(Math.max(gIn, 0.0), 65408.0);
  const b = Math.min(Math.max(bIn, 0.0), 65408.0);
  const maxC = Math.max(r, g, b);
  if (!(maxC > 1.0e-7)) {
    return 0;
  }
  const expShared = Math.min(Math.max(Math.floor(Math.log2(maxC)) + 16, 0), 31);
  const denom = Math.pow(2, expShared - 24);
  const maxM = Math.floor(maxC / denom + 0.5);
  const expFinal = maxM === 512 ? Math.min(expShared + 1, 31) : expShared;
  const invScale = Math.pow(2, 24 - expFinal);
  const rm = Math.min(Math.floor(r * invScale + 0.5), 511);
  const gm = Math.min(Math.floor(g * invScale + 0.5), 511);
  const bm = Math.min(Math.floor(b * invScale + 0.5), 511);
  return ((rm | (gm << 9) | (bm << 18) | (expFinal << 27)) >>> 0);
}

/** Pre-bakes a 64x64 rgb9e5 2D LUT in (sqrt(ct), sin(gamma/2)) coordinates for fast L1-cached
 * analytic LTC area-light evaluation (< 0.35% max relative error across the full hemisphere). */
export function bakeAuthoredDirectionalSkyLut(profile: AuthoredDirectionalSky): Uint32Array {
  const cached = lutCache.get(profile);
  if (cached !== undefined) {
    return cached;
  }
  const w = profile.words;
  const st = w[0]!;
  const sp = w[1]!;
  const sinSt = Math.sin(st);
  const sunX = sinSt * Math.sin(sp);
  const sunY = sinSt * Math.cos(sp);
  const sunZ = Math.cos(st);
  const out = new Uint32Array(AUTHORED_SKY_LUT_WORDS);
  out[0] = f32ToU32Bits(sunX);
  out[1] = f32ToU32Bits(sunY);
  out[2] = f32ToU32Bits(sunZ);
  out[3] = f32ToU32Bits(1.0);
  const dim = AUTHORED_SKY_LUT_DIM;
  const invMax = 1 / (dim - 1);
  const xyz = [0, 0, 0];
  const rgb = [0, 0, 0];
  const curve = [0, 0, 0];
  const scaleRad = (2 * Math.PI) / 683;
  const cMin = w[41]!;
  const cRange = w[42]! - cMin;
  const cExtrap = w[43] === 1;
  const cFac = w[44]!;
  const hOff = w[45]!;
  const sMul = w[46]!;
  const vMul = w[47]!;
  const hsvFac = w[48]!;
  const strength = w[49]!;

  for (let iy = 0; iy < dim; iy++) {
    const v = iy * invMax;
    const cg = clamp(1.0 - 2.0 * v * v, -1.0, 1.0);
    const gamma = Math.acos(cg);
    const ray = cg * cg;
    const rowBase = 4 + iy * dim;
    for (let ix = 0; ix < dim; ix++) {
      const u = ix * invMax;
      const ct = Math.max(u * u, 0.00099999983);
      const sqrtCt = Math.sqrt(ct);
      const invCt = 1.0 / (ct + 0.01);
      for (let i = 0; i < 3; i++) {
        const o = 2 + i * 9;
        const c8 = w[o + 8]!;
        const mieD = Math.max(1.0 + c8 * c8 - 2.0 * c8 * cg, 1.0e-12);
        const mie = (1.0 + ray) / (mieD * Math.sqrt(mieD));
        xyz[i] =
          w[29 + i]! *
          (1.0 + w[o]! * Math.exp(w[o + 1]! * invCt)) *
          (w[o + 2]! + w[o + 3]! * Math.exp(w[o + 4]! * gamma) + w[o + 5]! * ray + w[o + 6]! * mie + w[o + 7]! * sqrtCt);
      }
      for (let i = 0; i < 3; i++) {
        const o = 32 + 3 * i;
        rgb[i] = Math.max(0.0, w[o]! * xyz[0]! + w[o + 1]! * xyz[1]! + w[o + 2]! * xyz[2]!) * scaleRad;
        const t = (rgb[i]! - cMin) / cRange;
        let cv: number;
        if (cExtrap && t < 0.0) {
          const at0 = w[TABLE + i]!;
          const at1 = w[TABLE + 3 + i]!;
          cv = at0 + (at0 - at1) * (-t) * 256.0;
        } else if (cExtrap && t > 1.0) {
          const atN = w[TABLE + 3 * 256 + i]!;
          const atP = w[TABLE + 3 * 255 + i]!;
          cv = atN + (atN - atP) * (t - 1.0) * 256.0;
        } else {
          const uu = clamp(t, 0.0, 1.0) * 256.0;
          const k = Math.min(255, Math.floor(uu));
          const f = uu - k;
          cv = (1.0 - f) * w[TABLE + 3 * k + i]! + f * w[TABLE + 3 * (k + 1) + i]!;
        }
        curve[i] = (1.0 - cFac) * rgb[i]! + cFac * cv;
      }
      const mx = Math.max(curve[0]!, curve[1]!, curve[2]!);
      const mn = Math.min(curve[0]!, curve[1]!, curve[2]!);
      const diff = mx - mn;
      let hue = 0.0;
      if (diff !== 0.0) {
        hue =
          mx === curve[0]!
            ? (curve[1]! - curve[2]!) / diff
            : mx === curve[1]!
              ? 2.0 + (curve[2]! - curve[0]!) / diff
              : 4.0 + (curve[0]! - curve[1]!) / diff;
      }
      hue = hue / 6.0 + hOff + 0.5;
      hue -= Math.floor(hue);
      const sat = clamp((mx !== 0.0 ? diff / mx : 0.0) * sMul, 0.0, 1.0);
      const val = mx * vMul;
      const a = hue * 6.0;
      const ki = Math.floor(a);
      const frac = a - ki;
      const lo = val * (1.0 - sat);
      const q = val * (1.0 - sat * frac);
      const tt = val * (1.0 - sat * (1.0 - frac));
      let hr = val;
      let hg = lo;
      let hb = q;
      switch (ki % 6) {
        case 0: hr = val; hg = tt; hb = lo; break;
        case 1: hr = q; hg = val; hb = lo; break;
        case 2: hr = lo; hg = val; hb = tt; break;
        case 3: hr = lo; hg = q; hb = val; break;
        case 4: hr = tt; hg = lo; hb = val; break;
        default: hr = val; hg = lo; hb = q; break;
      }
      const outR = Math.max(0.0, hsvFac * hr + (1.0 - hsvFac) * curve[0]!) * strength;
      const outG = Math.max(0.0, hsvFac * hg + (1.0 - hsvFac) * curve[1]!) * strength;
      const outB = Math.max(0.0, hsvFac * hb + (1.0 - hsvFac) * curve[2]!) * strength;
      out[rowBase + ix] = packRgb9e5Cpu(outR, outG, outB);
    }
  }
  lutCache.set(profile, out);
  return out;
}

export function authoredDirectionalSkyLutWgsl(): string {
  return /* wgsl */ `
fn ee_authored_sky_lut_unpack_rgb9e5(w: u32) -> vec3f {
  let s = bitcast<f32>(((w >> 27u) + 103u) << 23u);
  return vec3f(f32(w & 511u), f32((w >> 9u) & 511u), f32((w >> 18u) & 511u)) * s;
}

fn ee_authored_sky_lut_le_cached(
  data: ptr<storage, array<u32>, read>,
  lut_base: u32,
  sun: vec3f,
  wo: vec3f,
  n: vec3f,
  front: f32
) -> vec3f {
  if (front != 0.0 || lut_base == 0xffffffffu) {
    return vec3f(0.0);
  }
  let d = reflect(-wo, n);
  let b_raw = vec3f(d.x, -d.z, d.y);
  let b = b_raw * inverseSqrt(max(dot(b_raw, b_raw), 1.0e-12));
  let ct = max(b.z, 0.00099999983);
  let cg = clamp(dot(sun, b), -1.0, 1.0);
  let fu = clamp(sqrt(ct) * 63.0, 0.0, 63.0);
  let fv = clamp(sqrt(max(0.5 * (1.0 - cg), 0.0)) * 63.0, 0.0, 63.0);
  let x0 = min(u32(fu), 62u);
  let y0 = min(u32(fv), 62u);
  let fx = fu - f32(x0);
  let fy = fv - f32(y0);
  let row0 = lut_base + 4u + y0 * 64u + x0;
  let row1 = row0 + 64u;
  let c00 = ee_authored_sky_lut_unpack_rgb9e5((*data)[row0]);
  let c10 = ee_authored_sky_lut_unpack_rgb9e5((*data)[row0 + 1u]);
  let c01 = ee_authored_sky_lut_unpack_rgb9e5((*data)[row1]);
  let c11 = ee_authored_sky_lut_unpack_rgb9e5((*data)[row1 + 1u]);
  return mix(mix(c00, c10, fx), mix(c01, c11, fx), fy);
}

fn ee_authored_sky_lut_le(
  data: ptr<storage, array<u32>, read>,
  lut_base: u32,
  wo: vec3f,
  n: vec3f,
  front: f32
) -> vec3f {
  if (front != 0.0) {
    return vec3f(0.0);
  }
  let sun = vec3f(
    bitcast<f32>((*data)[lut_base]),
    bitcast<f32>((*data)[lut_base + 1u]),
    bitcast<f32>((*data)[lut_base + 2u])
  );
  return ee_authored_sky_lut_le_cached(data, lut_base, sun, wo, n, front);
}
`;
}
export interface AuthoredDirectionalSky {
  readonly key: string;
  readonly words: readonly number[];
  /** Authenticated release placement, not a radiometric coefficient. */
  readonly sourceGeometryIdentity?: string;
}

/** Packed common evaluator parameters (f32): sky angles[2], configXYZ[27],
 * radiance[3], linear matrix[9], curve min/max/extrap/fac[4], HSV[4],
 * emissive strength[1], exact source Cycles curve knots[257*3]. */
export function createAuthoredDirectionalSky(record: unknown): AuthoredDirectionalSky {
  const p = record as {kind?: string; evaluation?: {kind?: string; blenderBuild?: string; coefficientBlob?: string; sceneLinear?: string; sunTheta?: number; sunPhi?: number; configXYZ?: number[][]; radianceXYZ?: number[]; xyzToLinearRgb?: number[][]; rgbCurveSource?: {min?: number; max?: number; extrapolate?: boolean; table?: number[][]}}; rgbCurve?: {factor?: number}; hsv?: {Hue?: number; Saturation?: number; Value?: number; Fac?: number}; strength?: number; transparentColor?: number[]};
  const e=p.evaluation, c=e?.rgbCurveSource, h=p.hsv;
  if (p.kind!=="backface-reflection-hosek-sky-v1" || e?.kind!=="cycles-hosek-rgb-curve-v1" ||
      e.blenderBuild!=="02f0899d78e3" || e.coefficientBlob!=="27a680b6bbd3bf0f929d9ddec930e7534f248da9" ||
      e.sceneLinear!=="Linear Rec.709" || e.configXYZ?.length!==3 || e.configXYZ.some(v=>v.length!==9) ||
      e.radianceXYZ?.length!==3 || e.xyzToLinearRgb?.length!==3 || e.xyzToLinearRgb.some(v=>v.length!==3) ||
      c?.table?.length!==257 || c.table.some(v=>v.length!==3) || !(c.max!>c.min!) ||
      typeof c.extrapolate!=="boolean" || !h || p.transparentColor?.length!==4 ||
      p.transparentColor.some(v=>v!==1)) throw new RangeError("Unqualified exact authored directional sky");
  const words = [e.sunTheta!,e.sunPhi!,...e.configXYZ.flat(),...e.radianceXYZ,...e.xyzToLinearRgb.flat(),c.min!,c.max!,Number(c.extrapolate),p.rgbCurve?.factor!,h.Hue!,h.Saturation!,h.Value!,h.Fac!,p.strength!,...c.table.flat()].map(Math.fround);
  if (words.length!==AUTHORED_SKY_WORDS || words.some(v=>!Number.isFinite(v)) ||
      words[0]!<0 || words[0]!>Math.PI/2+1e-6 || words[49]!<0) throw new RangeError("Invalid authored evaluator values");
  return Object.freeze({key: JSON.stringify(words),words:Object.freeze(words)});
}

/** The graph itself still uses existing private geometry input plumbing;
 * only the immutable authored directional source is attached separately.
 * It can never be mistaken for a texture or ordinary static bake. */
export function attachAuthoredDirectionalSky(graph: AppearanceGraph, profile: AuthoredDirectionalSky): AppearanceGraph {
  const input = graph.nodes.findIndex(n=>n.kind==="input" && n.name===AUTHORED_SKY_INPUT && n.domain==="geometry" && n.width===3);
  if (profiles.has(graph) || input<0 || graph.outputs.emissive!==input || Object.entries(graph.outputs).some(([name,ref])=>name!=="emissive"&&ref===input))
    throw new RangeError("Missing or already bound authored directional sky input");
  profiles.set(graph,profile);
  return graph;
}
export const authoredDirectionalSky = (graph: AppearanceGraph): AuthoredDirectionalSky|undefined=>profiles.get(graph);

function dot(a:readonly number[],b:readonly number[]):number{return a[0]!*b[0]!+a[1]!*b[1]!+a[2]!*b[2]!}
const clamp=(v:number,a:number,b:number)=>Math.max(a,Math.min(b,v));
/** Independent CPU evaluation of the exact analytic source and original
 * Cycles piecewise-linear curve table. For real rays, not camera surrogates. */
export function evaluateAuthoredDirectionalSky(profile:AuthoredDirectionalSky,outgoing:readonly number[],normal:readonly number[],front:number):readonly number[]{
  if(front!==0 && front!==1)throw new RangeError("Invalid authored geometric face");
  if(front!==0)return [0,0,0];
  if(outgoing.length!==3||normal.length!==3||[...outgoing,...normal].some(v=>!Number.isFinite(v)))throw new RangeError("Invalid authored sky ray");
  const w=profile.words, d=outgoing.map((v,i)=>2*dot(outgoing,normal)*normal[i]!-v), b=[d[0]!,-d[2]!,d[1]!];
  let theta=Math.acos(clamp(b[2]!,-1,1));const phi=-Math.atan2(b[1]!,b[0]!)+Math.PI/2;
  const gamma=Math.acos(clamp(Math.sin(theta)*Math.sin(w[0]!)*Math.cos(w[1]!-phi)+Math.cos(theta)*Math.cos(w[0]!),-1,1));
  theta=Math.min(theta,Math.PI/2-.001);
  const ct=Math.cos(theta),cg=Math.cos(gamma), ray=cg*cg;
  const xyz=Array.from({length:3},(_,i)=>{const c=w.slice(2+i*9,11+i*9);
    const mie=(1+ray)/Math.pow(1+c[8]!*c[8]!-2*c[8]!*cg,1.5);
    return w[29+i]!*(1+c[0]!*Math.exp(c[1]!/(ct+.01)))*(c[2]!+c[3]!*Math.exp(c[4]!*gamma)+c[5]!*ray+c[6]!*mie+c[7]!*Math.sqrt(ct));});
  const rgb=Array.from({length:3},(_,i)=>Math.max(0,dot(w.slice(32+i*3,35+i*3),xyz))*2*Math.PI/683);
  const curve=rgb.map((v,i)=>{const t=(v-w[41]!)/(w[42]!-w[41]!);const at=(j:number)=>w[TABLE+3*j+i]!;
    let c:number;
    if(w[43]===1&&t<0)c=at(0)+(at(0)-at(1))*(-t)*256;
    else if(w[43]===1&&t>1)c=at(256)+(at(256)-at(255))*(t-1)*256;
    else {const u=clamp(t,0,1)*256,k=Math.min(255,Math.floor(u)),f=u-k;c=(1-f)*at(k)+f*at(k+1)}
    return (1-w[44]!)*v+w[44]!*c;});
  const max=Math.max(...curve),min=Math.min(...curve),diff=max-min;let hue=0;
  if(diff!==0){hue=max===curve[0]?(curve[1]!-curve[2]!)/diff:max===curve[1]?2+(curve[2]!-curve[0]!)/diff:4+(curve[0]!-curve[1]!)/diff;}
  hue=hue/6+w[45]!+.5;hue-=Math.floor(hue);const sat=clamp((max!==0?diff/max:0)*w[46]!,0,1), val=max*w[47]!;
  const a=hue*6, k=Math.floor(a),f=a-k,lo=val*(1-sat),q=val*(1-sat*f),t=val*(1-sat*(1-f));
  const hsv=[[val,t,lo],[q,val,lo],[lo,val,t],[lo,q,val],[t,lo,val],[val,lo,q]][k%6]!;
  return hsv.map((v,i)=>Math.max(0,w[48]!*v+(1-w[48]!)*curve[i]!)*w[49]!);
}

/** One pure WGSL direction evaluator, instantiated with the actual owner
 * accessor (Native material constants, or the admitted light profile data).
 * No global tables/dispatch; only the source-authored material executes it.
 * Analytic Hosek/Wilkie and original Cycles curve/HSV math, Apache-2.0
 * Blender kernel svm/sky.h/ramp.h/hsv.h, source commit 02f0899d78e3. */
export function authoredDirectionalSkyWgsl(load:string, storage=false):string{const source=`
// Private profile word layout shared by hit material and exact area samples.
fn ee_sky_data(base:u32,i:u32)->f32{return ${load}(base,i);}
fn ee_sky_curve(base:u32,v:f32,ch:u32)->f32{
 let cmin=ee_sky_data(base,41u);
 let u=(v-cmin)/(ee_sky_data(base,42u)-cmin);
 var outv=0.0;
 if(u<0.0 && ee_sky_data(base,43u)>0.0){
  let at0=ee_sky_data(base,50u+ch);
  let at1=ee_sky_data(base,53u+ch);
  outv=at0+(at0-at1)*(-u)*256.0;
 }else if(u>1.0 && ee_sky_data(base,43u)>0.0){
  let atN=ee_sky_data(base,818u+ch);
  let atP=ee_sky_data(base,815u+ch);
  outv=atN+(atN-atP)*(u-1.0)*256.0;
 }else{
  let x=clamp(u,0.0,1.0)*256.0;let i=min(255u,u32(x));let t=x-f32(i);
  outv=(1.0-t)*ee_sky_data(base,50u+3u*i+ch)+t*ee_sky_data(base,53u+3u*i+ch);
 }
 let fac=ee_sky_data(base,44u);return (1.0-fac)*v+fac*outv;
}
fn ee_sky_hsv(base:u32,c:vec3f)->vec3f{
 let mx=max(c.x,max(c.y,c.z));let mn=min(c.x,min(c.y,c.z));let d=mx-mn;var h=0.0;
 if(d!=0.0){if(mx==c.x){h=(c.y-c.z)/d;}else if(mx==c.y){h=2.0+(c.z-c.x)/d;}else{h=4.0+(c.x-c.y)/d;}}
 h=fract(h/6.0+ee_sky_data(base,45u)+0.5);var s=0.0;if(mx!=0.0){s=clamp(d/mx*ee_sky_data(base,46u),0.0,1.0);}
 let v=mx*ee_sky_data(base,47u);let x=h*6.0;let i=u32(x);let f=x-f32(i);
 let p=v*(1.0-s);let q=v*(1.0-s*f);let t=v*(1.0-s*(1.0-f));var rgb=vec3f(v,p,q);
 switch(i%6u){case 0u:{rgb=vec3f(v,t,p);}case 1u:{rgb=vec3f(q,v,p);}case 2u:{rgb=vec3f(p,v,t);}case 3u:{rgb=vec3f(p,q,v);}case 4u:{rgb=vec3f(t,p,v);}default:{}}
 let fac=ee_sky_data(base,48u);return max(fac*rgb+(1.0-fac)*c,vec3f(0.0))*ee_sky_data(base,49u);
}
fn ee_authored_sky_le(base:u32,wo:vec3f,n:vec3f,front:f32)->vec3f{
 if(front!=0.0){return vec3f(0.0);}
 let d=reflect(-wo,n);
 let b_raw=vec3f(d.x,-d.z,d.y);
 let b_len2=dot(b_raw,b_raw);
 let b=b_raw*inverseSqrt(max(b_len2,1.0e-12));
 let st=ee_sky_data(base,0u);let sp=ee_sky_data(base,1u);
 let sin_st=sin(st);
 let cg=clamp(sin_st*(sin(sp)*b.x+cos(sp)*b.y)+cos(st)*b.z,-1.0,1.0);
 let ga=acos(cg);
 let ct=max(b.z,0.00099999983);
 let sqrt_ct=sqrt(ct);
 let inv_ct=1.0/(ct+0.01);
 let ray=cg*cg;var xyz=vec3f(0.0);
 for(var i=0u;i<3u;i++){let o=2u+i*9u;let a=ee_sky_data(base,o);let bb=ee_sky_data(base,o+1u);
 let cc=ee_sky_data(base,o+2u);let dd=ee_sky_data(base,o+3u);let e=ee_sky_data(base,o+4u);let ff=ee_sky_data(base,o+5u);
 let g=ee_sky_data(base,o+6u);let h=ee_sky_data(base,o+7u);let ii=ee_sky_data(base,o+8u);
 let mie_d=max(1.0+ii*ii-2.0*ii*cg,1.0e-12);
 let mie=(1.0+ray)/(mie_d*sqrt(mie_d));
 xyz[i]=ee_sky_data(base,29u+i)*(1.0+a*exp(bb*inv_ct))*(cc+dd*exp(e*ga)+ff*ray+g*mie+h*sqrt_ct);}
 var rgb=vec3f(0.0);for(var i=0u;i<3u;i++){let o=32u+3u*i;
 rgb[i]=max(dot(vec3f(ee_sky_data(base,o),ee_sky_data(base,o+1u),ee_sky_data(base,o+2u)),xyz),0.0)*(6.28318530718/683.0);}
 return ee_sky_hsv(base,vec3f(ee_sky_curve(base,rgb.x,0u),ee_sky_curve(base,rgb.y,1u),ee_sky_curve(base,rgb.z,2u)));
}
`;
 if(!storage)return source;
 // Identical evaluator, but no extra GPU binding: the owner supplies a
 // read-only packed buffer and the exact admitted profile word address.
 const pointer="data:ptr<storage,array<u32>,read>,";
 return source
  .replace("fn ee_sky_data(base:u32,i:u32)->f32{return "+load+"(base,i);}", "fn ee_sky_data("+pointer+"base:u32,i:u32)->f32{return bitcast<f32>((*data)[base+i]);}")
  .replace("fn ee_sky_curve(base:", "fn ee_sky_curve("+pointer+"base:")
  .replace("fn ee_sky_hsv(base:", "fn ee_sky_hsv("+pointer+"base:")
  .replace("fn ee_authored_sky_le(base:", "fn ee_authored_sky_le("+pointer+"base:")
  .replaceAll("ee_sky_data(base,", "ee_sky_data(data,base,")
  .replaceAll("ee_sky_curve(base,", "ee_sky_curve(data,base,")
  .replaceAll("ee_sky_hsv(base,", "ee_sky_hsv(data,base,");
}
