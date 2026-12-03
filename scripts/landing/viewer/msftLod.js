/**
 * GLTFLoader plugin for `MSFT_lod`. Ashfox exports list only LOD0 in the scene (lower
 * tiers are reachable through `LOD0.extensions.MSFT_lod.ids`), so plain loaders render a
 * single tier. This plugin loads those referenced nodes and parents them beside LOD0,
 * where the name-based `*_LOD1` / `*_LOD2` switching in `lod.js` picks them up. Node
 * loads go through the parser cache, so skinned tiers bind to the same bone objects.
 */
export const msftLodPlugin = (parser) => ({
  name: 'MSFT_lod',
  async afterRoot() {
    const nodeDefs = parser.json.nodes ?? [];
    for (let index = 0; index < nodeDefs.length; index += 1) {
      const ids = nodeDefs[index]?.extensions?.MSFT_lod?.ids;
      if (!Array.isArray(ids) || ids.length === 0) continue;
      const lod0 = await parser.getDependency('node', index);
      const host = lod0?.parent;
      if (!host) continue;
      for (const id of ids) {
        const tier = await parser.getDependency('node', id);
        if (tier && !tier.parent) host.add(tier);
      }
    }
  },
});

/** Registers {@link msftLodPlugin} on a GLTFLoader and returns it. */
export const registerMsftLod = (loader) => loader.register(msftLodPlugin);
