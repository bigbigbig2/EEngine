import { AUTHORED_SKY_INPUT, authoredDirectionalSkyWgsl } from "../../material/InternalAuthoredDirectionalSky.js";
import { RAY_MATERIAL_INPUT } from "./native_ray_material_context.js";
import { AUTHORED_HEIGHT_OUTPUT } from "../../material/InternalAuthoredHeightMaterial.js";
import type {
  CompiledAppearanceGraph,
  CompiledAppearanceInput
} from "../../material/AppearanceGraphCompiler.js";
import { APPEARANCE_DEPENDENCY as DEPENDENCY } from "../../material/AppearanceGraphCompiler.js";
import {AUTHORED_NOISE_GRADIENT_WGSL,AUTHORED_NOISE_WGSL,AUTHORED_SATURATION_WGSL} from "../../material/InternalAuthoredProcedural.js";
import { operationWgsl } from "../appearance_operations.js";
import {nativePointHeightWgsl} from "./native_point_height.js";
import { APPEARANCE_NORMAL_FILTER_WGSL } from "../appearance_normal_filter.js";

export interface NativeMaterialVtFeedbackSlot {
  readonly uvInput: "uv0" | "uv1" | "uv2";
  /** Optional Uber-Standard slot flags constant offset storing (uv_set << 2) & 12. */
  readonly uvSetSlot?: number;
  /** Number of UV sets exposed when uvSetSlot is dynamic (1..3). */
  readonly uvCount?: 1 | 2 | 3;
  readonly transformSlot: number;
  readonly metadataSlot: number;
  readonly samplerSlot: number;
  readonly shareSlot: number;
  readonly linear: boolean;
  readonly maxAniso: number;
}

export interface NativeMaterialProgram {
  readonly pointHeight?:boolean;
  readonly pointHeightSamples?:readonly number[];
  readonly virtualTextures?: boolean;
  readonly virtualTextureScreenPriority?: boolean;
  readonly vtFeedbackSlots?: readonly NativeMaterialVtFeedbackSlot[];
  readonly source: string;
  /** Complete structural key. Instance numbers, texture objects and content versions are data. */
  readonly key: string;
  readonly constants: readonly number[];
  readonly parameterSlots: Readonly<
    Record<string, readonly Readonly<{ slot: number; channel: number; low: number; high: number }>[]>
  >;
  readonly outputs: Readonly<Record<string, readonly number[]>>;
  readonly outputCount: number;
  readonly inputCount: number;
  readonly inputPointCounts: readonly number[];
  readonly inputs: readonly CompiledAppearanceInput[];
  readonly textureQueries: readonly number[];
  readonly productQueries: readonly number[];
  /** Six f32 words per source query: offset.xy, scale.xy, cos/sin(rotation). */
  readonly sampleTransformSlots: readonly number[];
  /** Dependency unions are retained; no persistent uniform store is introduced here. */
  readonly dependencies: readonly number[];
  /** Real dependency classes, evaluated inline until a consumer requests an update product. */
  readonly frequencies: readonly NativeMaterialFrequency[];
  /** Binding helper's finite resource change detector; never used as exact identity. */
  readonly resourceRevision?: number;
  /** Nongeometry inputs are immutable material-instance data in the publication,
   * not a single value shared by every instance of an execution bin. */
  readonly instanceInputs?: boolean;
  /** Private world-hit marker, proven on the unsliced physical source graph. */
  readonly terminalAuthoredSky?: boolean;
  /** Exact private secondary source for actual unlit opaque visible color. */
  readonly secondaryTerminalUnlit?:boolean;
  readonly secondaryExtended?:boolean;
  readonly secondaryDielectric?:boolean;
}

export type NativeMaterialFrequency = "constant" | "material" | "dynamic" | "resource" | "sample";

// Compiled graphs are immutable CPU artifacts. Stable publication checks must
// not regenerate the evaluator source on every frame. No GPU values are cached.
const compiledPrograms = new WeakMap<CompiledAppearanceGraph, NativeMaterialProgram>();
const pointHeightPrograms = new WeakMap<CompiledAppearanceGraph, NativeMaterialProgram>();

function nativeFrequency(dependency: number): NativeMaterialFrequency {
  if (
    (dependency & (DEPENDENCY.Surface | DEPENDENCY.Geometry | DEPENDENCY.View | DEPENDENCY.Nonlocal)) !==
    0
  ) {
    return "sample";
  }
  if ((dependency & DEPENDENCY.Dynamic) !== 0) {
    return "dynamic";
  }
  if ((dependency & DEPENDENCY.Texture) !== 0) {
    return "resource";
  }
  return (dependency & DEPENDENCY.Material) !== 0 ? "material" : "constant";
}

/**
 * S1 local native backend. Straight-line scalar IR, no Tape, cache, field masks,
 * private interpreter arrays, barriers or atomics. Only coordinate ancestors
 * evaluate C/X/Y. Texture-driven coordinates retain three explicit samples and
 * the same finite-difference footprint at all three points.
 *
 * Integration supplies native_material_constant(base, slot), and statically
 * named native_material_sample_N(base, uv, dx, dy) / product_N callbacks. These
 * callbacks own the immutable route, sampler, decode and LOD contract. Source
 * UV transforms are instance constants emitted here, including their gradients.
 * Inputs are already recovered by the Geometry/view owner. No implicit dpdx.
 */
export function lowerNativeMaterial(program: CompiledAppearanceGraph,pointHeight=false): NativeMaterialProgram {
  const cache=pointHeight?pointHeightPrograms:compiledPrograms;
  const existing = cache.get(program);
  if (existing !== undefined) {
    return existing;
  }
  const count = program.instructions.length;
  const neighbors = new Uint8Array(count);
  const heightOutputs = new Set([AUTHORED_HEIGHT_OUTPUT, "_eeClosureDiffuseHeight", "_eeClosureGlossyHeight"]);
  const pending: number[] = [...heightOutputs].flatMap(name => [...(program.outputs[name] ?? [])]);
  for (const sample of program.samples) {
    pending.push(...sample.uv);
  }
  for (const read of program.productReads ?? []) {
    if (read.uv !== null) {
      pending.push(...read.uv);
    }
  }
  while (pending.length > 0) {
    const ref = pending.pop()!;
    if (neighbors[ref]) {
      continue;
    }
    neighbors[ref] = 1;
    pending.push(...program.instructions[ref]!.args);
  }

  const constants: number[] = [];
  const pointConstantExpr=pointHeight?new Map<number,string>():null;
  const parameterSlots: Record<string, { slot: number; channel: number; low: number; high: number }[]> =
    Object.create(null);
  const expressions: string[][] = [];
  const lines: string[] = [];
  const samples = new Map<number, string[]>();
  const products = new Map<number, string[]>();
  const decoded = new Map<number, string[]>();
  const textureQueries = Array<number>(program.samples.length).fill(0);
  const productQueries = Array<number>(program.productReads?.length ?? 0).fill(0);
  const sampleTransformSlots = Array<number>(program.samples.length).fill(-1);
  // A private authored input is an evaluator, never a caller-provided camera
  // color. Substitute only its real ray geometry inputs in the native ABI.
  const inputList: CompiledAppearanceInput[] = program.inputs.filter(input => input.name !== AUTHORED_SKY_INPUT);
  if (program.authoredSky) {
    for (const [name, width] of [[RAY_MATERIAL_INPUT.outgoing,3],[RAY_MATERIAL_INPUT.geometricNormal,3],[RAY_MATERIAL_INPUT.front,1]] as const) {
      if (!inputList.some(input => input.name === name)) inputList.push({name,width,domain:"geometry",range:{low:width===1?0:-1,high:1}});
    }
  }
  const actualInputs = Object.freeze(inputList);
  const inputSlots = new Map(actualInputs.map((input, slot) => [input.name, slot]));
  const inputPointCounts = Array<number>(actualInputs.length).fill(1);
  const skyBase = constants.length;
  if (program.authoredSky) constants.push(...program.authoredSky.words);
  const evaluatedSkyPoints = new Map<number, string>();
  const sourceCurveSlots=new Map<string,number>();
  let usedNoiseGradient = false;
  const spatial = DEPENDENCY.Surface | DEPENDENCY.Geometry | DEPENDENCY.View | DEPENDENCY.Nonlocal;
  const points = (ref: number): number =>
    neighbors[ref] && (program.instructions[ref]!.dependency & spatial) !== 0 ? 3 : 1;
  const expression = (ref: number, point: number): string =>
    expressions[ref]![point] ?? expressions[ref]![0]!;
  const loadConstant = (value: number): string => {
    const slot = constants.length;
    constants.push(value);
    return `native_material_constant(material_base, ${slot}u)`;
  };
  const queryPoints = (kind: "texture" | "product", index: number): number => {
    // A query shared by several channels must meet their complete neighbor demand.
    return program.instructions.some(
      (node, ref) =>
        (kind === "texture" ? node.sample === index : node.product === index) && points(ref) === 3
    )
      ? 3
      : 1;
  };
  const emitQuery = (
    kind: "sample" | "product",
    index: number,
    uv: readonly [number, number],
    pointCount: number
  ): string[] => {
    const prefix = `${kind}_${index}`;
    const coordinate = (point: number): string =>
      `vec2f(${expression(uv[0], point)}, ${expression(uv[1], point)})`;
    lines.push(`  let ${prefix}_c = ${coordinate(0)};`);
    lines.push(`  let ${prefix}_dx = ${coordinate(1)} - ${prefix}_c;`);
    lines.push(`  let ${prefix}_dy = ${coordinate(2)} - ${prefix}_c;`);
    let transform = (value: string, offset: boolean): string => value;
    if (kind === "sample") {
      const binding = program.samples[index]!.binding;
      sampleTransformSlots[index] = constants.length;
      const components = [
        ...binding.offset,
        ...binding.scale,
        Math.fround(Math.cos(binding.rotation)),
        Math.fround(Math.sin(binding.rotation))
      ];
      const fields = components.map(loadConstant);
      lines.push(`  let ${prefix}_offset = vec2f(${fields[0]}, ${fields[1]});`);
      lines.push(`  let ${prefix}_scale = vec2f(${fields[2]}, ${fields[3]});`);
      lines.push(`  let ${prefix}_rotation = vec2f(${fields[4]}, ${fields[5]});`);
      transform = (value: string, offset: boolean): string =>
        `${offset ? `${prefix}_offset + ` : ""}native_material_rotate(${value} * ${prefix}_scale, ${prefix}_rotation)`;
    }
    return Array.from({ length: pointCount }, (_, point) => {
      const name = `${prefix}_${point}`;
      // Automatic source BUMP from OBJECT displacement uses the authored
      // Cycles default .1 filter width. Its qualified source coordinate graphs
      // are affine UVs, so shift the actual sampled coordinate (not the base
      // color footprint or the unrelated material sampling policy).
      const sampleCoordinate=point!==0&&program.outputs._eeClosureObjectDisplacement!==undefined?
        `(${prefix}_c + 0.1*${prefix}_${point===1?"dx":"dy"})`:coordinate(point);
      lines.push(
        `  let ${name} = native_material_${kind}_${index}(material_base, ${transform(sampleCoordinate, true)}, ${transform(`${prefix}_dx`, false)}, ${transform(`${prefix}_dy`, false)});`
      );
      return name;
    });
  };

  for (let ref = 0; ref < count; ref++) {
    const node = program.instructions[ref]!;
    if (node.kind === "constant" || node.kind === "parameter") {
      if (node.parameter !== undefined) {
        (parameterSlots[node.parameter] ??= []).push({
          slot: constants.length,
          channel: node.channel!,
          low: node.range!.low,
          high: node.range!.high
        });
      }
      const name = `n_${ref}_0`;
      const stored = loadConstant(node.value!);
      // Literal graph constants are immutable code, unlike authored parameters.
      // Preserve directory slots while allowing native dead-code elimination.
      const literal = Object.is(node.value, -0) ? "-0.0" : `${node.value}`;
      const constantExpr=node.kind==="constant"&&!node.dataConstant?literal:stored;
      pointConstantExpr?.set(ref,constantExpr);
      lines.push(`  let ${name}: f32 = ${constantExpr};`);
      expressions.push([name]);
      continue;
    }
    if (node.kind === "texture") {
      const index = node.sample!;
      if (!samples.has(index)) {
        const pointCount = queryPoints("texture", index);
        samples.set(index, emitQuery("sample", index, program.samples[index]!.uv, pointCount));
        textureQueries[index] = pointCount;
      }
      expressions.push(samples.get(index)!.map((name) => `${name}.${"rgba"[node.channel!]}`));
      continue;
    }
    if (node.kind === "product" || node.kind === "normal-product") {
      const index = node.product!;
      const read = program.productReads![index]!;
      if (!products.has(index)) {
        if (read.field.constant !== undefined) {
          const components = Array.from({ length: 4 }, (_, channel) =>
            channel < read.field.width ? loadConstant(read.field.constant![channel]!) : "0.0"
          );
          const name = `product_${index}_0`;
          lines.push(`  let ${name} = vec4f(${components.join(", ")});`);
          products.set(index, [name]);
        } else {
          const pointCount = queryPoints("product", index);
          products.set(index, emitQuery("product", index, read.uv!, pointCount));
          productQueries[index] = pointCount;
        }
      }
      if (node.kind === "normal-product") {
        if (!decoded.has(index)) {
          decoded.set(
            index,
            products.get(index)!.map((product, point) => {
              const name = `normal_${index}_${point}`;
              lines.push(`  let ${name} = appearance_decode_normal_moment(${product}.xyz);`);
              return name;
            })
          );
        }
        expressions.push(
          decoded
            .get(index)!
            .map((name) =>
              node.channel! < 3
                ? `${name}.normal.${"xyz"[node.channel!]}`
                : node.channel === 3
                  ? `${name}.roughness`
                  : `f32(${name}.direction_valid)`
            )
        );
      } else {
        expressions.push(products.get(index)!.map((name) => `${name}.${"rgba"[node.channel!]}`));
      }
      continue;
    }
    if (
      node.kind === "operation" &&
      node.op === "source-noise-fbm" &&
      points(ref) === 3 &&
      node.args.length === 8 &&
      node.args.slice(3).every((arg) => points(arg) === 1)
    ) {
      usedNoiseGradient = true;
      const constVal = (arg: number): number | undefined => {
        const inst = program.instructions[arg];
        return inst && inst.kind === "constant" && !inst.dataConstant ? inst.value : undefined;
      };
      const scaleVal = constVal(node.args[3]!);
      const detailVal = constVal(node.args[4]!);
      const roughVal = constVal(node.args[5]!);
      const lacVal = constVal(node.args[6]!);
      const chVal = constVal(node.args[7]!);
      const zZero = constVal(node.args[2]!) === 0 && points(node.args[2]!) === 1;
      const n0 = `n_${ref}_0`;
      const n1 = `n_${ref}_1`;
      const n2 = `n_${ref}_2`;
      if (
        scaleVal !== undefined &&
        detailVal !== undefined &&
        roughVal !== undefined &&
        lacVal !== undefined &&
        chVal !== undefined &&
        Number.isFinite(scaleVal) &&
        Number.isInteger(detailVal) &&
        detailVal >= 0 &&
        detailVal <= 15 &&
        roughVal >= 0 &&
        roughVal <= 1 &&
        lacVal > 0 &&
        Number.isFinite(lacVal)
      ) {
        const detailU = detailVal | 0;
        let norm = 0;
        let amp = 1;
        for (let oct = 0; oct <= detailU; oct++) {
          norm = Math.fround(norm + amp);
          amp = Math.fround(amp * Math.fround(roughVal));
        }
        const inv2Norm = Math.fround(0.5 / norm);
        const maxFreq = Math.max(1.0, Math.pow(Math.max(lacVal, 1.0), detailU));
        const maxSafe = Math.fround(99999.0 / maxFreq);
        const cxyName = `ncxy_${ref}`;
        if (zZero) {
          const co0xy = `vec2f(${expression(node.args[0]!, 0)}, ${expression(node.args[1]!, 0)})`;
          const co1xy = `vec2f(${expression(node.args[0]!, 1)}, ${expression(node.args[1]!, 1)})`;
          const co2xy = `vec2f(${expression(node.args[0]!, 2)}, ${expression(node.args[1]!, 2)})`;
          if (chVal === 0) {
            lines.push(
              `  let ${cxyName} = ee_source_noise_fbm_cxy_z0(${co0xy}, ${co1xy} - ${co0xy}, ${co2xy} - ${co0xy}, ${scaleVal}, ${detailU}u, ${roughVal}, ${lacVal}, ${inv2Norm}, ${maxSafe});`
            );
          } else {
            lines.push(
              `  let ${cxyName} = ee_source_noise_fbm_cxy_xy(${co0xy}, ${co1xy} - ${co0xy}, ${co2xy} - ${co0xy}, ${scaleVal}, ${detailU}u, ${roughVal}, ${lacVal}, ${inv2Norm}, ${chVal}, ${maxSafe});`
            );
          }
        } else {
          const co0 = `vec3f(${expression(node.args[0]!, 0)}, ${expression(node.args[1]!, 0)}, ${expression(node.args[2]!, 0)})`;
          const co1 = `vec3f(${expression(node.args[0]!, 1)}, ${expression(node.args[1]!, 1)}, ${expression(node.args[2]!, 1)})`;
          const co2 = `vec3f(${expression(node.args[0]!, 2)}, ${expression(node.args[1]!, 2)}, ${expression(node.args[2]!, 2)})`;
          lines.push(
            `  let ${cxyName} = ee_source_noise_fbm_cxy_3d(${co0}, ${co1} - ${co0}, ${co2} - ${co0}, ${scaleVal}, ${detailU}u, ${roughVal}, ${lacVal}, ${inv2Norm}, ${chVal}, ${maxSafe});`
          );
        }
        lines.push(`  let ${n0}: f32 = ${cxyName}.x;`);
        lines.push(`  let ${n1}: f32 = ${cxyName}.y;`);
        lines.push(`  let ${n2}: f32 = ${cxyName}.z;`);
        expressions.push([n0, n1, n2]);
        continue;
      }
      const co0 = `vec3f(${expression(node.args[0]!, 0)}, ${expression(node.args[1]!, 0)}, ${expression(node.args[2]!, 0)})`;
      const co1 = `vec3f(${expression(node.args[0]!, 1)}, ${expression(node.args[1]!, 1)}, ${expression(node.args[2]!, 1)})`;
      const co2 = `vec3f(${expression(node.args[0]!, 2)}, ${expression(node.args[1]!, 2)}, ${expression(node.args[2]!, 2)})`;
      const tail = node.args.slice(3).map((arg) => expression(arg, 0)).join(", ");
      const gName = `ng_${ref}`;
      lines.push(`  let ${gName} = ee_source_noise_fbm_gradient(${co0}, ${tail});`);
      lines.push(`  let ${n0}: f32 = ${gName}.x;`);
      lines.push(`  var ${n1}: f32;`);
      lines.push(`  var ${n2}: f32;`);
      lines.push(`  if (ee_source_noise_gradient_valid(${gName})) {`);
      lines.push(`    ${n1} = ${gName}.x + dot(${gName}.yzw, ${co1} - ${co0});`);
      lines.push(`    ${n2} = ${gName}.x + dot(${gName}.yzw, ${co2} - ${co0});`);
      lines.push(`  } else {`);
      lines.push(`    ${n1} = ee_source_noise_fbm(${co1}, ${tail});`);
      lines.push(`    ${n2} = ee_source_noise_fbm(${co2}, ${tail});`);
      lines.push(`  }`);
      expressions.push([n0, n1, n2]);
      continue;
    }
    expressions.push(
      Array.from({ length: points(ref) }, (_, point) => {
        const name = `n_${ref}_${point}`;
        if (node.kind === "input" && node.input === AUTHORED_SKY_INPUT) {
          let value = evaluatedSkyPoints.get(point);
          if (value === undefined) {
            value = "ee_sky_ray_" + point;
            const member = ["center","x","y"][point];
            const ray = (name:string, swizzle:string) => "inputs."+member+"["+inputSlots.get(name)+"]."+swizzle;
            lines.push("  let "+value+" = ee_authored_sky_le(material_base+"+skyBase+"u, "+ray(RAY_MATERIAL_INPUT.outgoing,"xyz")+", "+ray(RAY_MATERIAL_INPUT.geometricNormal,"xyz")+", "+ray(RAY_MATERIAL_INPUT.front,"x")+");");
            evaluatedSkyPoints.set(point,value);
          }
          lines.push("  let "+name+": f32 = "+value+"."+"xyz"[node.channel!]+";");
          return name;
        }
        if(node.op==="source-curve"){
          const curve=node.sourceCurve;if(!curve)throw new RangeError("Missing exact native source curve");
          const key=JSON.stringify(curve);
          let slot=sourceCurveSlots.get(key);
          if(slot===undefined){
            slot=constants.length;
            constants.push(curve.min,curve.max,Number(curve.extrapolate),...curve.values);
            sourceCurveSlots.set(key,slot);
          }
          lines.push(`  let ${name}: f32 = native_material_source_curve(material_base,${slot}u,${expression(node.args[0]!,point)});`);
          return name;
        }
        const value =
          node.kind === "input"
            ? `inputs.${["center", "x", "y"][point]}[${inputSlots.get(node.input!)}].${"xyzw"[node.channel!]}`
            : operationWgsl(
                node.op!,
                node.args.map((arg) => expression(arg, point))
              );
        lines.push(`  let ${name}: f32 = ${value};`);
        return name;
      })
    );
    if (node.kind === "input" && node.input !== AUTHORED_SKY_INPUT) {
      const slot = inputSlots.get(node.input!)!;
      inputPointCounts[slot] = Math.max(inputPointCounts[slot]!, points(ref));
    }
  }
  const outputs: Record<string, readonly number[]> = Object.create(null);
  const result: string[] = [];
  for (const [name, refs] of Object.entries(program.outputs)) {
    outputs[name] = Object.freeze(
      refs.flatMap((ref) => {
        const count = heightOutputs.has(name) ? 3 : 1;
        return Array.from({length:count}, (_, point) => {
          const slot = result.length;
          result.push(expression(ref, point));
          return slot;
        });
      })
    );
  }
  const inputCount = Math.max(actualInputs.length, 1);
  const width = Math.max(result.length, 1);
  const hasNoiseFbm = program.instructions.some(i => i.op === "source-noise-fbm");
  const source =
    (program.authoredSky ? authoredDirectionalSkyWgsl("native_material_constant") : "") +
    (hasNoiseFbm ? AUTHORED_NOISE_WGSL : "") +
    (hasNoiseFbm && (usedNoiseGradient || pointHeight) ? AUTHORED_NOISE_GRADIENT_WGSL : "") +
    (program.instructions.some(i=>i.op==="source-saturation")?AUTHORED_SATURATION_WGSL:"")+
    (sourceCurveSlots.size?/* wgsl */`
fn native_material_source_curve(base:u32,slot:u32,v:f32)->f32 {
  let low=native_material_constant(base,slot);
  let high=native_material_constant(base,slot+1u);
  let extrap=native_material_constant(base,slot+2u)>0.0;
  let u=(v-low)/(high-low);
  let data=slot+3u;
  if(extrap&&u<0.0) {
    let a=native_material_constant(base,data);
    return a+(a-native_material_constant(base,data+1u))*(-u)*256.0;
  }
  if(extrap&&u>1.0) {
    let b=native_material_constant(base,data+256u);
    return b+(b-native_material_constant(base,data+255u))*(u-1.0)*256.0;
  }
  let x=clamp(u,0.0,1.0)*256.0;
  let i=min(255u,u32(x));
  let t=x-f32(i);
  return (1.0-t)*native_material_constant(base,data+i)+t*native_material_constant(base,data+i+1u);
}
`:"") +
    (decoded.size ? APPEARANCE_NORMAL_FILTER_WGSL : "") +
    /* wgsl */ `
fn native_material_rotate(value: vec2f, rotation: vec2f) -> vec2f {
  return vec2f(rotation.x * value.x - rotation.y * value.y, rotation.y * value.x + rotation.x * value.y);
}
struct NativeMaterialInputs {
  center: array<vec4f, ${inputCount}>,
  x: array<vec4f, ${inputCount}>,
  y: array<vec4f, ${inputCount}>,
}
fn native_material_evaluate(material_base: u32, inputs: NativeMaterialInputs) -> array<f32, ${width}> {
${lines.join("\n")}
  return array<f32, ${width}>(${result.length ? result.join(", ") : "0.0"});
}
`;
  const point=pointHeight?nativePointHeightWgsl(program,{heightOutputs,constantExpr:pointConstantExpr!,inputSlots,transformSlots:sampleTransformSlots,curveSlots:sourceCurveSlots,width}):undefined;
  const completeSource=source+(point?.source??"");
  const key = JSON.stringify([
    completeSource,
    actualInputs.map((input) => [input.name, input.width, input.domain]),
    program.samples.map((sample) => [sample.binding.decode, sample.readMask]),
    program.productReads?.map((read) => [read.field.width, read.field.format, read.uv === null]) ?? [],
    outputs
  ]);
  const lowered: NativeMaterialProgram = Object.freeze({
    source:completeSource,
    key,
    ...(point?{pointHeight:true,pointHeightSamples:point.samples}:{}),
    constants: Object.freeze(constants),
    outputs: Object.freeze(outputs),
    outputCount: result.length,
    inputCount: actualInputs.length,
    inputPointCounts: Object.freeze(inputPointCounts),
    inputs: actualInputs,
    parameterSlots: Object.freeze(
      Object.fromEntries(
        Object.entries(parameterSlots).map(([name, slots]) => [
          name,
          Object.freeze(slots.map((slot) => Object.freeze(slot)))
        ])
      )
    ),
    textureQueries: Object.freeze(textureQueries),
    productQueries: Object.freeze(productQueries),
    sampleTransformSlots: Object.freeze(sampleTransformSlots),
    dependencies: Object.freeze(program.instructions.map((node) => node.dependency)),
    frequencies: Object.freeze(program.instructions.map((node) => nativeFrequency(node.dependency)))
  });
  if (Object.isFrozen(program)) {
    cache.set(program, lowered);
  }
  return lowered;
}

/** Dynamic values use the compiled input slots. Geometry/view CXY remains the shader consumer's responsibility.
 * This is a CPU publication snapshot, not a second GPU uniform store. Every live dynamic input is required. */
export function nativeMaterialDynamicInputs(
  program: NativeMaterialProgram,
  inputs: Readonly<Record<string, readonly number[]>>
): Float32Array<ArrayBuffer> {
  const result = new Float32Array(Math.max(program.inputCount, 1) * 4);
  for (const name of Object.keys(inputs)) {
    if (
      !program.inputs.some(
        (input) => input.name === name && (input.domain === "dynamic" || input.domain === "nonlocal")
      )
    ) {
      throw new RangeError(`Unknown native material dynamic input '${name}'`);
    }
  }
  program.inputs.forEach((input, slot) => {
    if (input.domain !== "dynamic" && input.domain !== "nonlocal") {
      return;
    }
    const value = inputs[input.name];
    if (value === undefined || value.length !== input.width) {
      throw new RangeError(`Native material input '${input.name}' requires ${input.width} components`);
    }
    value.forEach((component, channel) => {
      const rounded = Math.fround(component);
      if (!Number.isFinite(rounded) || rounded < input.range.low || rounded > input.range.high) {
        throw new RangeError(`Native material input '${input.name}' violates its range`);
      }
      result[slot * 4 + channel] = rounded;
    });
  });
  return result;
}

/** Validated numeric edits produce a new CPU snapshot; never mutate a live publication. */
export function nativeMaterialParameters(
  program: NativeMaterialProgram,
  edits: Readonly<Record<string, readonly number[]>> = {}
): Float32Array<ArrayBuffer> {
  const values = Float32Array.from(program.constants);
  for (const [name, components] of Object.entries(edits)) {
    const slots = program.parameterSlots[name];
    if (slots === undefined) {
      throw new RangeError(`Unknown native material parameter '${name}'`);
    }
    if (components.length > 4 || !components.every((value) => Number.isFinite(Math.fround(value)))) {
      throw new RangeError(`Native material parameter '${name}' requires finite f32 components`);
    }
    // DCE may keep only selected channels, but an edit must still supply every live channel.
    for (const slot of slots) {
      const value = Math.fround(components[slot.channel]!);
      if (!Number.isFinite(value) || value < slot.low || value > slot.high) {
        throw new RangeError(`Native material parameter '${name}' violates its range`);
      }
      values[slot.slot] = value;
    }
  }
  return values;
}

/** Select an existing lowered evaluator without renumbering its publication ABI.
 * Scalar native IR has one generated let per expression. Walking identifier
 * dependencies retains C/X/Y, texture transforms and decode operations exactly;
 * unused texture callbacks (including VT feedback) are removed before WGSL DCE.
 */
export function projectNativeMaterial(
  program: NativeMaterialProgram,
  names: readonly string[],
): NativeMaterialProgram {
  const start = program.source.indexOf("fn native_material_evaluate(");
  const body = program.source.slice(start);
  const returned = /return array<f32, \d+>\(([^;]+)\);/.exec(body);
  if (start < 0 || !returned) {
    throw new Error("Native projection requires the lowered scalar evaluator");
  }
  const expressions = returned[1]!.split(", ");
  const outputs = Object.fromEntries(
    Object.entries(program.outputs).filter(([name]) => names.includes(name)),
  );
  const selected = new Set(Object.values(outputs).flat());
  const values = expressions.map((value, index) => (selected.has(index) ? value : "0.0"));
  const definitions = new Map<string, string>();
  for (const line of body.split("\n")) {
    const match = /^  let (\w+)(?:\s*:.*)? = /.exec(line);
    if (match) {
      definitions.set(match[1]!, line);
    }
  }
  const live = new Set<string>();
  const pending = values.flatMap((value) => value.match(/\b\w+\b/g) ?? []);
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (live.has(name)) {
      continue;
    }
    live.add(name);
    const definition = definitions.get(name);
    if (definition) {
      pending.push(...(definition.slice(definition.indexOf("=") + 1).match(/\b\w+\b/g) ?? []));
    }
  }
  const projected = body
    .split("\n")
    .filter((line) => {
      const match = /^  let (\w+)(?:\s*:.*)? = /.exec(line);
      return !match || live.has(match[1]!);
    })
    .join("\n")
    .replace(returned[0], `return array<f32, ${Math.max(program.outputCount, 1)}>(${values.join(", ")});`);
  const source = program.source.slice(0, start) + projected;
  const inputPointCounts = program.inputs.map((_, index) =>
    source.includes(`inputs.x[${index}]`) || source.includes(`inputs.y[${index}]`)
      ? 3
      : source.includes(`inputs.center[${index}]`)
        ? 1
        : 0,
  );
  return Object.freeze({
    ...program,
    source,
    key: `${program.key}/projection/${names.join(",")}`,
    outputs,
    inputPointCounts,
  });
}
