import type { Growth } from './growth';
import type { WorldSourceUnit } from '../../project/world/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import {
  importedNaturalFamilies,
  naturalImportHint,
  resolveNaturalPropAsset,
  type WorldNaturalCatalog,
} from './naturalCatalog';

/**
 * Fails closed when an authored scatter or POI names a natural block prop (`sandstone_rock`,
 * `oak_log`, `field_hedge`, ...) whose prop-tagged family the world does not import: natural
 * stamping draws only `naturalProps`, so such a rule would place nothing.
 */
export const assertWorldNaturalImports = (
  growth: Growth,
  source: WorldSourceUnit,
  naturalProps: WorldNaturalCatalog,
  file: string,
): void => {
  const available = importedNaturalFamilies(naturalProps);
  const uses = [
    ...source.scatters.map((s) => ({ kind: 'scatter', ...s })),
    ...source.pois.map((p) => ({ kind: 'poi', ...p })),
  ];
  for (const use of uses) {
    const hit = resolveNaturalPropAsset(growth, use.asset);
    if (!hit || available.includes(hit.family)) continue;
    failWorldImport(
      file,
      use.span,
      `${use.kind} ${use.name} asset ${use.asset} to resolve through an imported natural family (${naturalImportHint(hit.family)})`,
      `${hit.family} not imported`,
    );
  }
};
