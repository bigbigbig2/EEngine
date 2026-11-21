import { nativeToolPath } from "../native-tool-paths.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeCook } from "./cook.mjs";
import { readImagePayload } from "../image-payloads.mjs";

// Small, reproducible P0-2 oracle input. The independent pinned libavif decoder
// supplies the encoded image's alpha reference; final BC sampling runs on GPU.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.argv[2] ?? join(root, ".local/extreme-web-asset/p0-2-linear-alpha"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
await mkdir(output, { recursive:true });
const rgba = new Uint8Array(8*8*4);
for (let y=0;y<8;y++) for(let x=0;x<8;x++) rgba.set([67,123,193,x<4?0:255],(y*8+x)*4);
const product = await nativeCook({semantic:"data-rgba",quality:"high",mode:"resident",mips:"runtime",
  inputs:[{width:8,height:8,rgba}],addressU:"repeat",addressV:"repeat"},output);
const build = JSON.parse(await readFile(join(root,".local/extreme-web-asset/native-build.json")));
const record = build.binaries["avifdec.exe"], decoder = nativeToolPath(record.path);
if (hash(await readFile(decoder)) !== record.sha256) throw new Error("Independent decoder identity mismatch");
const png = join(output,"reference.png");
const avif = join(output, "independent-reference.avif");
await writeFile(avif, await readImagePayload(output, product.directory.items[0].sha256));
const decoded = spawnSync(decoder,[avif,png],{encoding:"utf8",windowsHide:true});
if (decoded.status !== 0) throw new Error(decoded.stderr);
const sharp = createRequire(join(root,".local/offline-cook-deps/package.json"))("sharp");
const { data,info } = await sharp(await readFile(png)).ensureAlpha().raw().toBuffer({resolveWithObject:true});
if(info.width!==8||info.height!==8||info.channels!==4) throw new Error("Decoded reference domain mismatch");
const samples = [{alpha:data[(1*8+1)*4+3],uv:0.1875},{alpha:data[(1*8+6)*4+3],uv:0.8125}];
if(samples[0].alpha!==0||samples[1].alpha!==255) throw new Error("Native alpha endpoints changed");
const reference = {identity:hash(product.bytes),directoryBytes:product.bytes.length,
  encodedSha256:product.directory.items[0].sha256,decoderSha256:record.sha256,decodeStatus:decoded.status,samples};
await writeFile(join(output,"reference.json"),JSON.stringify(reference,null,2)+"\n");
console.log(JSON.stringify(reference,null,2));
