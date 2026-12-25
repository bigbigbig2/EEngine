import { resolve } from "node:path";

/** Filesystem ownership only; browser URLs stay independent of .local. */
export function localAssetPaths(repositoryRoot, scene) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(scene)) {
    throw new Error(`Invalid local asset scene: ${scene}`);
  }
  const root = resolve(repositoryRoot, ".local/assets", scene);
  return {
    root,
    cook: process.env.EENGINE_COOK_WORKSPACE
      ? resolve(process.env.EENGINE_COOK_WORKSPACE, scene)
      : resolve(root, ".cook")
  };
}

export const localAssetScenes = {
  "virtual-texture-terrain": { route: "modules/virtual-texture-terrain/assets/cooked/", command: "cook:vt-terrain" },
  "virtual-texture": { route: "modules/virtual-texture/assets/cooked/", command: "cook:vt" },
  weather: { route: "modules/weather/assets/cooked/", command: "prepare:weather" },
  "sea-island": { route: "modules/sea-island/assets/cooked/", command: "prepare:sea-island" },
  "hello-hdr-gltf": { route: "modules/hello-hdr-gltf/assets/cooked/", command: "cook:hello-hdr-gltf" },
  "hello-standard": { route: "modules/hello-standard/assets/cooked/", command: "cook:hello-standard" },
  bistro: { route: "assets/local-bistro/cooked/", command: "cook:bistro" },
  "bistro-smoke": { route: "assets/local-bistro/cooked-smoke/", command: "cook:bistro-smoke" },
  dungeon: {
    route: "integrated/dungeon-warkarma-texture-compression/assets/cooked/",
    command: "cook:dungeon-base"
  },
  "dungeon-playground": {
    route: "integrated/dungeon-warkarma-texture-compression/assets/playground-cooked/",
    command: "cook:dungeon"
  },
  sponza: {
    route: "integrated/sponza/assets/cooked/",
    metadataRoute: "integrated/sponza/assets/scene-info.json",
    command: "cook:sponza"
  },
  "xegtao-living-room": {
    route: "modules/xegtao-living-room/assets/cooked/",
    metadataRoute: "modules/xegtao-living-room/assets/scene-info.json",
    command: "cook:ao-room"
  },
  "blender-classroom": {
    route: "blender-scenes/assets/classroom/cooked/",
    metadataRoute: "blender-scenes/assets/classroom/scene-info.json",
    sourceMaterialRoute: "blender-scenes/assets/classroom/source-material-assets/",
    command: "cook:blender -- classroom"
  },
  "blender-barcelona": {
    route: "blender-scenes/assets/barcelona/cooked/",
    metadataRoute: "blender-scenes/assets/barcelona/scene-info.json",
    sourceMaterialRoute: "blender-scenes/assets/barcelona/source-material-assets/",
    command: "cook:blender -- barcelona"
  },
  "blender-lone-monk": {
    route: "blender-scenes/assets/lone-monk/cooked/",
    metadataRoute: "blender-scenes/assets/lone-monk/scene-info.json",
    sourceMaterialRoute: "blender-scenes/assets/lone-monk/source-material-assets/",
    command: "cook:blender -- lone-monk"
  }
};
