import type { Texture } from "../texture/Texture.js";

/** Device-independent numeric IR. No GPU objects or frame scheduling live here. */
export type AppearanceWidth = 1 | 2 | 3 | 4;
export type AppearanceRef = number;
export type AppearanceInputDomain = "surface" | "geometry" | "dynamic" | "view" | "nonlocal";
export type AppearanceDecode = "srgb-rgb" | "linear-rgb" | "linear-alpha";
export type AppearanceBinaryOp = "add" | "subtract" | "multiply" | "divide" | "min" | "max" | "pow";
export type AppearanceUnaryOp = "sin" | "cos" | "abs" | "sqrt" | "source-srgb" | "source-curve";
export type AppearanceOp = AppearanceBinaryOp | AppearanceUnaryOp | "mix" | "clamp" | "source-noise-fbm" | "source-saturation";
/** Internal exact Cycles BKE curve table, not an approximation LUT. */
export interface AppearanceSourceCurve { readonly min:number; readonly max:number; readonly extrapolate:boolean; readonly values:readonly number[]; }
export interface AppearanceRange {
  readonly low: number;
  readonly high: number;
}
export const APPEARANCE_F32_MAX = 3.4028234663852886e38;
export const APPEARANCE_FINITE_RANGE: AppearanceRange = Object.freeze({
  low: -APPEARANCE_F32_MAX,
  high: APPEARANCE_F32_MAX
});

export interface AppearanceTextureBinding {
  /** Resource reference for publication; numeric/sampling state below is a snapshot. */
  readonly texture: Texture;
  readonly source: object;
  readonly contentVersion: string | null;
  readonly decode: AppearanceDecode;
  readonly sampler: readonly number[];
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
  readonly rotation: number;
  readonly fallback: readonly [number, number, number, number];
  /** Source publication guarantees finite texels; tighter bounds enable exact elision. */
  readonly range: AppearanceRange;
}

export function snapshotAppearanceTexture(
  texture: Texture,
  decode: AppearanceDecode,
  offset: readonly [number, number] = [0, 0],
  scale: readonly [number, number] = [1, 1],
  rotation = 0,
  range: AppearanceRange = APPEARANCE_FINITE_RANGE,
  fallback: readonly [number, number, number, number] = [1, 1, 1, 1]
): AppearanceTextureBinding {
  const rawVersion = texture.appearance_content_version;
  if (rawVersion !== undefined && (typeof rawVersion !== "string" || rawVersion.length === 0))
    throw new RangeError("Appearance raw content version must be nonempty");
  return Object.freeze({
    texture,
    source: texture.image_source ?? texture.image ?? texture,
    contentVersion:
      texture.image_source !== undefined
        ? `asset:${texture.image_source.identity}`
        : rawVersion === undefined ? null : `raw:${rawVersion}`,
    decode,
    sampler: Object.freeze([
      texture.flags,
      texture.minFilter,
      texture.magFilter,
      texture.mipmapFilter,
      texture.wrapS,
      texture.wrapT,
      texture.wrapR,
      texture.dimensions,
      texture.mipmapGenerationFilter
    ]),
    offset: Object.freeze([...offset]) as readonly [number, number],
    scale: Object.freeze([...scale]) as readonly [number, number],
    rotation,
    fallback: Object.freeze([...fallback]) as readonly [number, number, number, number],
    range: Object.freeze({ ...range })
  });
}

interface AppearanceNodeBase {
  readonly width: AppearanceWidth;
}
export type AppearanceNode =
  | (AppearanceNodeBase & { readonly kind: "constant"; readonly value: readonly number[] })
  | (AppearanceNodeBase & {
      readonly kind: "parameter";
      readonly name: string;
      readonly value: readonly number[];
      readonly range: AppearanceRange;
    })
  | (AppearanceNodeBase & {
      readonly kind: "input";
      readonly name: string;
      readonly domain: AppearanceInputDomain;
      readonly coordinateDomain?: string;
      readonly range: AppearanceRange;
    })
  | (AppearanceNodeBase & {
      readonly kind: "texture";
      readonly uv: AppearanceRef;
      readonly binding: AppearanceTextureBinding;
    })
  | (AppearanceNodeBase & {
      readonly kind: "swizzle";
      readonly source: AppearanceRef;
      readonly channels: readonly number[];
    })
  | (AppearanceNodeBase & { readonly kind: "combine"; readonly sources: readonly AppearanceRef[] })
  | (AppearanceNodeBase & {
      readonly kind: "operation";
      readonly op: AppearanceOp;
      readonly sourceCurve?: AppearanceSourceCurve;
      readonly args: readonly AppearanceRef[];
    });

export interface AppearanceGraph {
  readonly nodes: readonly AppearanceNode[];
  readonly outputs: Readonly<Record<string, AppearanceRef>>;
}

/** Authoring/lowering helper. Validation occurs once at compilation/publication. */
export class AppearanceGraphBuilder {
  private readonly nodes: AppearanceNode[] = [];
  private readonly outputs: Record<string, AppearanceRef> = Object.create(null);

  constant(value: number | readonly number[]): AppearanceRef {
    const values = typeof value === "number" ? [value] : [...value];
    return this.push({
      kind: "constant",
      width: values.length as AppearanceWidth,
      value: Object.freeze(values)
    });
  }

  /** Publication-time material data with stable provenance, never a shader literal. */
  parameter(
    name: string,
    value: number | readonly number[],
    range: AppearanceRange = APPEARANCE_FINITE_RANGE
  ): AppearanceRef {
    const values = typeof value === "number" ? [value] : [...value];
    return this.push({
      kind: "parameter",
      name,
      width: values.length as AppearanceWidth,
      value: Object.freeze(values),
      range: Object.freeze({ ...range })
    });
  }

  input(
    name: string,
    width: AppearanceWidth,
    domain: AppearanceInputDomain,
    range: AppearanceRange = APPEARANCE_FINITE_RANGE,
    coordinateDomain?: string
  ): AppearanceRef {
    return this.push({
      kind: "input",
      name,
      width,
      domain,
      coordinateDomain,
      range: Object.freeze({ ...range })
    });
  }

  texture(binding: AppearanceTextureBinding, uv: AppearanceRef): AppearanceRef {
    return this.push({ kind: "texture", width: 4, binding, uv });
  }

  swizzle(source: AppearanceRef, channels: readonly number[]): AppearanceRef {
    return this.push({
      kind: "swizzle",
      width: channels.length as AppearanceWidth,
      source,
      channels: Object.freeze([...channels])
    });
  }

  combine(...sources: AppearanceRef[]): AppearanceRef {
    const width = sources.reduce((sum, source) => sum + this.nodes[source]!.width, 0);
    return this.push({ kind: "combine", width: width as AppearanceWidth, sources: Object.freeze(sources) });
  }

  operation(op: AppearanceOp, ...args: AppearanceRef[]): AppearanceRef {
    const width = Math.max(...args.map((arg) => this.nodes[arg]!.width)) as AppearanceWidth;
    return this.push({ kind: "operation", width, op, args: Object.freeze(args) });
  }

  sourceCurve(arg:AppearanceRef,curve:AppearanceSourceCurve):AppearanceRef {
    if(this.nodes[arg]?.width!==1)throw new RangeError("Source curve requires one channel");
    return this.push({kind:"operation",width:1,op:"source-curve",args:Object.freeze([arg]),sourceCurve:Object.freeze({...curve,values:Object.freeze(curve.values.map(Math.fround))})});
  }

  output(name: string, ref: AppearanceRef): void {
    this.outputs[name] = ref;
  }

  build(): AppearanceGraph {
    return Object.freeze({
      nodes: Object.freeze([...this.nodes]),
      outputs: Object.freeze({ ...this.outputs })
    });
  }

  private push(node: AppearanceNode): AppearanceRef {
    this.nodes.push(Object.freeze(node));
    return this.nodes.length - 1;
  }
}

export function appearanceNodeArguments(node: AppearanceNode): readonly AppearanceRef[] {
  switch (node.kind) {
    case "texture":
      return [node.uv];
    case "swizzle":
      return [node.source];
    case "combine":
      return node.sources;
    case "operation":
      return node.args;
    default:
      return [];
  }
}

/** f32 scalar semantics shared by constant evaluation and the CPU program oracle. */
export function evaluateAppearanceOperation(op: AppearanceOp, args: readonly number[], sourceCurve?:AppearanceSourceCurve): number {
  const [a, b, c] = args as readonly [number, number, number];
  const f = Math.fround;
  switch (op) {
    case "add":
      return f(a + b);
    case "subtract":
      return f(a - b);
    case "multiply":
      return f(a * b);
    case "divide":
      return f(a / b);
    case "min":
      return Math.min(a, b);
    case "max":
      return Math.max(a, b);
    case "pow":
      return f(Math.pow(a, b));
    case "sin":
      return f(Math.sin(a));
    case "cos":
      return f(Math.cos(a));
    case "abs":
      return Math.abs(a);
    case "sqrt":
      return f(Math.sqrt(a));
    case "source-noise-fbm":return evaluateAuthoredNoise(args);
    case "source-saturation": {
      const [r,g,b,s,ch]=args as readonly [number,number,number,number,number];
      const max=Math.max(r,g,b),min=Math.min(r,g,b),d=f(max-min);
      if(d===0||max===0)return [r,g,b][ch]!;
      const old=f(d/max),sat=Math.min(1,Math.max(0,f(old*s))),ratio=f(sat/old);
      return Math.max(0,f(max-f(f(max-[r,g,b][ch]!)*ratio)));
    }
    case "source-curve": {
      if(!sourceCurve)throw new RangeError("Missing exact source curve");
      const {min,max,extrapolate,values}=sourceCurve,u=f(f(a-min)/f(max-min));
      if(extrapolate&&u<0)return f(values[0]!+f(f(f(values[0]!-values[1]!)*f(-u))*256));
      if(extrapolate&&u>1)return f(values[256]!+f(f(f(values[256]!-values[255]!)*f(u-1))*256));
      const x=f(Math.min(1,Math.max(0,u))*256),i=Math.min(255,Math.floor(x)),t=f(x-i);
      return f(f(f(1-t)*values[i]!)+f(t*values[i+1]!));
    }
    case "source-srgb":
      // Authored Cycles image samples interpolate encoded source bytes before decode.
      return a <= f(0.04045) ? f(a / f(12.92)) : f(Math.pow(f(f(a + f(0.055)) / f(1.055)), f(2.4)));
    case "clamp":
      return Math.min(Math.max(a, b), c);
    case "mix":
      return f(f(a * f(1 - c)) + f(b * c));
  }
}

/* Derived from Blender Cycles source commit 02f0899d78e374b63e7181d9061e1f7ab03419cc,
 * intern/cycles/kernel/svm/noise.h, noisetex.h, fractal_noise.h and util/hash.h.
 * SPDX-FileCopyrightText: 2009-2010 Sony Pictures Imageworks Inc., et al.
 * SPDX-FileCopyrightText: 2011-2022 Blender Foundation
 * SPDX-License-Identifier: Apache-2.0
 * Private exact supported source profile: normalized 3D FBM, no distortion, integral detail.
 */
const f=Math.fround;
const rotate=(v:number,n:number)=>(v<<n|v>>>(32-n))>>>0;
function hashFinal(a:number,b:number,c:number):number{
 c=((c^b)-rotate(b,14))>>>0;a=((a^c)-rotate(c,11))>>>0;b=((b^a)-rotate(a,25))>>>0;
 c=((c^b)-rotate(b,16))>>>0;a=((a^c)-rotate(c,4))>>>0;b=((b^a)-rotate(a,14))>>>0;
 return ((c^b)-rotate(b,24))>>>0;
}
const hash3=(x:number,y:number,z:number)=>{const k=(0xdeadbeef+12+13)>>>0;return hashFinal((k+x)>>>0,(k+y)>>>0,(k+z)>>>0);};
const hash2=(x:number,y:number)=>{const k=(0xdeadbeef+8+13)>>>0;return hashFinal((k+x)>>>0,(k+y)>>>0,k);};
const bits=(x:number)=>new Uint32Array(new Float32Array([x]).buffer)[0]!;
const offset=(seed:number,axis:number)=>f(100+f(f(f(hash2(bits(seed),bits(axis)))/4294967296)*100));
const fade=(t:number)=>f(f(f(t*t)*t)*f(f(t*f(f(t*6)-15))+10));
const mix=(a:number,b:number,t:number)=>f(f(a*f(1-t))+f(b*t));
const grad=(h:number,x:number,y:number,z:number)=>{const k=h&15,u=k<8?x:y,v=k<4?y:(k===12||k===14?x:z);return f((k&1?-u:u)+(k&2?-v:v));};
function signedNoise(x:number,y:number,z:number):number{
 const p=[x,y,z].map(v=>f(f(v%100000)+(Math.abs(v)>=1000000?.5:0)));
 const i=p.map(Math.floor),q=p.map((v,j)=>f(v-i[j]!)),u=q.map(fade);
 const g=(a:number,b:number,c:number)=>grad(hash3(i[0]!+a,i[1]!+b,i[2]!+c),f(q[0]!-a),f(q[1]!-b),f(q[2]!-c));
 return f(f(.982)*mix(mix(mix(g(0,0,0),g(1,0,0),u[0]!),mix(g(0,1,0),g(1,1,0),u[0]!),u[1]!),mix(mix(g(0,0,1),g(1,0,1),u[0]!),mix(g(0,1,1),g(1,1,1),u[0]!),u[1]!),u[2]!));
}
function evaluateAuthoredNoise(args:readonly number[]):number{
 const [x,y,z,scale,detail,rough,lac,channel]=args as readonly [number,number,number,number,number,number,number,number];
 if(!Number.isInteger(detail)||detail<0||detail>15||!Number.isInteger(channel)||channel<0||channel>2)throw new RangeError("Unsupported source noise profile");
 const p=[x,y,z].map((v,i)=>f(f(v*scale)+(channel===0?0:offset(channel+2,i))));
 let a=1,frequency=1,sum=0,norm=0;
 for(let i=0;i<=Math.floor(detail);i++){sum=f(sum+f(signedNoise(f(p[0]!*frequency),f(p[1]!*frequency),f(p[2]!*frequency))*a));norm=f(norm+a);a=f(a*rough);frequency=f(frequency*lac);}
 return f(f(f(.5*sum)/norm)+.5);
}
