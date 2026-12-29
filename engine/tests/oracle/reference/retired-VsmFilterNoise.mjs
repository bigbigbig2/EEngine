// Independent historical reference, originally engine/src/render/vsm/VsmFilterNoise.ts at 08495d88d.
// Exact ES2022 output of the former source; only module/asset paths relocated.
import { deserialize_texture_image } from "../../../.test-dist/texture/deserialize_texture_image.js";
import { packVsmFilterData, VSM_FILTER_NOISE_WIDTH, VSM_FILTER_NOISE_HEIGHT, VSM_FILTER_NOISE_PHASES, } from "../../../.test-dist/gpu/GpuVsmFilterAbi.js";
let loaded;
/** CPU asset only. The lighting publication owns GPU allocation and retirement.
 * Failed fetch/validation is reported and can be retried; no random fallback. */
export function loadVsmFilterData() {
    if (!loaded) {
        loaded = (async () => {
            const response = await fetch(new URL("../../../src/render/assets/textures/stbn_vec1.bin", import.meta.url));
            if (!response.ok) {
                throw new Error(`VSM STBN load failed: HTTP ${response.status}`);
            }
            const image = deserialize_texture_image(await response.arrayBuffer());
            if (image.width !== VSM_FILTER_NOISE_WIDTH ||
                image.height !== VSM_FILTER_NOISE_HEIGHT ||
                image.depth !== VSM_FILTER_NOISE_PHASES ||
                image.channel_count !== 1 ||
                image.data_type !== "uint8" ||
                !(image.source instanceof ArrayBuffer)) {
                throw new Error("VSM STBN asset has an unsupported scalar sequence layout");
            }
            return packVsmFilterData(new Uint8Array(image.source));
        })().catch((error) => {
            loaded = undefined;
            throw error;
        });
    }
    return loaded;
}
