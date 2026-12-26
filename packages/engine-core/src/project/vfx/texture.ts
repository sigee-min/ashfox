import { blockSchema } from '@ashfox/internal-contracts';
import type {
  VfxBlendMode,
  VfxSampleExpr,
  VfxSampleProgram,
  VfxTextureSpec,
} from '../../vfx/contract';
import { MAX_VFX_SAMPLE_OCTAVES, VFX_SAMPLE_OPS } from '../../vfx/sample';
import type {
  AshfoxAssignStmt,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import { type AuthoredBlock, type VfxDeclaration, readVfxAssignments } from './declarations';
import { asNumber, asPaletteRole, asSize, failVfx, type VfxParamEnv } from './expr';

/** One `resource <name> : texture | <other texture>` declaration and its module params. */
export interface VfxTextureSource {
  readonly block: AshfoxNamedBlock;
  readonly resolved?: VfxTextureCache;
  readonly file: string;
  readonly params: Readonly<Record<string, AshfoxExpr>>;
}

/** `deferred` lets a standalone parse leave names it cannot see to the workspace compile. */
export type VfxTextureLookup = (ref: string, owner: string) => VfxTextureSource | 'deferred' | null;

/** Where a use of a texture was written. */
interface VfxTextureSite {
  readonly ref: string;
  readonly span: SourceSpan;
  readonly stmt?: AshfoxNamedBlock;
  readonly file: string;
  readonly env?: VfxParamEnv;
  readonly lookup: VfxTextureLookup;
}

const MAX_SAMPLE_OPS = 512;
const MAX_BASE_DEPTH = 16;
const ROLES = new Set(['core', 'mid', 'edge', 'smoke']);
const RESERVED = new Set([...ROLES, 'u', 'v', 'pi', 'size', 'tint']);

const uniqueAssigns = (statements: readonly AshfoxStatement[], file: string) => {
  const names = new Set<string>();
  return statements.map((stmt): AshfoxAssignStmt => {
    if (stmt.kind !== 'assign') {
      return failVfx(file, stmt.span, 'property assignment', stmt.kind);
    }
    if (names.has(stmt.path) || RESERVED.has(stmt.path)) {
      failVfx(file, stmt.span, 'unused texture name', stmt.path);
    }
    names.add(stmt.path);
    return stmt;
  });
};

/** Splits a texture declaration into its overridable `params` and its sampling steps. */
export const readVfxTextureBody = (decl: AshfoxNamedBlock, file: string) => {
  let params: AshfoxNamedBlock | undefined;
  const rest: AshfoxStatement[] = [];
  for (const stmt of decl.block.statements) {
    if (stmt.kind !== 'named-block') rest.push(stmt);
    else if (stmt.blockKind === 'params' && !stmt.name && !params) params = stmt;
    else failVfx(file, stmt.span, 'one params block', stmt.blockKind);
  }
  const body = {
    params: uniqueAssigns(params?.block.statements ?? [], file),
    steps: uniqueAssigns(rest, file),
  };
  bodies.set(decl, body);
  return body;
};

// Parsing validates declarations even when unused. Keep that projection with the immutable AST.
const bodies = new WeakMap<AshfoxNamedBlock, ReturnType<typeof readVfxTextureBody>>();
export type VfxTextureCache = WeakMap<AshfoxNamedBlock, FlatTexture>;

interface FlatTexture {
  readonly depth: number;
  readonly programs: Map<string, VfxSampleProgram>;
  readonly name: string;
  readonly params: ReadonlyMap<string, number>;
  readonly steps: readonly AshfoxAssignStmt[];
  readonly file: string;
  readonly span: SourceSpan;
}

const flattenTexture = (
  site: Pick<VfxTextureSite, 'ref' | 'span' | 'file' | 'lookup'>,
  depth = 0,
): FlatTexture | null => {
  const found = site.lookup(site.ref, site.file);
  if (found === 'deferred') return null;
  if (!found) return failVfx(site.file, site.span, 'known texture name', site.ref);
  const { block, file } = found;
  const cached = found.resolved?.get(block);
  if (cached && depth + cached.depth <= MAX_BASE_DEPTH) return cached;
  const body = bodies.get(block)!;
  const env = new Map(Object.entries(found.params));
  let base: FlatTexture | null = null;
  if (block.typeRef !== 'texture') {
    if (depth >= MAX_BASE_DEPTH) failVfx(file, block.span, 'bounded texture base chain', site.ref);
    base = flattenTexture(
      { ref: block.typeRef!, span: block.span, file, lookup: site.lookup },
      depth + 1,
    );
    if (!base) return null;
    const own = body.steps[0];
    if (own) failVfx(file, own.span, 'only a params block in a texture variant', own.path);
  }
  const params = new Map(base?.params);
  for (const { path, value, span } of body.params) {
    if (base && path !== 'seed' && !params.has(path)) {
      failVfx(file, span, 'a param of the base texture', path, [...params.keys()]);
    }
    params.set(path, asNumber(value, file, env));
  }
  const result = {
    depth: base ? base.depth + 1 : 0,
    programs: new Map<string, VfxSampleProgram>(),
    name: block.name!,
    params,
    steps: base ? base.steps : body.steps,
    file: base ? base.file : file,
    span: base ? base.span : block.span,
  };
  found.resolved?.set(block, result);
  return result;
};

interface Lowering {
  readonly file: string;
  readonly constants: ReadonlyMap<string, number>;
  readonly registers: Set<string>;
  ops: number;
}

const spend = (expr: AshfoxExpr, s: Lowering): void => {
  s.ops += 1;
  if (s.ops > MAX_SAMPLE_OPS) {
    failVfx(s.file, expr.span, `at most ${MAX_SAMPLE_OPS} texture operations`, 'more');
  }
};

const lowerCall = (expr: Extract<AshfoxExpr, { kind: 'call' }>, s: Lowering): VfxSampleExpr => {
  const args = expr.args.map((arg) => lowerScalar(arg, s));
  const select = expr.callee === 'select';
  const known = Object.hasOwn(VFX_SAMPLE_OPS, expr.callee);
  if (!known && !select) {
    const names = Object.keys(VFX_SAMPLE_OPS).filter((name) => /^[a-z]/.test(name));
    failVfx(s.file, expr.span, 'texture operation', expr.callee, [...names, 'select', 'mix']);
  }
  const arity = select ? 3 : VFX_SAMPLE_OPS[expr.callee]!.length - 2;
  if (args.length !== arity) {
    failVfx(s.file, expr.span, `${arity} operands for ${expr.callee}`, String(args.length));
  }
  const octaves = args[3];
  if (
    expr.callee === 'fbm' &&
    !(
      Number.isInteger(octaves) &&
      Number(octaves) >= 1 &&
      Number(octaves) <= MAX_VFX_SAMPLE_OCTAVES
    )
  ) {
    const expected = `a constant octave count 1..${MAX_VFX_SAMPLE_OCTAVES}`;
    failVfx(s.file, expr.args[3]!.span, expected, String(octaves));
  }
  return [expr.callee, ...args];
};

const lowerScalar = (expr: AshfoxExpr, s: Lowering): VfxSampleExpr => {
  spend(expr, s);
  switch (expr.kind) {
    case 'number':
      return asNumber(expr, s.file);
    case 'path': {
      if (s.registers.has(expr.value)) return expr.value;
      const known = [...s.registers, ...s.constants.keys()];
      return (
        s.constants.get(expr.value) ??
        failVfx(s.file, expr.span, 'a param or an earlier step', expr.value, known)
      );
    }
    case 'unary': {
      const operand = lowerScalar(expr.operand, s);
      return expr.operator === '-' ? ['neg', operand] : operand;
    }
    case 'binary': {
      const right = lowerScalar(expr.right, s);
      if (right === 0 && (expr.operator === '/' || expr.operator === '%')) {
        failVfx(s.file, expr.right.span, 'non-zero divisor', '0');
      }
      return [expr.operator, lowerScalar(expr.left, s), right];
    }
    case 'call':
      return lowerCall(expr, s);
    default:
      return failVfx(s.file, expr.span, 'scalar expression', expr.kind);
  }
};

const lowerColor = (expr: AshfoxExpr, s: Lowering): VfxSampleExpr => {
  spend(expr, s);
  if (expr.kind === 'path' && ROLES.has(expr.value)) return expr.value;
  if (expr.kind === 'call' && expr.args.length === 3) {
    const [first, second, third] = expr.args;
    if (expr.callee === 'mix') {
      return ['mix', lowerColor(first!, s), lowerColor(second!, s), lowerScalar(third!, s)];
    }
    if (expr.callee === 'select') {
      return ['select', lowerScalar(first!, s), lowerColor(second!, s), lowerColor(third!, s)];
    }
  }
  const expected = 'core | mid | edge | smoke | mix(color, color, t) | select(when, color, color)';
  return failVfx(s.file, expr.span, expected, expr.kind === 'path' ? expr.value : expr.kind);
};

const lowerProgram = (
  texture: FlatTexture,
  values: ReadonlyMap<string, number>,
): VfxSampleProgram => {
  const s: Lowering = {
    file: texture.file,
    constants: new Map([...values, ['pi', Math.PI]]),
    registers: new Set(['u', 'v']),
    ops: 0,
  };
  const outputs = new Map<string, AshfoxExpr>();
  const steps: [string, VfxSampleExpr][] = [];
  for (const { path, value, span } of texture.steps) {
    if (path === 'color' || path === 'alpha') {
      outputs.set(path, value);
      continue;
    }
    if (s.constants.has(path)) failVfx(s.file, span, 'unused texture name', path);
    steps.push([path, lowerScalar(value, s)]);
    s.registers.add(path);
  }
  const output = (name: string): AshfoxExpr =>
    outputs.get(name) ?? failVfx(s.file, texture.span, `a ${name} assignment`, 'missing');
  return {
    steps,
    color: lowerColor(output('color'), s),
    alpha: lowerScalar(output('alpha'), s),
  };
};

/** Lowers one use of a pack texture; `null` when the lookup deferred it. */
const lowerVfxTexture = (site: VfxTextureSite, blendMode: VfxBlendMode): VfxTextureSpec | null => {
  const texture = flattenTexture(site);
  if (!texture) return null;
  const { file, env, stmt } = site;
  const keys = new Set(['size', 'seed', 'tint', ...texture.params.keys()]);
  const assigns = (stmt?.block.statements ?? []).map((child) =>
    child.kind === 'assign' ? child : failVfx(file, child.span, 'property assignment', child.kind),
  );
  const props = readVfxAssignments(assigns, file, blockSchema('texture', [], [...keys]));
  const values = new Map([['seed', 7], ...texture.params]);
  for (const key of keys) {
    if (key !== 'size' && key !== 'tint' && props.has(key)) {
      values.set(key, asNumber(props.get(key)!, file, env));
    }
  }
  const [width, height] = props.has('size') ? asSize(props.get('size')!, file, env) : [64, 64];
  const tintRole = props.has('tint') ? asPaletteRole(props.get('tint')!, file, env) : undefined;
  const key = [...values.values()].map((v) => (Object.is(v, -0) ? '-0' : String(v))).join(',');
  let program = texture.programs.get(key);
  if (!program) {
    program = lowerProgram(texture, values);
    texture.programs.set(key, program);
  }
  return {
    name: texture.name,
    width,
    height,
    blendMode,
    ...(tintRole && { tintRole }),
    program,
  };
};

/** Lowers the authored texture, or the record named after the primitive when none is written. */
export const readLayerTexture = (
  primitive: string,
  authored: readonly AuthoredBlock[],
  blendMode: VfxBlendMode,
  site: { readonly stmt: VfxDeclaration; readonly file: string },
  scope: { readonly env?: VfxParamEnv; readonly textures: VfxTextureLookup },
) => {
  const owner = site.stmt.block.kind === 'inherited' ? site.stmt.block.ownerPath : site.file;
  const lower = (block?: AuthoredBlock) =>
    lowerVfxTexture(
      {
        ref: block ? (block.stmt.name ?? '') : primitive,
        span: block?.stmt.span ?? site.stmt.span,
        stmt: block?.stmt,
        file: block?.file ?? owner,
        env: scope.env,
        lookup: scope.textures,
      },
      blendMode,
    );
  // A replaced texture never reaches the layer. Lower it too, so its errors are reported.
  for (const replaced of authored.slice(0, -1)) lower(replaced);
  return lower(authored.at(-1));
};
