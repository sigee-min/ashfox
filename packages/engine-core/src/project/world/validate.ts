import { entryBucketViolation } from '../directory/canonicalLayout';
import { resolveImportPath, isStdAssetPath, isVirtualLibrarySpecifier } from '../stdlib/resolve';
import type { WorldBoulevardSpec } from './boulevard/contract';
import type { SourceSpan } from '../source/contract';
import {
  isWorldStampKitAlias,
  type WorldSourceUnit,
  type WorldEntryImport,
  type WorldVillageBuildingSpec,
  type WorldWaypointRef,
} from './contract';
import { failWorld, failWorldBounds, failWorldImport } from './parseSpec';

type Xz = readonly [number, number];

/** One authored world position with the source span that owns it. */
interface AuthoredCoord {
  readonly label: string;
  readonly at: Xz;
  readonly span: SourceSpan;
}

const waypointCoords = (refs: readonly WorldWaypointRef[]): Xz[] =>
  refs.flatMap((r) => (r.kind === 'point' ? [r.at] : []));

const pushSettlementCoords = (
  s: WorldSourceUnit['settlements'][number],
  spanOf: (item: object) => SourceSpan,
  out: AuthoredCoord[],
): void => {
  out.push({ label: `settlement ${s.name}`, at: s.at, span: spanOf(s) });
  for (const b of s.buildings) {
    const at: Xz | null = b.at
      ? b.at
      : b.offset
        ? [s.at[0] + b.offset[0], s.at[1] + b.offset[2]]
        : null;
    if (at) out.push({ label: `building ${b.alias}`, at, span: b.span });
  }
  if (s.village?.vistaTarget?.kind === 'point') {
    out.push({
      label: `settlement ${s.name} vista_target`,
      at: s.village.vistaTarget.at,
      span: spanOf(s),
    });
  }
};

const caveCoords = (c: WorldSourceUnit['caves'][number]): Xz[] => [
  [c.entrance[0], c.entrance[2]],
  ...(c.exit ? [[c.exit[0], c.exit[2]] as const] : []),
  ...c.path.map((p) => [p.pos[0], p.pos[2]] as const),
  ...c.chambers.map((ch) => [ch.at[0], ch.at[2]] as const),
  ...c.branches.flatMap((br) => [
    [br.from[0], br.from[2]] as const,
    ...(br.exit ? [[br.exit[0], br.exit[2]] as const] : []),
    ...br.path.map((p) => [p.pos[0], p.pos[2]] as const),
  ]),
];

const collectAuthoredCoords = (
  unit: Omit<WorldSourceUnit, 'kind' | 'id' | 'outputs' | 'previews' | 'entryImports'>,
  spanOf: (item: object) => SourceSpan,
): AuthoredCoord[] => {
  const out: AuthoredCoord[] = [];
  const add = (label: string, item: object, points: readonly Xz[]) => {
    for (const at of points) out.push({ label, at, span: spanOf(item) });
  };
  for (const r of unit.regions) add(`region ${r.name}`, r, [r.at]);
  for (const s of unit.settlements) pushSettlementCoords(s, spanOf, out);
  for (const r of [...unit.roads, ...unit.routes])
    add(`road ${r.name}`, r, waypointCoords([r.from, ...r.through, r.to]));
  for (const b of unit.boulevards) add(`boulevard ${b.name}`, b, [b.from, b.to]);
  for (const c of unit.caves) add(`cave ${c.name}`, c, caveCoords(c));
  for (const b of unit.bridges) add(`bridge ${b.name}`, b, [b.at]);
  for (const p of unit.pois) add(`poi ${p.name}`, p, [[p.at[0], p.at[2]]]);
  for (const l of unit.landmarks)
    add(`landmark ${l.name}`, l, [
      [l.at[0], l.at[2]],
      ...l.visibilityFrom.map(({ pos: v }) => [v[0], v[2]] as const),
    ]);
  for (const z of unit.zones)
    add(`zone ${z.name}`, z, [
      [z.bounds.minX, z.bounds.minZ],
      [z.bounds.maxX, z.bounds.maxZ],
      ...z.patrolRoutes.flat(),
    ]);
  return out;
};

/** True when `(x, z)` lies on the half-open terrain square `[-size/2, size/2)` that the chunks tile. */
export const isInsideWorldSquare = (x: number, z: number, size: number): boolean => {
  const half = size * 0.5;
  return x >= -half && x < half && z >= -half && z < half;
};

/**
 * One bounds authority for every authored world position: an off-map coordinate is a
 * `world.bounds` diagnostic instead of an edge-clamped height or a POI missing from the GLB.
 */
export const validateWorldBounds = (
  unit: Omit<WorldSourceUnit, 'kind' | 'id' | 'outputs' | 'previews' | 'entryImports'>,
  file: string,
  spanOf: (item: object) => SourceSpan,
): void => {
  const { size } = unit.terrain;
  for (const c of collectAuthoredCoords(unit, spanOf)) {
    if (isInsideWorldSquare(c.at[0], c.at[1], size)) continue;
    failWorldBounds(
      file,
      c.span,
      `${c.label} inside the ${size}m terrain square [-${size / 2}, ${size / 2})`,
      `(${c.at[0]}, ${c.at[1]})`,
    );
  }
};

/** Check all world import aliases before any import is bound to a look or structure. */
export const validateWorldImportAliases = (
  imports: readonly WorldEntryImport[],
  file: string,
): void => {
  const aliases = new Set<string>();
  for (const imp of imports) {
    if (aliases.has(imp.alias)) failWorldImport(file, imp.span, 'unique import alias', imp.alias);
    aliases.add(imp.alias);
  }
};

/** Classifies world imports by their resolved canonical workspace path. */
export const worldImportKind = (file: string, specifier: string): WorldEntryImport['kind'] => {
  const resolved = resolveImportPath(file, specifier);
  if (resolved && isStdAssetPath(resolved)) return 'asset';
  return resolved && !entryBucketViolation(resolved, 'model') ? 'model' : 'structure';
};

const assertRelativeImportPaths = (imports: readonly WorldEntryImport[], file: string): void => {
  for (const imp of imports) {
    if (isVirtualLibrarySpecifier(imp.path) && isStdAssetPath(resolveImportPath(file, imp.path)!))
      continue;
    if (!imp.path.startsWith('./') && !imp.path.startsWith('../')) {
      failWorldImport(file, imp.span, 'relative world import path', imp.path);
    }
  }
};

/** Import aliases a building consumes: its structure plus any tower modules (`<alias>.<design>`). */
const buildingImportAliases = (b: WorldVillageBuildingSpec): readonly string[] => {
  const modules = b.tower
    ? [b.structure, b.tower.shaft, b.tower.crown]
    : [b.structure, ...(b.selection?.alternatives ?? [])];
  return modules.map((name) => name.split('.')[0]!);
};

/** Import aliases a boulevard `streetwall` consumes: its podiums, shaft variants and crown. */
const streetwallImportAliases = (b: WorldBoulevardSpec): readonly string[] =>
  b.streetwall
    ? [...b.streetwall.podiums, ...b.streetwall.variants, b.streetwall.crown].map(
        (name) => name.split('.')[0]!,
      )
    : [];

const useAlias = (
  aliases: ReadonlySet<string>,
  used: Set<string>,
  alias: string,
  span: SourceSpan,
  file: string,
): void => {
  if (!aliases.has(alias))
    failWorldImport(file, span, 'imported structure alias', alias, [...aliases]);
  used.add(alias);
};

/**
 * World imports are relative `.ashfox` paths with unique aliases. Each structure import must be
 * consumed by a settlement building, boulevard streetwall or fixture placement, unless its
 * alias names a kit world stamping consumes directly (`isWorldStampKitAlias`: tree species,
 * natural families, fort and bridge kits); every entry must name an imported structure alias.
 * Model imports are consumed by resident planning, which the compiler checks by archetype id.
 */
export const validateEntryImports = (
  imports: readonly WorldEntryImport[],
  {
    settlements,
    boulevards,
    pois,
    scatters,
  }: Pick<WorldSourceUnit, 'settlements' | 'boulevards' | 'pois' | 'scatters'>,
  file: string,
): void => {
  assertRelativeImportPaths(imports, file);
  const structureImports = imports.filter((imp) => imp.kind === 'structure');
  const aliases = new Set(imports.filter((i) => i.kind !== 'model').map((imp) => imp.alias));
  const used = new Set([...pois, ...scatters].map(({ asset }) => asset));
  for (const s of settlements) {
    for (const b of s.buildings) {
      for (const alias of buildingImportAliases(b)) useAlias(aliases, used, alias, b.span, file);
    }
  }
  for (const b of boulevards) {
    for (const alias of streetwallImportAliases(b)) {
      useAlias(aliases, used, alias, b.streetwall!.span, file);
    }
  }
  for (const imp of structureImports) {
    if (!used.has(imp.alias) && !isWorldStampKitAlias(imp.alias)) {
      failWorldImport(
        file,
        imp.span,
        'structure import consumed by a settlement building or streetwall',
        imp.alias,
      );
    }
  }
};

const validateWaypoints = (
  refs: readonly WorldWaypointRef[],
  anchors: ReadonlySet<string>,
  file: string,
): void => {
  for (const ref of refs) {
    if (ref.kind === 'anchor' && !anchors.has(ref.name)) {
      failWorld(
        file,
        {
          start: { offset: 0, line: 1, column: 1 },
          end: { offset: 0, line: 1, column: 1 },
        },
        'declared settlement or region anchor',
        ref.name,
        [...anchors],
      );
    }
  }
};

/** Validates road/route waypoint anchors and bridge road references against declared world items. */
export const validateWorldRoutes = (
  draft: Pick<WorldSourceUnit, 'settlements' | 'roads' | 'routes' | 'bridges'>,
  regions: WorldSourceUnit['regions'],
  pathNames: ReadonlySet<string>,
  file: string,
): void => {
  const anchors = new Set<string>([
    ...regions.map((r) => r.name),
    ...draft.settlements.map((s) => s.name),
  ]);
  for (const road of draft.roads)
    validateWaypoints([road.from, ...road.through, road.to], anchors, file);
  for (const route of draft.routes)
    validateWaypoints([route.from, ...route.through, route.to], anchors, file);
  for (const bridge of draft.bridges) {
    if (!pathNames.has(bridge.onRoad)) {
      failWorld(
        file,
        {
          start: { offset: 0, line: 1, column: 1 },
          end: { offset: 0, line: 1, column: 1 },
        },
        'declared road or route name',
        bridge.onRoad,
        [...pathNames],
      );
    }
  }
};
