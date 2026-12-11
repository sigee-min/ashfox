import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing, IntVec2 } from '../../../project/structure/contract';
import type {
  InteriorAnchor,
  InteriorPropAst,
  InteriorStoryAst,
} from '../../../project/structure/interiorDef';
import type { StructureRoomMeta } from '../contract';
import { OPPOSITE } from '../gridQuery';
import type {
  InteriorPropKind,
  InteriorPropSpec,
  InteriorStoryKind,
  MountSurface,
  StyleDnaArch,
} from './contract';
import { hasAuthoredPosition } from './lowerProps';
import { resolveAnchor, type ZoneFootprint } from './zoneRect';

const COMPOSITE_GROUPING_KINDS: ReadonlySet<string> = new Set([
  'hearth_lounge',
  'study_nook',
  'tavern_bar',
  'bedroom_suite',
]);

export const isCompositeGroupingKind = (kind: string): boolean =>
  COMPOSITE_GROUPING_KINDS.has(kind);

interface GroupingExpandResult {
  readonly props: readonly InteriorPropSpec[];
  readonly stories: readonly InteriorStoryAst[];
}

interface LocalGroupItem {
  readonly key: string;
  readonly kind: InteriorPropKind;
  readonly lx: number;
  readonly lz: number;
  readonly size: IntVec2;
  readonly facing: CardinalFacing;
  readonly mount_on?: MountSurface;
  readonly yOffset?: number;
}

const ANCHOR_FACING: Readonly<Record<InteriorAnchor, CardinalFacing>> = {
  north: 'south',
  nw: 'south',
  ne: 'south',
  south: 'north',
  sw: 'north',
  se: 'north',
  west: 'east',
  east: 'west',
  center: 'south',
};

const CW_ROT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
};

const CCW_ROT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'west',
  west: 'south',
  south: 'east',
  east: 'north',
};

const rotateItemFacing = (
  itemFacing: CardinalFacing,
  groupFacing: CardinalFacing,
): CardinalFacing => {
  if (groupFacing === 'south') return itemFacing;
  if (groupFacing === 'north') return OPPOSITE[itemFacing];
  if (groupFacing === 'east') return CCW_ROT[itemFacing];
  return CW_ROT[itemFacing];
};

const mapLocalItemToWorld = (
  item: LocalGroupItem,
  origin: Vec3,
  gw: number,
  gd: number,
  groupFacing: CardinalFacing,
): { readonly at: Vec3; readonly facing: CardinalFacing } => {
  const [ox, oy, oz] = origin;
  const worldFacing = rotateItemFacing(item.facing, groupFacing);
  const [iw, id] = item.size;
  const [subW, subD] = item.facing === 'east' || item.facing === 'west' ? [id, iw] : [iw, id];
  const wy = oy + (item.yOffset ?? 0);
  if (groupFacing === 'north') {
    return { at: [ox + gw - item.lx - subW, wy, oz + gd - item.lz - subD], facing: worldFacing };
  }
  if (groupFacing === 'east') {
    return { at: [ox + item.lz, wy, oz + gw - item.lx - subW], facing: worldFacing };
  }
  if (groupFacing === 'west') {
    return { at: [ox + gd - item.lz - subD, wy, oz + item.lx], facing: worldFacing };
  }
  return { at: [ox + item.lx, wy, oz + item.lz], facing: worldFacing };
};

const buildHearthLoungeItems = (
  maxW: number,
  maxD: number,
): {
  readonly gw: number;
  readonly gd: number;
  readonly items: readonly LocalGroupItem[];
} => {
  if (maxW >= 4 && maxD >= 4) {
    return {
      gw: 4,
      gd: 4,
      items: [
        { key: 'fireplace', kind: 'fireplace', lx: 1, lz: 0, size: [2, 1], facing: 'south' },
        { key: 'rug', kind: 'rug', lx: 1, lz: 1, size: [2, 2], facing: 'south' },
        { key: 'low_table', kind: 'low_table', lx: 1, lz: 2, size: [2, 1], facing: 'south' },
        { key: 'sofa', kind: 'sofa', lx: 1, lz: 3, size: [2, 1], facing: 'north' },
        { key: 'chair', kind: 'chair', lx: 0, lz: 2, size: [1, 1], facing: 'east' },
      ],
    };
  }
  return {
    gw: 3,
    gd: 3,
    items: [
      { key: 'fireplace', kind: 'fireplace', lx: 0, lz: 0, size: [2, 1], facing: 'south' },
      { key: 'rug', kind: 'rug', lx: 0, lz: 1, size: [2, 1], facing: 'south' },
      { key: 'low_table', kind: 'low_table', lx: 0, lz: 2, size: [2, 1], facing: 'south' },
      { key: 'chair', kind: 'chair', lx: 2, lz: 2, size: [1, 1], facing: 'west' },
    ],
  };
};

const buildStudyNookItems = (
  ast: InteriorPropAst,
  arch: StyleDnaArch,
): {
  readonly gw: number;
  readonly gd: number;
  readonly items: readonly LocalGroupItem[];
  readonly storyKind: InteriorStoryKind;
  readonly storyTarget: string;
} => {
  const chairKind: InteriorPropKind =
    arch === 'modern' || arch === 'scifi' ? 'swivel_chair' : 'chair';
  const storyKind: InteriorStoryKind =
    arch === 'modern'
      ? 'modern_workspace'
      : arch === 'scifi'
        ? 'scifi_diagnostics'
        : 'scholar_study';
  return {
    gw: 2,
    gd: 2,
    items: [
      { key: 'desk', kind: 'table', lx: 0, lz: 0, size: [2, 1], facing: 'south' },
      { key: 'chair', kind: chairKind, lx: 0, lz: 1, size: [1, 1], facing: 'north' },
    ],
    storyKind,
    storyTarget: `${ast.id}:desk`,
  };
};

const stoolOffsetsForBar = (len: number, requested?: number): readonly number[] => {
  const maxStools = Math.max(1, len - 1);
  const count = Math.min(maxStools, requested ?? maxStools);
  if (count === 1) return [0];
  if (len === 3 && count === 2) return [0, 2];
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push(i === count - 1 && len > count ? len - 1 : i);
  return out;
};

const buildTavernBarItems = (
  ast: InteriorPropAst,
  maxW: number,
  maxD: number,
): {
  readonly gw: number;
  readonly gd: number;
  readonly items: readonly LocalGroupItem[];
  readonly storyTarget: string;
} => {
  const len = Math.max(2, Math.min(4, maxW, ast.length ?? ast.size?.[0] ?? 3));
  const compact = maxD < 4;
  const counterZ = compact ? 0 : 2;
  const stoolZ = compact ? 1 : 3;
  const rearItem: LocalGroupItem = compact
    ? {
        key: 'rear_shelf',
        kind: 'wall_shelf',
        lx: 0,
        lz: 0,
        size: [len, 1],
        facing: 'south',
        mount_on: 'wall',
        yOffset: 1.3,
      }
    : {
        key: 'rear_shelf',
        kind: 'shelving',
        lx: 0,
        lz: 0,
        size: [Math.max(2, len - 1), 1],
        facing: 'south',
      };
  const items: LocalGroupItem[] = [
    rearItem,
    { key: 'bar_counter', kind: 'counter', lx: 0, lz: counterZ, size: [len, 1], facing: 'south' },
  ];
  stoolOffsetsForBar(len, ast.seat_count).forEach((sx, idx) => {
    items.push({
      key: `stool_${idx}`,
      kind: 'stool',
      lx: sx,
      lz: stoolZ,
      size: [1, 1],
      facing: 'north',
    });
  });
  return { gw: len, gd: compact ? 2 : 4, items, storyTarget: `${ast.id}:bar_counter` };
};

const buildBedroomSuiteItems = (
  maxW: number,
): {
  readonly gw: number;
  readonly gd: number;
  readonly items: readonly LocalGroupItem[];
} => {
  if (maxW >= 3) {
    return {
      gw: 3,
      gd: 2,
      items: [
        { key: 'bed', kind: 'bed', lx: 0, lz: 0, size: [1, 2], facing: 'south' },
        { key: 'nightstand', kind: 'nightstand', lx: 1, lz: 0, size: [1, 1], facing: 'south' },
        { key: 'wardrobe', kind: 'wardrobe', lx: 2, lz: 0, size: [1, 1], facing: 'south' },
        { key: 'rug', kind: 'rug', lx: 1, lz: 1, size: [2, 1], facing: 'south' },
      ],
    };
  }
  return {
    gw: 2,
    gd: 2,
    items: [
      { key: 'bed', kind: 'bed', lx: 0, lz: 0, size: [1, 2], facing: 'south' },
      { key: 'nightstand', kind: 'nightstand', lx: 1, lz: 0, size: [1, 1], facing: 'south' },
    ],
  };
};

const buildGroupingTemplate = (
  ast: InteriorPropAst,
  arch: StyleDnaArch,
  maxW: number,
  maxD: number,
): {
  readonly gw: number;
  readonly gd: number;
  readonly items: readonly LocalGroupItem[];
  readonly story?: { readonly kind: InteriorStoryKind; readonly target: string };
} => {
  if (ast.kind === 'hearth_lounge') return buildHearthLoungeItems(maxW, maxD);
  if (ast.kind === 'study_nook') {
    const s = buildStudyNookItems(ast, arch);
    return {
      gw: s.gw,
      gd: s.gd,
      items: s.items,
      story: { kind: s.storyKind, target: s.storyTarget },
    };
  }
  if (ast.kind === 'tavern_bar') {
    const b = buildTavernBarItems(ast, maxW, maxD);
    return {
      gw: b.gw,
      gd: b.gd,
      items: b.items,
      story: { kind: 'tavern_meal', target: b.storyTarget },
    };
  }
  return buildBedroomSuiteItems(maxW);
};

const buildExpandedPropSpec = (
  item: LocalGroupItem,
  ast: InteriorPropAst,
  origin: Vec3,
  gw: number,
  gd: number,
  groupFacing: CardinalFacing,
  zoneId?: string,
): InteriorPropSpec => {
  const mapped = mapLocalItemToWorld(item, origin, gw, gd, groupFacing);
  return {
    id: `${ast.id}:${item.key}`,
    kind: item.kind,
    group_id: ast.id,
    ...(zoneId ? { zone_id: zoneId } : {}),
    at: mapped.at,
    at_explicit: hasAuthoredPosition(ast),
    size: item.size,
    facing: mapped.facing,
    facing_explicit: ast.facing_explicit ?? ast.facing !== undefined,
    mount_on: item.mount_on ?? 'floor',
    ...(ast.style_override ? { style_override: ast.style_override } : {}),
    ...(ast.organic_jitter !== undefined ? { organic_jitter: ast.organic_jitter } : {}),
  };
};

/** Explicit origins are absolute, just as for a simple prop; a zone supplies the anchor and surface fallback. */
const resolveGroupingOrigin = (
  at: Vec3 | undefined,
  anchor: InteriorAnchor,
  bounds: ZoneFootprint,
  size: IntVec2,
  fallbackY: number,
): Vec3 => {
  if (at) return at;
  const [x, z] = resolveAnchor(anchor, bounds.x0, bounds.x1, bounds.z0, bounds.z1, ...size);
  return [x, fallbackY, z];
};

/** Expands a composite interior grouping into coordinated props and optional tabletop story. */
export const expandCompositeGrouping = (
  ast: InteriorPropAst,
  room: StructureRoomMeta,
  onFallback: InteriorAnchor,
  fallbackY: number,
  arch: StyleDnaArch,
  zoneId?: string,
  zone?: ZoneFootprint,
): GroupingExpandResult => {
  const bounds = zone ?? {
    x0: room.from[0] + 1,
    x1: room.to[0] - 1,
    z0: room.from[2] + 1,
    z1: room.to[2] - 1,
  };
  const anchor = ast.on ?? onFallback;
  const groupFacing = ast.facing ?? ANCHOR_FACING[anchor];
  const alongZ = groupFacing === 'south' || groupFacing === 'north';
  const [availW, availD] = [
    Math.max(1, bounds.x1 - bounds.x0 + 1),
    Math.max(1, bounds.z1 - bounds.z0 + 1),
  ];
  const tpl = buildGroupingTemplate(ast, arch, alongZ ? availW : availD, alongZ ? availD : availW);
  const size: IntVec2 = alongZ ? [tpl.gw, tpl.gd] : [tpl.gd, tpl.gw];
  const origin = resolveGroupingOrigin(ast.at, anchor, bounds, size, fallbackY);
  const props = tpl.items.map((item) =>
    buildExpandedPropSpec(item, ast, origin, tpl.gw, tpl.gd, groupFacing, zoneId),
  );
  const stories: InteriorStoryAst[] = tpl.story
    ? [
        {
          id: `${ast.id}:story`,
          kind: tpl.story.kind,
          on_target: tpl.story.target,
          facing: groupFacing,
        },
      ]
    : [];
  return { props, stories };
};
