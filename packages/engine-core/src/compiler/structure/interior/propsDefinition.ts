import type {
  ConcretePropKind,
  InteriorPropKind,
  InteriorPropSpec,
  StyleDna,
  StyleDnaArch,
} from './contract';
import {
  authoredPropSizeB,
  buildCounterBoxes,
  buildTableBoxes,
  type JoinEdges,
  type LocalBoxDraft,
  type LocalPropGeometry,
  type StyleMaterials,
} from './propsGeo';
import {
  buildAnvilBoxes,
  buildBenchBoxes,
  buildCookingStoveBoxes,
  buildFireplaceBoxes,
  buildGrainSacksBoxes,
  buildLinenBasketBoxes,
  buildLoomBoxes,
  buildPotRackBoxes,
  buildQuenchTroughBoxes,
  buildSpiceShelfBoxes,
  buildToolRackBoxes,
  buildWashstandBoxes,
  buildWoodpileBoxes,
} from './propsCraft';
import {
  buildBedBoxes,
  buildCeilingLightBoxes,
  buildChairGeometry,
  buildCushionGeometry,
  buildNightstandBoxes,
  buildRugBoxes,
  buildShelvingBoxes,
  buildStoolGeometry,
  buildStorageBoxes,
  buildTerminalBoxes,
} from './propsUnits';
import { buildPewGeometry, buildSofaGeometry } from './propsSofa';
interface JoinRule {
  readonly group: string;
  readonly mode: 'run' | 'corner';
}

interface DraftCtx {
  readonly spec: InteriorPropSpec;
  readonly w16: number;
  readonly d16: number;
  readonly mat: StyleMaterials;
  readonly joins: JoinEdges;
  readonly style: StyleDna['furn'];
  readonly seed: number;
}

interface PropGeometryVariant {
  readonly build: (c: DraftCtx) => LocalPropGeometry;
  readonly joinGroup?: JoinRule;
}

interface PropDefinition {
  readonly variant: (style: StyleDnaArch) => PropGeometryVariant;
  readonly fixture?: 'cover' | 'suspended' | 'rack' | 'ledge';
  readonly fixedDepthB?: number;
}

type PropMetadata = Omit<PropDefinition, 'variant'> & { readonly joinGroup?: JoinRule };

const geometryProp = (
  build: PropGeometryVariant['build'],
  metadata: PropMetadata = {},
): PropDefinition => {
  const { joinGroup, ...rest } = metadata;
  const variant: PropGeometryVariant = joinGroup ? { build, joinGroup } : { build };
  return { variant: () => variant, ...rest };
};

const prop = (
  build: (c: DraftCtx) => readonly LocalBoxDraft[],
  surfaceY16: number,
  metadata?: PropMetadata,
): PropDefinition => geometryProp((c) => ({ boxes: build(c), surfaceY16 }), metadata);

const topSurface = (boxes: readonly LocalBoxDraft[]): LocalPropGeometry => {
  const surfaceY16 = boxes.reduce((top, box) => Math.max(top, box.to[1]), -Infinity);
  return { boxes, surfaceY16 };
};

const SOFA_PEW_VARIANT: PropGeometryVariant = {
  build: (c) => buildPewGeometry(c.w16, c.mat),
};

const SOFA_UPHOLSTERED_VARIANT: PropGeometryVariant = {
  build: (c) => buildSofaGeometry(c.w16, c.mat, c.joins),
  joinGroup: { group: 'sofa', mode: 'run' },
};

/** Exhaustive concrete geometry and its local metadata; composite AST groupings expand separately. */
const PROP_DEFINITIONS: Readonly<Record<ConcretePropKind, PropDefinition>> = {
  table: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style), 16, {
    joinGroup: { group: 'table', mode: 'corner' },
  }),
  dining_set: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style), 16),
  low_table: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, true, c.style), 8),
  counter: prop((c) => buildCounterBoxes(c.w16, c.d16, c.mat, false, c.style), 14),
  l_counter: prop((c) => buildCounterBoxes(c.w16, c.d16, c.mat, true, c.style), 14),
  sofa: {
    variant: (style) => (style === 'gothic' ? SOFA_PEW_VARIANT : SOFA_UPHOLSTERED_VARIANT),
    fixedDepthB: 1,
  },
  chair: geometryProp((c) => buildChairGeometry(c.mat, false)),
  swivel_chair: geometryProp((c) => buildChairGeometry(c.mat, true)),
  stool: geometryProp((c) => buildStoolGeometry(c.mat)),
  cushion: geometryProp((c) => buildCushionGeometry(c.mat)),
  rug: prop((c) => buildRugBoxes(c.w16, c.d16, c.mat), 0.75, { fixture: 'cover' }),
  bed: prop((c) => buildBedBoxes(c.w16, c.d16, c.mat), 9.4),
  nightstand: prop((c) => buildNightstandBoxes(c.mat), 12.4),
  shelving: geometryProp((c) => {
    const wall = c.spec.mount_on === 'wall';
    return { boxes: buildShelvingBoxes(c.w16, c.mat, wall, c.seed), surfaceY16: wall ? 1.5 : 28 };
  }),
  wall_shelf: prop((c) => buildShelvingBoxes(c.w16, c.mat, true, c.seed), 1.5),
  terminal: prop((c) => buildTerminalBoxes(c.w16, c.mat, c.joins), 12, {
    joinGroup: { group: 'terminal', mode: 'run' },
    fixedDepthB: 1,
  }),
  console_terminal: prop((c) => buildTerminalBoxes(c.w16, c.mat, c.joins), 12, {
    joinGroup: { group: 'terminal', mode: 'run' },
    fixedDepthB: 1,
  }),
  fireplace: prop((c) => buildFireplaceBoxes(c.w16, c.mat), 25),
  barrel_rack: prop((c) => buildStorageBoxes('barrel_rack', c.w16, c.mat), 14),
  display_case: prop((c) => buildStorageBoxes('display_case', c.w16, c.mat), 25.5),
  cabinet: prop((c) => buildStorageBoxes('cabinet', c.w16, c.mat), 24),
  wardrobe: prop((c) => buildStorageBoxes('wardrobe', c.w16, c.mat), 30.5),
  holo_screen: prop((c) => buildStorageBoxes('holo_screen', c.w16, c.mat), 3),
  pendant: prop((c) => buildCeilingLightBoxes('pendant', c.mat, c.spec.drop_b), 12, {
    fixture: 'suspended',
  }),
  chandelier: prop((c) => buildCeilingLightBoxes('chandelier', c.mat, c.spec.drop_b), 16, {
    fixture: 'suspended',
  }),
  custom_prop: prop(() => [], 0),
  cooking_stove: prop((c) => buildCookingStoveBoxes(c.w16, c.mat), 15.2),
  pot_rack: geometryProp((c) => topSurface(buildPotRackBoxes(c.w16, c.mat, c.spec.drop_b)), {
    fixture: 'rack',
  }),
  washstand: prop((c) => buildWashstandBoxes(c.mat), 12.6),
  loom: prop((c) => buildLoomBoxes(c.w16, c.mat), 26.6),
  woodpile: prop((c) => buildWoodpileBoxes(c.mat), 9.4),
  grain_sacks: prop((c) => buildGrainSacksBoxes(c.mat), 10.2),
  linen_basket: prop((c) => buildLinenBasketBoxes(c.mat), 10.2),
  spice_shelf: prop((c) => buildSpiceShelfBoxes(c.w16, c.mat), 6.6, { fixture: 'ledge' }),
  tool_rack: prop((c) => buildToolRackBoxes(c.w16, c.mat), 18.4, { fixture: 'rack' }),
  quench_trough: prop((c) => buildQuenchTroughBoxes(c.w16, c.mat), 11.2),
  anvil: prop((c) => buildAnvilBoxes(c.mat), 15),
  bench: geometryProp((c) => topSurface(buildBenchBoxes(c.w16, c.mat))),
};

const isConcretePropKind = (kind: InteriorPropKind): kind is ConcretePropKind =>
  Object.hasOwn(PROP_DEFINITIONS, kind);

const propDefinition = (kind: InteriorPropKind): PropDefinition => {
  if (!isConcretePropKind(kind)) throw new Error(`Unknown concrete interior prop: ${kind}`);
  return PROP_DEFINITIONS[kind];
};

export const resolvePropGeometry = (spec: InteriorPropSpec, defaultFurn: StyleDnaArch) => {
  const definition = propDefinition(spec.kind);
  const style = spec.style_override ?? defaultFurn;
  const variant = definition.variant(style);
  const poseSizeB = authoredPropSizeB(spec);
  const localSizeB: readonly [number, number] = [
    poseSizeB[0],
    definition.fixedDepthB ?? poseSizeB[1],
  ];
  return { definition, style, variant, poseSizeB, localSizeB };
};
