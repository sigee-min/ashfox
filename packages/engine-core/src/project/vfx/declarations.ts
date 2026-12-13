import { SourceFailureError } from '../source/failure';
import { rootDiagnostics, readDeclaration, type DeclSchema } from '@ashfox/internal-contracts';
import { declarationSchemas } from '../program/syntax/schemas';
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

const schemas = declarationSchemas.vfx;
type VfxKind = keyof typeof schemas;
export const recipeFields = schemas.root.fields;
const scope = { schemas, imports: new Set<string>() };

export const readVfxAssignments = (
  statements: readonly AshfoxAssignStmt[],
  file: string,
  schema: DeclSchema = schemas.root,
): Map<string, AshfoxExpr> => {
  const entries = statements.map(({ path: key, value, span }) => ({ key, value, span }));
  if (!entries.length) return new Map();
  const result = readDeclaration(schema, { entries, span: entries[0]!.span }, scope);
  const error = result.diagnostics[0];
  if (error)
    return failVfx(
      file,
      error.span,
      error.expected?.type === 'unique field' ? 'unique key' : 'known ' + schema.id + ' key',
      error.actual ?? '',
      error.expected?.fields,
      rootDiagnostics(result.diagnostics).map((d) => ({ ...d, docs: 'ashfox docs vfx' })),
    );
  return new Map(Object.entries(result.value!) as [string, AshfoxExpr][]);
};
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

const failVfxChild = (stmt: AshfoxStatement, childKinds: readonly string[], file: string) =>
  failVfx(
    file,
    stmt.span,
    childKinds.length > 0 ? `assignment or ${childKinds.join(' | ')} block` : 'assignment',
    stmt.kind === 'named-block' ? stmt.blockKind : stmt.kind,
    childKinds,
  );

/**
 * Reads one VFX block's assignments and nested blocks against a declaration schema.
 * Unknown keys, duplicate keys, and unknown or repeated nested blocks are diagnostics.
 */
const readBody = (
  block: AshfoxBlock,
  file: string,
  tables: readonly VfxKind[],
  childKinds: readonly string[],
): VfxBlockProps => {
  const schema =
    tables.length === 1
      ? schemas[tables[0]!]
      : {
          ...schemas.element,
          id: tables.join('/'),
          fields: Object.assign({}, ...tables.map((k) => schemas[k].fields)),
        };
  const assignments: AshfoxAssignStmt[] = [];
  const blocks = new Map<string, AshfoxNamedBlock>();
  SourceFailureError.readStatements(block.statements, (stmt) => {
    if (stmt.kind === 'assign') assignments.push(stmt);
    else if (stmt.kind !== 'named-block' || !childKinds.includes(stmt.blockKind)) {
      failVfxChild(stmt, childKinds, file);
    } else if (blocks.has(stmt.blockKind)) failVfx(file, stmt.span, 'unique block', stmt.blockKind);
    else blocks.set(stmt.blockKind, stmt);
  });
  return { props: readVfxAssignments(assignments, file, schema), blocks };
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

const validateReplacedChild = (stmt: AshfoxNamedBlock, kind: VfxKind, file: string): void => {
  if (kind === 'texture') readTextureKind(stmt, file);
  if (kind === 'dissolve') readDissolveMode(stmt, file);
  readBody(stmt.block, file, [kind], []);
};

/** Apply intentional replacements only after both bodies pass the same closed reader. */
export const readVfxBlock = (
  block: AshfoxBlock | InheritedBody,
  file: string,
  tables: readonly VfxKind[],
  childKinds: readonly VfxKind[] = [],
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
