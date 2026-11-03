import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
// Source-only Node tests resolve emitted engine specifiers; browser resolution
// and renderer algorithms are unchanged.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith(".js") && context.parentURL?.includes("/engine/src/")) {
      const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
      if (existsSync(source)) return next(source.href, context);
    }
    return next(specifier, context);
  }
});
