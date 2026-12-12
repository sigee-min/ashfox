import type { VfxDissolveMode, VfxTextureKind } from '../../vfx/contract';
import type {
  AshfoxAssignStmt,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import { assertClosedChoice } from '../program/syntax/blockLowering';
import { failVfx } from './expr';

/**
 * Closed key schema for every VFX source block. This table is the single authority
 * for which keys the readers accept; docs/language/vfx.md documents the same keys.
 */
export const VFX_KEYS = {
  root: ['duration', 'fps', 'loop', 'palette'],
  palette: ['core', 'mid', 'edge', 'smoke'],
  element: ['at', 'blend', 'color', 'position', 'rotation', 'spin', 'scale', 'alpha'],
  slash_arc: ['radius', 'arc', 'pitch', 'segments', 'tip_taper', 'crossed'],
  ribbon: ['points', 'width_start', 'width_end', 'profile'],
  ring: ['radius', 'segments', 'bevel', 'ripple_amp', 'ripple_freq'],
  beam: ['start', 'end', 'width', 'style', 'jagged', 'forks', 'fork_depth', 'seed'],
  dome: ['shape', 'radius', 'inner_radius', 'height', 'subdiv'],
  texture: [
    'width',
    'height',
    'seed',
    'posterize',
    'bristles',
    'spikes',
    'runes',
    'rings',
    'curl_scale',
    'tint',
  ],
  dissolve: ['frames', 'edge_width', 'edge_glow', 'seed', 'direction'],
  emitter: [
    'at',
    'seed',
    'count',
    'shape',
    'particle',
    'speed',
    'life',
    'gravity',
    'drag',
    'turbulence',
    'size_over_life',
    'color_over_life',
    'velocity_stretch',
    'spin_speed',
    'blend',
  ],
  vortex: ['axis', 'center', 'strength', 'radial_pull'],
  ground: ['y', 'bounce', 'friction'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

type VfxKeyTable = keyof typeof VFX_KEYS;

interface InheritedBody {
  readonly kind: 'inherited';
  readonly base: AshfoxBlock;
  readonly ownerPath: string;
  readonly override: AshfoxBlock;
}

export interface VfxDeclaration extends Pick<AshfoxNamedBlock, 'name' | 'typeRef' | 'span'> {
  readonly block: AshfoxBlock | InheritedBody;
}

interface VfxBlockProps {
  readonly props: Map<string, AshfoxExpr>;
  readonly blocks: Map<string, AshfoxNamedBlock>;
}

/** Rejects a key outside one closed VFX key table. */
export const assertVfxKey = (
  key: string,
  table: VfxKeyTable,
  file: string,
  span: AshfoxNamedBlock['span'],
): void => {
  const allowed: readonly string[] = VFX_KEYS[table];
  if (!allowed.includes(key)) failVfx(file, span, `known ${table} key`, key, allowed);
};

const addVfxProp = (
  stmt: AshfoxAssignStmt,
  allowed: ReadonlySet<string>,
  tables: readonly VfxKeyTable[],
  props: Map<string, AshfoxExpr>,
  file: string,
): void => {
  if (!allowed.has(stmt.path)) {
    failVfx(file, stmt.span, `known ${tables.join('/')} key`, stmt.path, [...allowed]);
  }
  if (props.has(stmt.path)) failVfx(file, stmt.span, 'unique key', stmt.path);
  props.set(stmt.path, stmt.value);
};

const failVfxChild = (stmt: AshfoxStatement, childKinds: readonly string[], file: string) =>
  failVfx(
    file,
    stmt.span,
    childKinds.length > 0 ? `assignment or ${childKinds.join(' | ')} block` : 'assignment',
    stmt.kind === 'named-block' ? stmt.blockKind : stmt.kind,
    childKinds,
  );

/**
 * Reads one VFX block's assignments and nested blocks against a closed key table.
 * Unknown keys, duplicate keys, and unknown or repeated nested blocks are diagnostics.
 */
const readBody = (
  block: AshfoxBlock,
  file: string,
  tables: readonly VfxKeyTable[],
  childKinds: readonly string[],
): VfxBlockProps => {
  const allowed = new Set<string>(tables.flatMap((t) => VFX_KEYS[t]));
  const props = new Map<string, AshfoxExpr>();
  const blocks = new Map<string, AshfoxNamedBlock>();
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign') addVfxProp(stmt, allowed, tables, props, file);
    else if (stmt.kind !== 'named-block' || !childKinds.includes(stmt.blockKind)) {
      failVfxChild(stmt, childKinds, file);
    } else if (blocks.has(stmt.blockKind)) failVfx(file, stmt.span, 'unique block', stmt.blockKind);
    else blocks.set(stmt.blockKind, stmt);
  }
  return { props, blocks };
};

const TEXTURE_KINDS: readonly VfxTextureKind[] = [
  'slash_streak',
  'radial_flare',
  'starburst',
  'ring_wave',
  'magic_circle',
  'stylized_smoke',
];
const DISSOLVE_MODES: readonly VfxDissolveMode[] = [
  'voronoi',
  'simplex',
  'directional_wipe',
  'radial_noise',
];

export const readTextureKind = (stmt: AshfoxNamedBlock, file: string) =>
  assertClosedChoice(stmt.name ?? '', TEXTURE_KINDS, file, stmt.span, 'texture kind', failVfx);

export const readDissolveMode = (stmt: AshfoxNamedBlock, file: string) =>
  assertClosedChoice(stmt.name ?? '', DISSOLVE_MODES, file, stmt.span, 'dissolve mode', failVfx);

const validateReplacedChild = (stmt: AshfoxNamedBlock, kind: VfxKeyTable, file: string): void => {
  if (kind === 'texture') readTextureKind(stmt, file);
  if (kind === 'dissolve') readDissolveMode(stmt, file);
  readBody(stmt.block, file, [kind], []);
};

/** Apply intentional replacements only after both bodies pass the same closed reader. */
export const readVfxBlock = (
  block: AshfoxBlock | InheritedBody,
  file: string,
  tables: readonly VfxKeyTable[],
  childKinds: readonly VfxKeyTable[] = [],
): VfxBlockProps => {
  if (block.kind === 'block') return readBody(block, file, tables, childKinds);
  const base = readBody(block.base, block.ownerPath, tables, childKinds);
  const override = readBody(block.override, file, tables, childKinds);
  for (const kind of childKinds) {
    const original = base.blocks.get(kind);
    const replacement = override.blocks.get(kind);
    if (!replacement) continue;
    // A replaced child will never reach its value reader. Check its syntax here.
    if (original) validateReplacedChild(original, kind, block.ownerPath);
    base.blocks.set(kind, replacement);
  }
  for (const [key, value] of override.props) base.props.set(key, value);
  return base;
};
