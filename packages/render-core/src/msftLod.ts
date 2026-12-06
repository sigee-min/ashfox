import type * as THREE from 'three';
import type {
  GLTFLoader,
  GLTFLoaderPlugin,
  GLTFParser,
} from 'three/examples/jsm/loaders/GLTFLoader.js';

interface MsftLodJson {
  readonly nodes?: readonly {
    readonly extensions?: { readonly MSFT_lod?: { readonly ids?: readonly number[] } };
  }[];
}

const attachNodeLodTiers = async (
  parser: GLTFParser,
  index: number,
  ids: readonly number[],
): Promise<void> => {
  const lod0 = (await parser.getDependency('node', index)) as THREE.Object3D | undefined;
  const host = lod0?.parent;
  if (!host) return;
  for (const id of ids) {
    const tier = (await parser.getDependency('node', id)) as THREE.Object3D | undefined;
    if (tier && !tier.parent) host.add(tier);
  }
};

/**
 * GLTFLoader plugin for `MSFT_lod`. Ashfox exports list only LOD0 in the scene
 * (`LOD0.extensions.MSFT_lod.ids` holds lower tiers); this attaches them under LOD0's parent.
 */
export const msftLodPlugin = (parser: GLTFParser): GLTFLoaderPlugin => ({
  name: 'MSFT_lod',
  async afterRoot(): Promise<void> {
    const nodeDefs = (parser.json as MsftLodJson).nodes ?? [];
    for (let index = 0; index < nodeDefs.length; index += 1) {
      const ids = nodeDefs[index]?.extensions?.MSFT_lod?.ids;
      if (Array.isArray(ids) && ids.length > 0) await attachNodeLodTiers(parser, index, ids);
    }
  },
});

/** Registers {@link msftLodPlugin} on a GLTFLoader and returns it. */
export const registerMsftLod = <T extends GLTFLoader>(loader: T): T => {
  loader.register(msftLodPlugin);
  return loader;
};
