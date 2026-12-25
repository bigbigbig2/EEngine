import type { AppearanceOp } from "../material/AppearanceGraph.js";

/** Pure scalar math shared by native backends. No execution protocol or resources. */
export function operationWgsl(op: AppearanceOp, args: readonly string[]): string {
  const [a, b, c] = args;
  switch (op) {
    case "add":
      return `(${a} + ${b})`;
    case "subtract":
      return `(${a} - ${b})`;
    case "multiply":
      return `(${a} * ${b})`;
    case "divide":
      return `(${a} / ${b})`;
    case "min":
    case "max":
    case "pow":
      return `${op}(${a}, ${b})`;
    case "sin":
    case "cos":
    case "abs":
    case "sqrt":
      return `${op}(${a})`;
    case "source-saturation":
      return `ee_source_saturation(vec3f(${a},${b},${c}),${args[3]},u32(${args[4]}))`;
    case "source-noise-fbm":
      return `ee_source_noise_fbm(vec3f(${a},${b},${c}),${args.slice(3).join(",")})`;
    case "source-curve":
      throw new RangeError("Source curve requires its exact native constant table");
    case "source-srgb":
      return `select(pow(max(0.0, (${a} + 0.055) / 1.055), 2.4), ${a} / 12.92, ${a} <= 0.04045)`;
    case "clamp":
      return `clamp(${a}, ${b}, ${c})`;
    // Keep the explicitly rounded scalar IR sequence; do not silently change to a fused lerp.
    case "mix":
      return `((${a} * (1.0 - ${c})) + (${b} * ${c}))`;
  }
}
