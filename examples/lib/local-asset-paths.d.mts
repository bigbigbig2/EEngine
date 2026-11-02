export interface LocalAssetPaths {
  cook: string;
  root: string;
}
export interface LocalAssetScene {
  route: string;
  metadataRoute?: string;
  command: string;
}
export function localAssetPaths(repositoryRoot: string, scene: string): LocalAssetPaths;
export const localAssetScenes: Record<string, LocalAssetScene>;
