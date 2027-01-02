import {
  AnimationChannel,
  type AnimationProperty,
  type AnimationInterpolation
} from "../../animation/AnimationChannel.js";
import { AnimationClip } from "../../animation/AnimationClip.js";
import { readGlbAccessorValues } from "../../assets/web-cook/gltf/GlbPrimitiveCanonicalizer.js";
import { glbAccessorInfo, type GltfCatalogDocument } from "./streaming/GlbSceneCatalog.js";
import type { GlbRangeReadableSource } from "./streaming/GlbRangeSource.js";

/** Range-decodes animation samplers only, without loading geometry or a SceneBundle. */
export async function readGlbAnimationClips(
  source: GlbRangeReadableSource,
  selected: ReadonlySet<number>,
  maxBytes: number
): Promise<AnimationClip[]> {
  const doc = source.json as GltfCatalogDocument & {
    animations?: readonly {
      name?: string;
      channels: readonly { sampler: number; target: { node?: number; path: string } }[];
      samplers: readonly { input: number; output: number; interpolation?: string }[];
    }[];
  };
  let bytes = 0;
  const clips: AnimationClip[] = [];
  const cache = new Map<number, Float32Array>();
  const read = async (index: number, components: number): Promise<Float32Array> => {
    const accessor = glbAccessorInfo(doc.accessors ?? [], doc.bufferViews ?? [], doc.buffers ?? [], index);
    if (accessor.componentType !== 5126 || accessor.normalized || accessor.componentCount !== components)
      throw new Error("Animation accessor requires the declared FLOAT shape");
    if (cache.has(index)) return cache.get(index)!;
    const allocated = accessor.count * components * 4;
    if (bytes + allocated * 2 + accessor.byteLength > maxBytes)
      throw new RangeError("Animation exceeds model metadata byte budget");
    bytes += allocated;
    const values = await readGlbAccessorValues(accessor, {
      readRange: (r) => source.readBufferRange(r.bufferIndex, r.byteOffset, r.byteLength)
    });
    cache.set(index, values);
    return values;
  };
  for (const animation of doc.animations ?? []) {
    const channels: AnimationChannel[] = [];
    for (const channel of animation.channels) {
      const id = channel.target.node;
      if (!Number.isSafeInteger(id) || !doc.nodes?.[id!]) throw new Error("Animation target node is missing");
      if (!selected.has(id!)) continue;
      if (!(["translation", "rotation", "scale", "weights"] as string[]).includes(channel.target.path))
        throw new Error(`Unsupported model animation path '${channel.target.path}'`);
      const sampler = animation.samplers[channel.sampler];
      if (!sampler) throw new Error("Animation sampler is missing");
      const times = await read(sampler.input, 1);
      const isWeights = channel.target.path === "weights";
      const accessorComponents = isWeights ? 1 : channel.target.path === "rotation" ? 4 : 3;
      const values = await read(sampler.output, accessorComponents);
      const factor = sampler.interpolation === "CUBICSPLINE" ? 3 : 1;
      const denom = Math.max(1, times.length * factor);
      const weightComponents = isWeights ? Math.round(values.length / denom) : accessorComponents;
      if (isWeights && (weightComponents < 1 || weightComponents * denom !== values.length)) {
        throw new Error("Morph target weights animation accessor length does not match keyframe count");
      }
      if (bytes + times.byteLength + values.byteLength > maxBytes)
        throw new RangeError("Animation channels exceed model metadata byte budget");
      bytes += times.byteLength + values.byteLength;
      channels.push(
        new AnimationChannel({
          nodeId: id!,
          property: channel.target.path as AnimationProperty,
          interpolation: sampler.interpolation as AnimationInterpolation | undefined,
          times,
          values,
          ...(isWeights ? { componentCount: weightComponents } : {})
        })
      );
    }
    if (channels.length) clips.push(new AnimationClip(animation.name ?? "", channels));
  }
  return clips;
}
