/**
 * Owner: #3715 (single world intent field table, derived types, and cross-field rules).
 * Guarantees: adding a field requires one row in WORLD_FIELD_TABLE; block types, parsing,
 * defaults, validation, and the generated grammar card all derive from it.
 */
import { CAMERA_FOCUS_MODES } from '../../../../../library/sdk/spec/camera';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../../library/sdk/spec/look';
import { WORLD_TIME_STAGES } from '../../../../../library/sdk/spec/timeStages';
import { deepFreeze } from '../../../immutable';
import { WORLD_BACKGROUNDS, type RawDeclaredPreview } from '../../directory/previewDecl';
import type { SourceSpan } from '../../source/contract';
import { formatFieldLines, formatWorldPackCard } from './packSchema';
import { hasValidExteriorPort } from './packs';
import type {
  DiagSink,
  ParsedWorldField,
  WorldFieldSpec,
  WorldImportSpec,
  WorldLocalKind,
  WorldPackKind,
  WorldResolvedRef,
} from './types';

export const REGION_TILE_MM = 64000;

type WorldSchema = Readonly<Record<string, Readonly<Record<string, WorldFieldSpec>>>>;
const PLAIN = ['plain'] as const;
const METRE = ['metre'] as const;
const BLOCK_OR_METRE = ['block', 'metre'] as const;

const field = <const S extends Omit<WorldFieldSpec, 'help'>>(spec: S, help: string) =>
  ({ ...spec, help }) as S & { readonly help: string };
const packBind = <K extends WorldPackKind>(kind: K, help: string) =>
  field({ valueKind: 'ref', packRefs: [kind] }, help);
const enumField = <const E extends readonly string[], const R extends boolean = false>(
  enumValues: E,
  help: string,
  required: R = false as R,
) => ({ valueKind: 'enum' as const, enumValues, required, help });
const packRef = <const K extends readonly WorldPackKind[], const R extends boolean = false>(
  packRefs: K,
  help: string,
  required: R = false as R,
) => ({ valueKind: 'ref' as const, packRefs, required, help });
const localRef = <const K extends readonly WorldLocalKind[], const R extends boolean = false>(
  localRefs: K,
  help: string,
  required: R = false as R,
) => ({ valueKind: 'ref' as const, localRefs, required, help });
const localList = <const K extends readonly WorldLocalKind[]>(localRefs: K, help: string) => ({
  valueKind: 'refList' as const,
  localRefs,
  defaultText: '[]' as const,
  help,
});

const lensNumber = (help: string) => ({ valueKind: 'number' as const, units: PLAIN, help });
const viewPoint = (help: string) => field({ valueKind: 'coord3', units: BLOCK_OR_METRE }, help);

const supportField = (help: string) => ({
  valueKind: 'enum' as const,
  enumValues: ['land', 'shore', 'water'] as const,
  defaultText: 'land' as const,
  help,
});

export const WORLD_FIELD_TABLE = deepFreeze({
  world: {
    seed: field(
      { valueKind: 'int', units: PLAIN, min: 0, max: 2147483647, required: true },
      'Non-negative integer that makes terrain, placement, and ids reproducible.',
    ),
    block: field(
      { valueKind: 'length', units: METRE, min: 0, minExclusive: true, max: 64, required: true },
      'Side length of one voxel block in metres; must evenly divide a 64m tile.',
    ),
    look: packBind('look', 'Optional pack export for sky, sun, fog, clouds, and weather.'),
    audio: packBind('audio', 'Optional pack export for ambient sound.'),
    eye_above: field(
      { valueKind: 'length', units: METRE, min: 0, minExclusive: true, needs: ['travel'] },
      'Greatest height of a camera over the ground or water under it; a build needs it.',
    ),
    travel: field(
      {
        valueKind: 'size2',
        units: METRE,
        min: 0,
        minExclusive: true,
        max: 65536,
        needs: ['projection_scale'],
      },
      'Width and depth (w, d) about the terrain centre that cameras move in; a build needs it.',
    ),
    projection_scale: field(
      { valueKind: 'number', units: PLAIN, min: 0, minExclusive: true, needs: ['eye_above'] },
      'Greatest pixels per unit at unit depth, rows / (2 tan(vertical fov / 2)); a build needs it.',
    ),
  },
  terrain: {
    preset: packRef(['terrain'], 'Pack export defining heights, sea level, and landforms.', true),
    size: field(
      { valueKind: 'size2', units: METRE, min: 0, minExclusive: true, max: 65536, required: true },
      'Terrain width and depth in metres, written as (w, d).',
    ),
    datum: field(
      { valueKind: 'height', units: METRE, min: -1024, max: 1024, defaultText: '0m' },
      'Vertical reference height in metres on half-block ticks; defaults to 0m.',
    ),
    at: field(
      { valueKind: 'coord3', units: METRE, min: -32768, max: 32768 },
      'Optional 3D terrain origin offset (x, y, z) in metres; requires frame.',
    ),
    frame: enumField(['world', 'local'], 'Coordinate space for terrain at (world or local).'),
  },
  zone: {
    on: localRef(['terrain'], 'Local terrain block that hosts this zone.', true),
    scale: enumField(['small', 'medium', 'large'], 'Zone size class; central needs medium+.', true),
    density: field(
      { valueKind: 'number', units: PLAIN, min: 0, minExclusive: true, max: 1, required: true },
      'Share of each lot that the building covers, above 0 up to 1; 0.35 leaves a garden, 1 gives row houses.',
    ),
    walk_width: field(
      { valueKind: 'int', units: PLAIN, min: 1, max: 16 },
      'Width in whole blocks of the walk to each door; required with a place block in the zone.',
    ),
    walk_surface: packRef(
      ['surface'],
      'Pack surface of the walk to each door; required with a place block in the zone.',
    ),
    size: field(
      { valueKind: 'size2', units: BLOCK_OR_METRE, min: 0, minExclusive: true, max: 65536 },
      'Optional width and depth (w, d); omit size and at to cover the terrain.',
    ),
    at: field(
      { valueKind: 'coord2', units: BLOCK_OR_METRE, min: -32768, max: 32768 },
      'Optional 2D zone center (x, z) in blocks or metres; requires frame.',
    ),
    frame: enumField(['terrain', 'world'], 'Coordinate space for zone at (terrain or world).'),
  },
  path: {
    in: localRef(['zone'], 'Local zone block that contains this path.', true),
    rank: enumField(['access', 'local', 'central'], 'Network tier; central forbids small.', true),
    from: localRef(['path', 'plaza'], 'Optional local path or plaza where this path starts.'),
    to: localRef(['path', 'plaza'], 'Optional local path or plaza where this path ends.'),
    links: localList(['path', 'plaza'], 'Optional connected paths or plazas, written as [a, b].'),
    surface: packRef(['surface'], 'Optional pack export defining path paving material.'),
  },
  plaza: {
    in: localRef(['zone'], 'Local zone block that contains this plaza.', true),
    size: field(
      {
        valueKind: 'size2',
        units: BLOCK_OR_METRE,
        min: 0,
        minExclusive: true,
        max: 4096,
        required: true,
      },
      'Plaza width and depth (w, d) in blocks or metres.',
    ),
    at: field(
      { valueKind: 'coord2', units: BLOCK_OR_METRE, min: -32768, max: 32768 },
      'Optional 2D plaza center (x, z) in blocks or metres; requires frame.',
    ),
    frame: enumField(['zone', 'terrain', 'world'], 'Coordinate space for plaza at.'),
    tolerance: field(
      {
        valueKind: 'dist',
        units: BLOCK_OR_METRE,
        min: 0,
        max: 4096,
        defaultText: '0b',
        needs: ['at', 'frame'],
      },
      'How far from at the plaza may be moved to fit the ground.',
    ),
    links: localList(['path', 'plaza'], 'Optional connected paths or plazas, written as [a, b].'),
    surface: packRef(['surface'], 'Optional pack export defining plaza paving material.'),
  },
  place: {
    in: localRef(['zone'], 'Local zone block where structures are placed.', true),
    use: field(
      { valueKind: 'refOrList', packRefs: ['structure'], required: true },
      'Structure to place, or [a, b, ...] with at least two that alternate in that order.',
    ),
    count: field(
      { valueKind: 'int', units: PLAIN, min: 1, max: 10000, required: true },
      'Exact whole number of structures to place, from 1 to 10000.',
    ),
    front: localRef(['path', 'plaza'], 'Optional local path or plaza that lots should face.'),
    connect: field(
      { valueKind: 'enum', enumValues: ['nearest', 'none'], defaultText: 'nearest' },
      'nearest requires a valid exterior port; none skips connection.',
    ),
    support: supportField(
      'land stands on dry ground; shore stands across the bank, entry and approach dry and the rest over water; water stands on the water surface.',
    ),
  },
  populate: {
    along: localRef(['path', 'plaza'], 'Linear target path or plaza; pair with spacing or count.'),
    in: localRef(['zone'], 'Area target zone; pair with density or count.'),
    use: packRef(['prop', 'actor'], 'Pack prop or actor export to scatter or spawn.', true),
    spacing: field(
      { valueKind: 'dist', units: BLOCK_OR_METRE, min: 1, max: 4096 },
      'Distance between items in blocks or metres; use only with along.',
    ),
    density: field(
      { valueKind: 'number', units: PLAIN, min: 0, minExclusive: true, max: 1 },
      'Share of area to fill, above 0 up to 1; use only with in.',
    ),
    count: field(
      { valueKind: 'int', units: PLAIN, min: 1, max: 100000 },
      'Exact whole number of items, from 1 to 100000.',
    ),
    support: supportField(
      'land is dry ground; shore is dry ground beside water; water is the water surface. Leave it out for a flying actor.',
    ),
  },
  preview: {
    camera: enumField(
      ['perspective', 'top', 'front', 'back', 'left', 'right'],
      'Projection: top is a map from above.',
    ),
    at: viewPoint('Camera point (x, y, z) from the terrain centre, y up.'),
    target: viewPoint('Point (x, y, z) that the camera looks at.'),
    size: field(
      { valueKind: 'size2', units: PLAIN },
      'Picture (width, height) in pixels, 16 to 2048.',
    ),
    stage: enumField(WORLD_TIME_STAGES, 'Time of day.'),
    weather: enumField(['clear', 'rain', 'snowstorm', 'ashfall'], 'Replaces that of the look.'),
    rain: lensNumber('Rain, 0 to 1; replaces that of the look.'),
    wetness: lensNumber('Wetness, 0 to 1; replaces that of the look.'),
    look: field(
      { valueKind: 'ref' },
      'A look preset such as golden_hour; replaces that of the world.',
    ),
    quality: enumField(Object.keys(LOOK_QUALITY_TIERS) as LookQualityTier[], 'Quality tier.'),
    background: enumField(WORLD_BACKGROUNDS, 'transparent leaves out the sky and keeps its light.'),
  },
} as const satisfies WorldSchema);

/** The lens block of a preview; its values are checked like every `camera` block. */
export const WORLD_LENS_TABLE: Readonly<Record<string, WorldFieldSpec>> = deepFreeze({
  preset: { valueKind: 'ref', help: 'A camera preset by its name, such as natural_eye.' },
  fov: lensNumber('Field of view in degrees, 15 to 110.'),
  focus: enumField(CAMERA_FOCUS_MODES, 'What the lens focuses on.'),
  distance: lensNumber('Focus distance.'),
  ev_compensation: lensNumber('Exposure in stops above or below the look.'),
});

type Table = typeof WORLD_FIELD_TABLE;
export type WorldBlockKind = keyof Table;
export type WorldNamedBlockKind = Exclude<WorldBlockKind, 'world'>;

type FieldValueType<F> = F extends {
  readonly valueKind: 'int' | 'number' | 'length' | 'height' | 'dist';
}
  ? number
  : F extends { readonly valueKind: 'size2' | 'coord2' }
    ? readonly [number, number]
    : F extends { readonly valueKind: 'coord3' }
      ? readonly [number, number, number]
      : F extends {
            readonly valueKind: 'enum';
            readonly enumValues: readonly (infer E extends string)[];
          }
        ? E
        : F extends { readonly valueKind: 'refList' }
          ? readonly string[]
          : F extends { readonly valueKind: 'refOrList' }
            ? readonly WorldResolvedRef[]
            : F extends {
                  readonly valueKind: 'ref';
                  readonly packRefs: readonly [string, ...string[]];
                }
              ? WorldResolvedRef
              : F extends { readonly valueKind: 'ref' }
                ? string
                : never;

type IsRequired<F> = F extends { readonly required: true }
  ? true
  : F extends { readonly defaultText: string }
    ? true
    : false;

export type WorldBlockFields<K extends WorldBlockKind> = {
  readonly [
    P in keyof Table[K] as IsRequired<Table[K][P]> extends true ? P : never
  ]: FieldValueType<Table[K][P]>;
} & {
  readonly [
    P in keyof Table[K] as IsRequired<Table[K][P]> extends true ? never : P
  ]?: FieldValueType<Table[K][P]>;
};

export type WorldBlockIntent<K extends WorldNamedBlockKind> = WorldBlockFields<K> & {
  readonly name: string;
  readonly symbol: string;
  readonly span: SourceSpan;
};

export type WorldIntent = WorldBlockFields<'world'> & {
  /** Named views for capture. They are no part of the plan; see `worldGeometrySource`. */
  readonly previews: readonly RawDeclaredPreview[];
  readonly name: string;
  readonly symbol: string;
  readonly sourcePath: string;
  readonly blocksPerTile: number;
  readonly imports: readonly WorldImportSpec[];
  readonly span: SourceSpan;
} & {
  readonly [
    K in Exclude<WorldNamedBlockKind, 'preview'> as `${K}s`
  ]: readonly WorldBlockIntent<K>[];
};

export const WORLD_BLOCK_KINDS: readonly WorldNamedBlockKind[] = deepFreeze(
  (Object.keys(WORLD_FIELD_TABLE) as WorldBlockKind[]).filter(
    (kind): kind is WorldNamedBlockKind => kind !== 'world',
  ),
);

export const fieldsForBlock = (kind: WorldBlockKind): Readonly<Record<string, WorldFieldSpec>> =>
  WORLD_FIELD_TABLE[kind];

export interface BlockRuleCtx {
  readonly kind: WorldBlockKind;
  readonly name: string;
  readonly fields: Readonly<Record<string, ParsedWorldField>>;
  readonly resolved: Readonly<Record<string, unknown>>;
  readonly bySymbol: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  readonly span: SourceSpan;
  readonly fail: DiagSink;
}

export interface WorldBlockRule {
  readonly kind: WorldBlockKind;
  readonly help: string;
  readonly check: (ctx: BlockRuleCtx) => void;
}

const atNeedsFrame = (
  kind: 'terrain' | 'zone' | 'plaza',
  defaultFrame: string,
  exampleAt: string,
): WorldBlockRule => ({
  kind,
  help: `Set at and frame together so the ${kind} origin has an explicit coordinate space.`,
  check: ({ name, fields, fail }) => {
    const [hasAt, hasFrame] = [Object.hasOwn(fields, 'at'), Object.hasOwn(fields, 'frame')];
    if (hasAt && !hasFrame) {
      const msg = `${kind} "${name}" sets at, but frame is missing.`;
      const hint = `Add frame = ${defaultFrame}; inside ${kind} "${name}".`;
      fail('world.missing-frame', msg, fields.at!.span, hint);
    } else if (!hasAt && hasFrame) {
      const msg = `${kind} "${name}" sets frame, but at is missing.`;
      fail(
        'world.orphan-frame',
        msg,
        fields.frame!.span,
        `Add at = ${exampleAt}; or remove frame.`,
      );
    }
  },
});

const blockDividesTile: WorldBlockRule = {
  kind: 'world',
  help: 'World block size must evenly divide the 64m region tile (for example 0.5m, 1m, 2m, or 4m).',
  check: ({ fields, resolved, fail }) => {
    const blockMm = resolved.block;
    if (typeof blockMm !== 'number' || REGION_TILE_MM % blockMm === 0) return;
    const msg = `World block size ${blockMm / 1000}m does not evenly divide the 64m region tile.`;
    fail('world.invalid-block-size', msg, fields.block!.span, 'Use a divisor of 64m, like 1m.');
  },
};

const centralNeedsLargeZone: WorldBlockRule = {
  kind: 'path',
  help: 'Paths with rank central are allowed only in medium or large zones.',
  check: ({ name, fields, resolved, bySymbol, fail }) => {
    if (resolved.rank !== 'central' || typeof resolved.in !== 'string') return;
    const zone = bySymbol.get(resolved.in);
    if (zone?.scale !== 'small') return;
    const zoneName = typeof zone.name === 'string' ? zone.name : resolved.in;
    const msg = `Path "${name}" has rank central, but zone "${zoneName}" is small.`;
    fail('world.illegal-rank', msg, fields.rank!.span, 'Use rank = local; or scale = medium;.');
  },
};

const placeNeedsWalk: WorldBlockRule = {
  kind: 'place',
  help: 'A zone that places structures states walk_width and walk_surface.',
  check: ({ name, fields, resolved, bySymbol, fail }) => {
    const zone = typeof resolved.in === 'string' ? bySymbol.get(resolved.in) : undefined;
    if (!zone) return;
    for (const key of ['walk_width', 'walk_surface']) {
      if (zone[key] !== undefined) continue;
      const msg = `Place "${name}" stands in a zone that states no ${key}.`;
      fail('world.missing-field', msg, fields.in!.span, `Add ${key} to the zone.`);
    }
  },
};

const placeNeedsPort: WorldBlockRule = {
  kind: 'place',
  help: 'With connect = nearest, every structure in use needs an exterior door.',
  check: ({ name, fields, resolved, fail }) => {
    const use = resolved.use as readonly WorldResolvedRef[] | undefined;
    if (!use || resolved.connect !== 'nearest') return;
    const value = fields.use!.value;
    use.forEach((ref, index) => {
      if (hasValidExteriorPort(ref.ports)) return;
      const msg = `Place "${name}" uses connect = nearest, but "${ref.id}" has no exterior door.`;
      const span = value.kind === 'list' ? value.items[index]!.span : value.span;
      const hint = 'Add a door to the structure or set connect = none;.';
      fail('world.missing-exterior-port', msg, span, hint);
    });
  },
};

const placeOnWater: WorldBlockRule = {
  kind: 'place',
  help: 'support = water needs connect = none, because nobody walks across bare water.',
  check: ({ name, fields, resolved, fail }) => {
    if (resolved.support !== 'water' || resolved.connect !== 'nearest') return;
    const msg = `Place "${name}" stands on water and still asks for connect = nearest.`;
    const hint =
      'Use support = shore; to keep the entry dry, or connect = none; if nobody walks in.';
    fail('world.water-without-walk', msg, fields.support!.span, hint);
  },
};

const flyerHasNoSupport: WorldBlockRule = {
  kind: 'populate',
  help: 'An actor with flight_clearance flies: leave support out.',
  check: ({ name, fields, resolved, fail }) => {
    const use = resolved.use as WorldResolvedRef | undefined;
    if (use?.flightClearanceTicks === undefined || !Object.hasOwn(fields, 'support')) return;
    const msg = `Populate "${name}" sets support, but "${use.id}" flies.`;
    fail('world.support-on-flyer', msg, fields.support!.span, 'Remove support; a flyer has none.');
  },
};

const previewLooksSomewhere: WorldBlockRule = {
  kind: 'preview',
  help: 'at and target come together and are two different points.',
  check: ({ name, fields, resolved, fail }) => {
    const { at, target } = resolved as { at?: readonly number[]; target?: readonly number[] };
    if (!at || !target || at.some((value, index) => value !== target[index])) return;
    const msg = `Preview "${name}" looks from the point that it looks at.`;
    fail('world.view-without-direction', msg, fields.target!.span, 'Move at or target.');
  },
};

const populateTargets: WorldBlockRule = {
  kind: 'populate',
  help: 'Choose along with exactly one of spacing or count, or in with exactly one of density or count.',
  check: ({ name, fields, span, fail }) => {
    const [hasAlong, hasIn, hasSpacing, hasDensity, hasCount] = [
      'along',
      'in',
      'spacing',
      'density',
      'count',
    ].map((key) => Object.hasOwn(fields, key));
    const report = (code: string, reason: string, hint: string) =>
      fail(code, `Populate "${name}" ${reason}`, span, hint);
    if (hasAlong === hasIn) {
      const reason = hasAlong ? 'sets both along and in.' : 'is missing a target.';
      report(
        'world.invalid-populate',
        reason,
        'Use along = spine; spacing = 12b; or in = core; count = 4;.',
      );
    } else if (hasAlong) {
      if (!hasSpacing && !hasCount)
        report(
          'world.missing-field',
          'uses along without spacing or count.',
          'Add spacing = 12b; or count = 4;.',
        );
      if (hasDensity || (hasSpacing && hasCount))
        report(
          'world.invalid-populate',
          'uses along with density, or with both spacing and count.',
          'Keep either spacing = 12b; or count = 4;.',
        );
    } else {
      if (hasSpacing)
        report(
          'world.invalid-populate',
          'uses in, which forbids spacing.',
          'Remove spacing; use density or count.',
        );
      if (hasDensity === hasCount) {
        const reason = hasDensity
          ? 'uses in with both density and count.'
          : 'uses in without density or count.';
        const hint = hasDensity
          ? 'Keep either density = 0.2; or count = 4;.'
          : 'Add density = 0.2; or count = 4;.';
        report(hasDensity ? 'world.invalid-populate' : 'world.missing-field', reason, hint);
      }
    }
  },
};

/** Cross-field rules checked after per-field parsing and resolution. */
export const WORLD_BLOCK_RULES: readonly WorldBlockRule[] = deepFreeze([
  blockDividesTile,
  atNeedsFrame('terrain', 'world', '(0m, 0m, 0m)'),
  atNeedsFrame('zone', 'terrain', '(0b, 0b)'),
  atNeedsFrame('plaza', 'zone', '(0b, 0b)'),
  centralNeedsLargeZone,
  placeNeedsWalk,
  placeNeedsPort,
  placeOnWater,
  populateTargets,
  flyerHasNoSupport,
  previewLooksSomewhere,
]);

const WORLD_GRAMMAR_SAMPLE = [
  'ashfox 1',
  'world delta {',
  '  import "./kit.ashfox" as kit;',
  '  seed = 17;',
  '  block = 1m;',
  '  eye_above = 16m; travel = (512m, 512m); projection_scale = 1273;',
  '  terrain ground { preset = kit.surface; size = (512m, 512m); }',
  '  zone core { on = ground; scale = small; density = 0.35; walk_width = 2; walk_surface = kit.lane; }',
  '  path spine { in = core; rank = local; }',
  '  place homes { in = core; use = kit.unit; count = 8; front = spine; connect = nearest; }',
  '  populate lights { along = spine; use = kit.light; spacing = 12b; }',
  '  preview street { camera = perspective; at = (48m, 30m, 60m); target = (0m, 10m, 0m); }',
  '  preview map { camera = top; size = (1024, 1024); }',
  '}',
].join('\n');

/** The grammar card of worlds and packs, straight from the field tables and rules. */
export const formatWorldGrammarCard = (): string => {
  const lines = ['ashfox 1 world grammar'];
  for (const kind of ['world', ...WORLD_BLOCK_KINDS] as const) {
    lines.push('', `${kind} <name> { ... }`);
    lines.push(...formatFieldLines(fieldsForBlock(kind), '  '));
    if (kind === 'preview') {
      lines.push('  camera { ... } (at most one; not with camera = top)');
      lines.push(...formatFieldLines(WORLD_LENS_TABLE, '    '));
    }
    for (const rule of WORLD_BLOCK_RULES) {
      if (rule.kind === kind) lines.push(`  Rule: ${rule.help}`);
    }
  }
  lines.push('', 'Example:', WORLD_GRAMMAR_SAMPLE, '', ...formatWorldPackCard());
  return lines.join('\n');
};
