import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
const root = process.argv[2] ?? '.local/validation/sssr-review-2026-10-30';
// Lossless decode of Chrome's 8-bit RGB/RGBA screenshots. No GPU readback or
// image resampling: count the debug shader's output pixels after capture.
function png(name) {
  const bytes = readFileSync(`${root}/${name}.png`);
  const w=bytes.readUInt32BE(16), h=bytes.readUInt32BE(20), type=bytes[25], bpp=type===6?4:3;
  assert.equal(bytes[24],8); assert.ok(type===2||type===6); assert.equal(bytes[28],0);
  const chunks=[];
  for(let p=8;p<bytes.length;) { const n=bytes.readUInt32BE(p); if(bytes.toString('ascii',p+4,p+8)==='IDAT')chunks.push(bytes.subarray(p+8,p+8+n));p+=n+12; }
  const raw=inflateSync(Buffer.concat(chunks)), stride=w*bpp, out=Buffer.alloc(stride*h);
  let p=0;
  for(let y=0;y<h;y++) {
    const filter=raw[p++];
    for(let x=0;x<stride;x++) {
      const i=y*stride+x, a=x>=bpp?out[i-bpp]:0, b=y?out[i-stride]:0, c=y&&x>=bpp?out[i-stride-bpp]:0;
      let v=0;
      if(filter===1)v=a;
      else if(filter===2)v=b;
      else if(filter===3)v=(a+b)>>1;
      else if(filter===4){const t=a+b-c,pa=Math.abs(t-a),pb=Math.abs(t-b),pc=Math.abs(t-c);v=pa<=pb&&pa<=pc?a:pb<=pc?b:c;}
      else assert.equal(filter,0);
      out[i]=(raw[p++]+v)&255;
    }
  }
  return {w,h,bpp,pixels:out};
}
const output={note:'Pixel classifications from lossless debug PNGs. Exclude x>=1400,y>=840 for the Tools HUD in older captures. Different views have different submitted jitter phases; cross-view ratios are approximate, not same-frame readbacks.'};
for(const [name,kind] of [
 ['04-ray-classification','sampling'],['17-near-ray-classification','sampling'],
 ['08-reflection-samples','samples'],['16-near-samples','samples'],
 ['10-history-acceptance','history'],['14-history-during-motion','history'],['15-history-settled','history'],
 ['20-reprojection-reasons','reason'],['21-reprojection-reasons-moving','reason'],['22-reprojection-reasons-settled','reason'],
 ['sampling','sampling'],['near-sampling','sampling'],['samples','samples'],['near-samples','samples'],
 ['reason','reason'],['near-reason','reason'],['endpoint','endpoint']
]) {
 if(!existsSync(`${root}/${name}.png`))continue;
 const im=png(name), counts=new Map();let active=0, reset=0, accepted=0, samples=0;
 for(let y=0;y<im.h;y++)for(let x=0;x<im.w;x++) {
   if(x>=1400&&y>=840)continue;
   const i=(y*im.w+x)*im.bpp,r=im.pixels[i],g=im.pixels[i+1],b=im.pixels[i+2];
   if(!(r||g||b))continue;
   active++;
   const key=`${r},${g},${b}`;counts.set(key,(counts.get(key)||0)+1);
   if(kind==='samples'){if(r>=254&&g<=2&&b<=1)reset++;samples+=1+31*(1-r/255);}
   if(kind==='history'&&r>=229)accepted++;
 }
 const result={activePixels:active,mostCommon:[...counts].sort((a,b)=>b[1]-a[1]).slice(0,8)};
 if(kind==='samples')Object.assign(result,{resetToOnePixels:reset,resetFractionOfActive:reset/active,approximateMeanSamples:samples/active});
 if(kind==='history')Object.assign(result,{acceptedPixels:accepted,note:'Denominator is nonzero history pixels, not eligible pixels; use sampling mask for eligibility.'});
 if(kind==='sampling') {
   const color=(r,g,b)=>[...counts].filter(([k])=>{const v=k.split(',').map(Number);return Math.abs(v[0]-r)<=1&&Math.abs(v[1]-g)<=1&&Math.abs(v[2]-b)<=1}).reduce((a,[k,n])=>a+n,0);
   const base=color(13,64,255), variance=color(255,76,5), boundary=color(255,13,153),copy=color(13,204,38),mirror=color(255,255,255);
   Object.assign(result,{baseRays:base,varianceRays:variance,boundaryRays:boundary,quadCopies:copy,mirrorRays:mirror,rays:base+variance+boundary+mirror,rayFractionOfEligible:(base+variance+boundary+mirror)/active,varianceFractionOfRays:variance/(base+variance+boundary+mirror)});
 }
 if(kind==='endpoint') {
   const count = predicate => [...counts].filter(([k]) => predicate(...k.split(',').map(Number))).reduce((n, [,v]) => n+v,0);
   Object.assign(result, { finitePositive: count((r,g,b) => Math.abs(r-13)<=1 && g>=50 && Math.abs(b-26)<=1),
     invalid: count((r,g,b) => r===255 && g===0 && b===255),
     finiteZero: count((r,g,b) => r===255 && Math.abs(g-102)<=1 && b===0) });
 }
 output[name]=result;
}
if(existsSync(`${root}/20-reprojection-reasons.png`)) {
 const reason=png('20-reprojection-reasons'), hit=png('05-hit-confidence');
 let yellow=0, yellowAndNearMiss=0, mirrorYellow=0, mirrorNearMiss=0;
 for(let y=0;y<reason.h;y++)for(let x=0;x<reason.w;x++) {
  const i=(y*reason.w+x)*reason.bpp, j=(y*hit.w+x)*hit.bpp;
  if(reason.pixels[i]===255&&reason.pixels[i+1]===204&&reason.pixels[i+2]===0) {
   yellow++;
   if(hit.pixels[j]<=2)yellowAndNearMiss++;
   if(x>=1040&&x<1260&&y>=290&&y<470) {mirrorYellow++;if(hit.pixels[j]<=2)mirrorNearMiss++;}
  }
 }
 output.outlierAndHitComparison={yellow,yellowAndNearMiss,approximateYellowMissFraction:yellowAndNearMiss/yellow,mirrorRoi:[1040,290,1260,470],mirrorYellow,mirrorNearMiss,note:'Different frames/noise phases, approximate spatial correlation only; not a causal proof.'};
}
writeFileSync(`${root}/pixel-summary.json`,JSON.stringify(output,null,2));
console.log(JSON.stringify(output,null,2));
