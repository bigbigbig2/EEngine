/** Independent scalar expression of GameTechDev/XeGTAO a5b1686c (MIT).
 * Source: XeGTAO.hlsli MainPass, CalculateEdges, Denoise and Output.
 * This is a CPU reference, not an execution of the upstream D3D binary.
 */
const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const f = Math.fround;
const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const add = (a, b) => a.map((v, i) => v + b[i]);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const mul = (a, k) => a.map((v) => v * k);
const normalize = (a) => mul(a, 1 / Math.hypot(...a));
const cross = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const quantize = (v) => Math.floor(clamp(v) * 255 + 0.5);
const roundEven = (v) => {
  const lo = Math.floor(v);
  return v - lo === 0.5 ? lo + (lo & 1) : Math.round(v);
};
const bits = new DataView(new ArrayBuffer(4));
function fastAcos(v) {
  const x = Math.abs(clamp(v, -1, 1));
  bits.setFloat32(0, 1 - x, true);
  bits.setUint32(0, 0x1fbd1df5 + (bits.getUint32(0, true) >>> 1), true);
  const r = (-0.156583 * x + 1.570796) * bits.getFloat32(0, true);
  return v >= 0 ? r : 3.141593 - r;
}
export function hilbertIndex(x, y) {
  let index = 0;
  for (let level = 32; level > 0; level >>= 1) {
    const rx = (x & level) > 0 ? 1 : 0, ry = (y & level) > 0 ? 1 : 0;
    index += level * level * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) { x = 63 - x; y = 63 - y; }
      [x, y] = [y, x];
    }
  }
  return index;
}
export function sourceNoise(x, y, noiseIndex = 0) {
  const index = hilbertIndex(x & 63, y & 63) + 288 * (noiseIndex % 64);
  return [0.7548776662466928, 0.5698402909980533].map((c) => {
    const value = f(f(0.5) + f(f(index) * f(c)));
    return value - Math.floor(value);
  });
}
export function sourceEdges(z, neighbours) {
  const delta = neighbours.map((v) => v - z);
  const slope = [(delta[1] - delta[0]) / 2, (delta[3] - delta[2]) / 2];
  const adjusted = [delta[0]+slope[0], delta[1]-slope[0], delta[2]+slope[1], delta[3]-slope[1]];
  return delta.map((v, i) => clamp(1.25 - Math.min(Math.abs(v), Math.abs(adjusted[i])) / (z * 0.011)));
}
export function sourceDenoise(input, packedEdges, width, height, finalApply, beta = 1.2, strength = 1) {
  const at = (data, x, y) => data[clamp(y, 0, height-1) * width + clamp(x, 0, width-1)];
  const edge = (x, y) => {
    const value = at(packedEdges, x, y);
    return [6, 4, 2, 0].map((shift) => ((value >>> shift) & 3) / 3);
  };
  const output = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const [l, r, t, b] = [edge(x-1,y), edge(x+1,y), edge(x,y-1), edge(x,y+1)];
    let c = edge(x,y).map((v, i) => v * [l[1],r[0],t[3],b[2]][i]);
    // Donor saturates the numerator BEFORE dividing by (4 - leak_threshold).
    const leak = clamp(1.5 - c.reduce((a, v) => a + v, 0)) / 1.5 * 0.5;
    c = c.map((v) => clamp(v + leak));
    const w = [...c,
      .425*(c[0]*l[2]+c[2]*t[0]), .425*(c[2]*t[1]+c[1]*r[2]),
      .425*(c[3]*b[0]+c[0]*l[3]), .425*(c[1]*r[3]+c[3]*b[1])];
    const offsets = [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[1,-1],[-1,1],[1,1]];
    let weight = finalApply ? beta : beta / 5;
    let sum = at(input,x,y) / 255 * weight;
    for (let i = 0; i < 8; i++) { sum += w[i] * at(input,x+offsets[i][0],y+offsets[i][1]) / 255; weight += w[i]; }
    const donor = quantize(sum / weight * (finalApply ? 1.5 : 1));
    output[y*width+x] = finalApply ? quantize(1 - strength * (1 - donor / 255)) : donor;
  }
  return output;
}

export function sourceMain({ width, height, constants, mips, normals, rawDepth, quality, noiseIndex = 0 }) {
  const c = constants;
  const position = (uv, z) => [(c[8]*uv[0]+c[10])*z, (c[9]*uv[1]+c[11])*z, z];
  const load = (x, y, mip = 0) => {
    const w = Math.max(1, width >> mip), h = Math.max(1, height >> mip);
    return mips[mip].data[clamp(y,0,h-1)*mips[mip].width+clamp(x,0,w-1)];
  };
  const sample = (uv, mip) => load(Math.floor(f(uv[0] * Math.max(1,width >> mip))),
    Math.floor(f(uv[1] * Math.max(1,height >> mip))), mip);
  const slices = quality === "high" ? 3 : 2, steps = slices;
  const out = new Uint8Array(width*height), edges = new Uint8Array(out.length);
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const index = y*width+x;
    if (rawDepth[index] <= 0) { out[index]=170; edges[index]=255; continue; }
    const z = load(x,y);
    const e = sourceEdges(z,[load(x-1,y),load(x+1,y),load(x,y-1),load(x,y+1)]);
    edges[index] = e.reduce((word,v,i)=>word | (roundEven(v*2.9) << (6-2*i)),0);
    const uv = [f(f(x+.5)*c[2]),f(f(y+.5)*c[3])];
    const centre = position(uv, f(z*f(.99999))), view = normalize(mul(centre,-1));
    const packed = normals[index];
    const normal = normalize([(packed&2047)/2047*2-1,((packed>>>11)&2047)/2047*2-1,(packed>>>22)/1023*2-1]);
    const radius = c[12]*c[14], range = c[13]*radius;
    const falloffMul = -1/range, falloffAdd = radius*(1-c[13])/range+1;
    const screenRadius = radius/(centre[2]*c[8]*c[2]);
    const noise = sourceNoise(x,y,noiseIndex);
    let visibility = clamp((10-screenRadius)/100)*.5;
    for (let slice=0; slice<slices; slice++) {
      const phi = (slice+noise[0])/slices*Math.PI;
      const direction = [Math.cos(phi),Math.sin(phi),0];
      const omega = [direction[0]*screenRadius,-direction[1]*screenRadius];
      const ortho = sub(direction,mul(view,dot(direction,view)));
      const axis = normalize(cross(ortho,view));
      const projected = sub(normal,mul(axis,dot(normal,axis)));
      let projectedLength = Math.hypot(...projected);
      const cosNorm = clamp(dot(projected,view)/projectedLength);
      const n = Math.sign(dot(ortho,projected))*fastAcos(cosNorm);
      const low = [Math.cos(n+Math.PI/2),Math.cos(n-Math.PI/2)];
      const horizon = [...low];
      for (let step=0; step<steps; step++) {
        const stepBase = f(f(slice+step*steps)*f(.6180339887498948));
        const noisyStep = f(noise[1]+stepBase) - Math.floor(f(noise[1]+stepBase));
        const s = Math.pow((step+noisyStep)/steps,c[16])+1.3/screenRadius;
        const offset = omega.map((v)=>v*s);
        const mip = Math.min(4,Math.floor(clamp(Math.log2(Math.hypot(...offset))-c[19],0,5)+.5));
        const snapped = offset.map((v,i)=>f(roundEven(v)*c[2+i]));
        for (let side=0; side<2; side++) {
          const sampleUv = uv.map((v,i)=>f(v+snapped[i]*(side===0?1:-1)));
          const delta = sub(position(sampleUv,sample(sampleUv,mip)),centre);
          const distance = Math.hypot(...delta);
          const weightDistance = Math.hypot(delta[0],delta[1],delta[2]*(1+c[17]));
          const weight = clamp(weightDistance*falloffMul+falloffAdd);
          const sampleCos = low[side]*(1-weight)+dot(mul(delta,1/distance),view)*weight;
          horizon[side] = Math.max(horizon[side],sampleCos);
        }
      }
      projectedLength = projectedLength*.95+.05;
      const h0 = -fastAcos(horizon[1]), h1 = fastAcos(horizon[0]);
      visibility += projectedLength*((cosNorm+2*h0*Math.sin(n)-Math.cos(2*h0-n))*.25+
        (cosNorm+2*h1*Math.sin(n)-Math.cos(2*h1-n))*.25);
    }
    out[index] = quantize(Math.max(.03,Math.pow(Math.max(visibility/slices,0),c[18]))/1.5);
  }
  return { raw: out, edges };
}

export function byteDifference(a, b) {
  let max = 0, mismatches = 0, sum = 0;
  for (let i=0;i<a.length;i++) { const d=Math.abs(a[i]-b[i]); max=Math.max(max,d); sum+=d; if(d>0)mismatches++; }
  return { max, mean: sum/a.length, mismatches, pixels: a.length };
}
