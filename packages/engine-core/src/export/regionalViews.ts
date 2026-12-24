/** The named views of a world, resolved with the overrides of one capture before it is built. */
import { readRegionalWorld, type RegionalWorldSource } from '../compiler/directory/regionalWorld';
import { resolveWorldPreviews, type WorldPreviewRequest } from '../compiler/camera/views';
import { validateAssetDeclarations } from '../project/directory/declarations';
import { regionalViewContext } from './targets/gltf/world/regional/scene';

export const resolveRegionalViews = (source: RegionalWorldSource, request: WorldPreviewRequest) => {
  const { intent, input, read } = readRegionalWorld(source);
  const declared = validateAssetDeclarations('world', [], intent.previews, source.entryPath);
  return resolveWorldPreviews(declared, request, {
    ...regionalViewContext(input, read),
    unit: { previews: intent.previews },
  });
};
