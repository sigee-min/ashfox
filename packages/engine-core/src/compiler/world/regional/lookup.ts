/** The content a resolved pack reference stands for. */
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldPackContent, WorldResolvedRef } from '../../../project/world/intent';
import { RegionalFailure, type RegionalPack, type StructureShapeGrid } from './types';

type Content = WorldPackContent<StructureShapeGrid>;

export const contentOf = <K extends Content['kind']>(
  packs: readonly RegionalPack[],
  ref: WorldResolvedRef,
  kind: K,
  span: SourceSpan,
): Extract<Content, { readonly kind: K }> => {
  const pack = packs.find((entry) => entry.module.path === ref.packPath);
  const content = pack?.content[ref.name];
  if (content?.kind !== kind) {
    const message = `Pack "${ref.packPath}" holds no ${kind} content for "${ref.name}".`;
    throw new RegionalFailure({ code: 'world.pack-content', message, span });
  }
  return content as Extract<Content, { readonly kind: K }>;
};
