/**
 * Owner: #3715 (single world intent field table, derived types, and cross-field rules).
 * Guarantees: adding a field requires one row in WORLD_FIELD_TABLE; block types, parsing,
 * defaults, validation, and the generated grammar card all derive from it.
 */
import { deepFreeze } from '../../../immutable';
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
    look: packBind('look', 'Optional pack export for sky, sun, fog, and clouds.'),
    audio: packBind('audio', 'Optional pack export for ambient sound.'),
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
    along: localRef(['path', 'plaza'], 'Linear target path or plaza; pair with spacing.'),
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
      'Exact whole number of items, from 1 to 100000; use only with in.',
    ),
    support: supportField(
      'land is dry ground; shore is dry ground beside water; water is the water surface. Leave it out for a flying actor.',
    ),
  },
} as const satisfies WorldSchema);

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
  readonly name: string;
  readonly symbol: string;
  readonly sourcePath: string;
  readonly blocksPerTile: number;
  readonly imports: readonly WorldImportSpec[];
  readonly span: SourceSpan;
} & {
  readonly [K in WorldNamedBlockKind as `${K}s`]: readonly WorldBlockIntent<K>[];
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

const populateTargets: WorldBlockRule = {
  kind: 'populate',
  help: 'Choose either along with spacing, or in with exactly one of density or count.',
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
      if (!hasSpacing)
        report('world.missing-field', 'uses along, which requires spacing.', 'Add spacing = 12b;.');
      if (hasDensity || hasCount)
        report(
          'world.invalid-populate',
          'uses along with density or count.',
          'Remove them; use spacing = 12b;.',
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
  placeNeedsPort,
  placeOnWater,
  populateTargets,
  flyerHasNoSupport,
]);

const WORLD_GRAMMAR_SAMPLE = [
  'ashfox 1',
  'world delta {',
  '  import "./kit.ashfox" as kit;',
  '  seed = 17;',
  '  block = 1m;',
  '  terrain ground { preset = kit.surface; size = (512m, 512m); }',
  '  zone core { on = ground; scale = small; density = 0.35; }',
  '  path spine { in = core; rank = local; }',
  '  place homes { in = core; use = kit.unit; count = 8; front = spine; connect = nearest; }',
  '  populate lights { along = spine; use = kit.light; spacing = 12b; }',
  '}',
].join('\n');

/** The grammar card of worlds and packs, straight from the field tables and rules. */
export const formatWorldGrammarCard = (): string => {
  const lines = ['ashfox 1 world grammar'];
  for (const kind of ['world', ...WORLD_BLOCK_KINDS] as const) {
    lines.push('', `${kind} <name> { ... }`);
    lines.push(...formatFieldLines(fieldsForBlock(kind), '  '));
    for (const rule of WORLD_BLOCK_RULES) {
      if (rule.kind === kind) lines.push(`  Rule: ${rule.help}`);
    }
  }
  lines.push('', 'Example:', WORLD_GRAMMAR_SAMPLE, '', ...formatWorldPackCard());
  return lines.join('\n');
};
