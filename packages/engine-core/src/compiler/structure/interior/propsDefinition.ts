import type {
  ConcretePropKind,
  InteriorPropKind,
  InteriorPropSpec,
  StyleDna,
  StyleDnaArch,
} from './contract';
import {
  authoredPropSizeB,
  box16,
  buildCounterBoxes,
  buildPewBoxes,
  buildSofaBoxes,
  buildTableBoxes,
  type JoinEdges,
  type LocalBoxDraft,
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
  buildChairBoxes,
  buildCushionBoxes,
  buildNightstandBoxes,
  buildRugBoxes,
  buildShelvingBoxes,
  buildStoolBoxes,
  buildStorageBoxes,
  buildTerminalBoxes,
} from './propsUnits';
import type { PropJoinGroup } from './propsJoin';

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
  readonly build: (c: DraftCtx) => readonly LocalBoxDraft[];
  readonly joinGroup?: PropJoinGroup;
}

interface PropDefinition {
  readonly variant: (style: StyleDnaArch) => PropGeometryVariant;
  readonly surfaceHeight16: number;
  readonly wallSurfaceHeight16?: number;
  readonly tagAll?: true;
  readonly fixedDepthB?: number;
}

const prop = (
  build: PropGeometryVariant['build'],
  surfaceHeight16: number,
  metadata: Omit<PropDefinition, 'variant' | 'surfaceHeight16'> & {
    readonly joinGroup?: PropJoinGroup;
  } = {},
): PropDefinition => {
  const { joinGroup, ...rest } = metadata;
  const fixedVariant: PropGeometryVariant = joinGroup ? { build, joinGroup } : { build };
  return { variant: () => fixedVariant, surfaceHeight16, ...rest };
};

const SOFA_PEW_VARIANT: PropGeometryVariant = {
  build: (c) => buildPewBoxes(c.w16, c.mat),
};

const SOFA_UPHOLSTERED_VARIANT: PropGeometryVariant = {
  build: (c) => buildSofaBoxes(c.w16, c.mat, c.joins),
  joinGroup: 'sofa',
};

/** Exhaustive concrete geometry and its local metadata; composite AST groupings expand separately. */
const PROP_DEFINITIONS: Readonly<Record<ConcretePropKind, PropDefinition>> = {
  table: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style), 16, {
    joinGroup: 'table',
  }),
  dining_set: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style), 16),
  low_table: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, true, c.style), 8),
  counter: prop((c) => buildCounterBoxes(c.w16, c.d16, c.mat, false, c.style), 14),
  l_counter: prop((c) => buildCounterBoxes(c.w16, c.d16, c.mat, true, c.style), 14),
  sofa: {
    variant: (style) => (style === 'gothic' ? SOFA_PEW_VARIANT : SOFA_UPHOLSTERED_VARIANT),
    surfaceHeight16: 8.5,
    fixedDepthB: 1,
  },
  chair: prop((c) => buildChairBoxes(c.mat, false), 8.5),
  swivel_chair: prop((c) => buildChairBoxes(c.mat, true), 9),
  stool: prop((c) => buildStoolBoxes(c.mat), 11.4),
  cushion: prop((c) => buildCushionBoxes(c.mat), 2.8),
  rug: prop((c) => buildRugBoxes(c.w16, c.d16, c.mat), 0.75, { tagAll: true }),
  bed: prop((c) => buildBedBoxes(c.w16, c.d16, c.mat), 9.4),
  nightstand: prop((c) => buildNightstandBoxes(c.mat), 12.4),
  shelving: prop((c) => buildShelvingBoxes(c.w16, c.mat, c.spec.mount_on === 'wall', c.seed), 28, {
    wallSurfaceHeight16: 1.5,
  }),
  wall_shelf: prop((c) => buildShelvingBoxes(c.w16, c.mat, true, c.seed), 1.5),
  terminal: prop((c) => buildTerminalBoxes(c.w16, c.mat, c.joins), 12, {
    joinGroup: 'terminal',
    fixedDepthB: 1,
  }),
  console_terminal: prop((c) => buildTerminalBoxes(c.w16, c.mat, c.joins), 12, {
    joinGroup: 'terminal',
    fixedDepthB: 1,
  }),
  fireplace: prop((c) => buildFireplaceBoxes(c.w16, c.mat), 25),
  barrel_rack: prop((c) => buildStorageBoxes('barrel_rack', c.w16, c.mat), 14),
  display_case: prop((c) => buildStorageBoxes('display_case', c.w16, c.mat), 25.5),
  cabinet: prop((c) => buildStorageBoxes('cabinet', c.w16, c.mat), 24),
  wardrobe: prop((c) => buildStorageBoxes('wardrobe', c.w16, c.mat), 30.5),
  holo_screen: prop((c) => buildStorageBoxes('holo_screen', c.w16, c.mat), 3),
  pendant: prop((c) => buildCeilingLightBoxes('pendant', c.mat, c.spec.drop_b), 12, {
    tagAll: true,
  }),
  chandelier: prop((c) => buildCeilingLightBoxes('chandelier', c.mat, c.spec.drop_b), 16, {
    tagAll: true,
  }),
  custom_prop: prop((c) => [box16('mount_base', 4, 0, 4, 12, 8, 12, c.mat.accent)], 8),
  cooking_stove: prop((c) => buildCookingStoveBoxes(c.w16, c.mat), 15.2),
  pot_rack: prop((c) => buildPotRackBoxes(c.w16, c.mat), 14, { tagAll: true }),
  washstand: prop((c) => buildWashstandBoxes(c.mat), 12.6),
  loom: prop((c) => buildLoomBoxes(c.w16, c.mat), 26.6),
  woodpile: prop((c) => buildWoodpileBoxes(c.mat), 9.4),
  grain_sacks: prop((c) => buildGrainSacksBoxes(c.mat), 10.2),
  linen_basket: prop((c) => buildLinenBasketBoxes(c.mat), 10.2),
  spice_shelf: prop((c) => buildSpiceShelfBoxes(c.w16, c.mat), 6.6, { tagAll: true }),
  tool_rack: prop((c) => buildToolRackBoxes(c.w16, c.mat), 18.4, { tagAll: true }),
  quench_trough: prop((c) => buildQuenchTroughBoxes(c.w16, c.mat), 11.2),
  anvil: prop((c) => buildAnvilBoxes(c.mat), 15),
  bench: prop((c) => buildBenchBoxes(c.w16, c.mat), 8.6),
};

const isConcretePropKind = (kind: InteriorPropKind): kind is ConcretePropKind =>
  Object.hasOwn(PROP_DEFINITIONS, kind);

export const propDefinition = (kind: InteriorPropKind): PropDefinition => {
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
