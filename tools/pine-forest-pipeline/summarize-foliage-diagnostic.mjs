import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
const sharp=createRequire(resolve('.local/offline-cook-deps/package.json'))('sharp');
const baseline=resolve(process.argv[2]),candidate=resolve(process.argv[3]);
const a=JSON.parse(await readFile(join(baseline,'result.json'))),b=JSON.parse(await readFile(join(candidate,'result.json')));
for(const result of [a,b]){assert(result.done);assert.equal(result.failure,null);assert.deepEqual(result.errors,[]);}
const select=(data,name,mode,scale)=>data.results.find(r=>r.name===name&&r.mode===mode&&r.scale===scale);
const rows=[];
for(const name of ['pine_twig','fir_twig','moss_01','fern_02']){
  for(const scale of [1,5]){
    const original=select(a,name,'coverage',scale),opaque=select(a,name,'opaque',scale),lower=select(b,name,'coverage-025',scale);
    const triangles=r=>r.streaming.workStatus.header.emittedTriangles;
    assert.equal(triangles(original),triangles(opaque));assert.equal(triangles(original),triangles(lower));
    assert.equal(original.refinement.phase,'view-settled');assert.equal(lower.refinement.phase,'view-settled');
    rows.push({name,distanceScale:scale,triangles:triangles(original),opaquePixels:opaque.nonzero,
      cutoff05Pixels:original.nonzero,cutoff025Pixels:lower.nonzero,
      relativeCoverage05:original.nonzero/opaque.nonzero,relativeCoverage025:lower.nonzero/opaque.nonzero,
      limitation:'Threshold candidate changes edge coverage at near range too; not a qualified production profile'});
  }
}
const text=(x,y,label,size=18)=>`<text x="${x}" y="${y}" font-size="${size}" fill="#e6e8ef" font-family="Segoe UI,Arial">${label}</text>`;
const layers=[];let svg='';
for(let row=0;row<3;row++){
  const name=['pine_twig','fir_twig','moss_01'][row];
  for(let column=0;column<3;column++){
    const folder=column===0?baseline:candidate;
    const mode=column===0?'albedo':column===1?'albedo-025':'coverage-025';
    const png=await sharp(join(folder,`${name}-${mode}-5.png`)).extract({left:192,top:192,width:128,height:128})
      .resize(384,384,{kernel:'nearest'}).toBuffer();
    layers.push({input:png,left:column*400+8,top:row*430+42});
    const label=column===0?'Original cutoff 0.5':column===1?'Diagnostic cutoff 0.25':'White coverage, cutoff 0.25';
    svg+=text(column*400+12,row*430+26,`${name} | ${label}`,15);
  }
}
// Pixel-preserving inset: the original far image is 512px; only its central
// 128px is shown at 3x nearest enlargement, equally for all columns.
layers.push({input:Buffer.from(`<svg width="1200" height="1290">${svg}</svg>`),left:0,top:0});
await sharp({create:{width:1200,height:1290,channels:4,background:'#151821'}}).composite(layers).png()
  .toFile(join(candidate,'far-coverage-comparison.png'));
await writeFile(join(candidate,'comparison.json'),JSON.stringify({scope:'Frozen real primitives + full Release material/image products; 512px black-background native output',
  baseline,candidate,rows,montage:'Central 128x128 pixels of far frame enlarged 3x nearest; no changed camera or SSE',
  effects:{shadows:false,ao:false,ssr:false,gi:false},sourceAssetChanged:false},null,2));
console.log(rows);
