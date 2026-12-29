import { MODEL_AUDIT_GATES, type AuditGateId } from '../../../audit/gates';
import {
  createDeclarationImports,
  declFailure,
  diagnosticDetails,
  type DiagnosticDetails,
} from '@ashfox/internal-contracts';
import { afterStatement } from '@ashfox/internal-contracts/program';
import { readAssetTraits } from '../syntax/designReader';
import { parseNamedBlock, parseStatement } from '../syntax/blockParser';
import { DEFAULT_TRAITS, type AssetTraits } from '../syntax/schemas';
import { parseExpr } from '../syntax/blockExpr';
import {
  BlockAbort,
  atEnd,
  checkSym,
  checkWord,
  currentTok,
  enterDepth,
  expectSym,
  leaveDepth,
  matchSym,
  peekTok,
  takeTok,
  type BlockParserState,
} from '../syntax/blockCursor';
import type { ProgramExpr } from '../syntax/contract';
import type { SourceSpan } from '../../source/contract';
import { sourceFailures } from '../../source/failure';
import { docsHint } from '../../source/suggest';
import { buildAssemblyDecl, createAssemblyState, readAssemblyEntry } from './assembly';
import { parseMotion, parseTracks, readPose } from './motion';
import { parseComponent } from './component';
import type {
  AssetDeclaration,
  AssetDiagnostic,
  AssetImportDecl,
  AssetQualifiedName,
  AssetSourceParseResult,
  AssetSourceUnit,
  AssetValueType,
} from './contract';
import { parseAssetValueType, readAssetDesignDecl, readSchemaDesign } from './design';
import {
  HOOK_DECL_KINDS,
  ParserAbort,
  badName,
  buildParseResult,
  consumeAssetHeader,
  freezeUnitDecl,
  isAssignmentTokens,
  isKebabAssignmentTokens,
  join,
  kebabDetails,
  readImportDecl,
  skipHookDeclaration,
  unitScopeDetails,
  type AssetReader,
  type Token,
} from './parserSupport';
import { parseRigContract, parseSkeleton, parseSocketContract } from './rig';
import {
  parseStyle,
  parseStamp,
  parseMask,
  parseGrain,
  parseSurface,
  parseSurfaceContract,
} from './surface';
import { lowerOutputsStmt, type RawDeclaredOutput } from '../../directory/declarations';
import {
  bindLookBlock,
  parseLookTokens,
  type LookBlockSpec,
  type ParsedLookBlock,
} from '../../directory/lookDecl';
import {
  lowerPreviewFromBlock,
  modelPreviewSchema,
  type RawDeclaredPreview,
} from '../../directory/previewDecl';

class ParserLimit extends ParserAbort {}

interface UnitDeclarations {
  outputs: RawDeclaredOutput[];
  previews: RawDeclaredPreview[];
  look: ParsedLookBlock | null;
  traits: AssetTraits | null;
  waivers: Partial<Record<AuditGateId, string>>;
}

export class Parser implements AssetReader {
  readonly asset = true as const;
  index = 0;
  depth = 0;
  private declarations = 0;
  private lastBlockEnd: SourceSpan | null = null;
  readonly diagnostics: AssetDiagnostic[] = [];

  constructor(
    readonly tokens: readonly Token[],
    readonly source: string,
    readonly path: string,
  ) {}

  current = (): Token => currentTok(this);
  end = (): boolean => atEnd(this);
  take = (): Token => takeTok(this);
  prevSpan = (): SourceSpan => this.tokens[Math.max(0, this.index - 1)]!.span;
  nextIsWord = (value: string): boolean => {
    const next = this.tokens[this.index + 1];
    return next?.kind === 'identifier' && next.value === value;
  };
  check = (value: string): boolean => checkSym(this, value);
  match = (value: string): boolean => matchSym(this, value);
  checkWord = (value: string): boolean => checkWord(this, value);
  matchWord = (value: string): boolean => {
    if (!this.checkWord(value)) return false;
    this.take();
    return true;
  };
  fail = (
    code: string,
    message: string,
    token = this.current(),
    hint?: string,
    details?: DiagnosticDetails,
  ): void => this.failSpan(code, message, token.span, hint, details);
  failSpan = (
    code: string,
    message: string,
    span: SourceSpan,
    hint?: string,
    details?: DiagnosticDetails,
  ): void => {
    this.diagnostics.push(
      Object.freeze({
        ...declFailure(code, message, span, details),
        path: this.path,
        span,
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  };
  expect = (value: string, message: string): Token => expectSym(this, value, message);
  expectWord = (value: string, message: string): Token => {
    if (this.checkWord(value)) return this.take();
    this.fail('asset.expected-token', message);
    return this.current();
  };
  enter = (token = this.current()): void => enterDepth(this, token);
  leave = (): void => leaveDepth(this);
  abort = (): never => {
    throw new ParserAbort();
  };
  recover = (): void => {
    this.index = afterStatement(this.tokens, this.index);
  };
  scopeError = (scope: string): void => {
    this.fail(
      'asset.invalid-scope',
      'Statement "' + this.current().value + '" is not allowed in ' + scope + ' scope.',
    );
    this.recover();
  };
  id = (message = 'Expected an identifier.'): Token => {
    const token = this.current();
    if (!badName(token)) {
      this.take();
      return token;
    }
    this.fail('asset.expected-identifier', message, token);
    return token;
  };
  qualified = (message = 'Expected a qualified name.'): AssetQualifiedName => {
    const first = this.id(message);
    const segments = [first.value];
    while (this.match('.')) {
      const next = this.id('Expected a name after the qualified-name dot.');
      segments.push(next.value);
      if (segments.length > 2) {
        this.fail(
          'asset.invalid-qualified-name',
          'Qualified names contain one local name and at most one module alias.',
          next,
        );
      }
    }
    return Object.freeze({
      kind: 'qualified-name',
      segments: Object.freeze(segments),
      span: join(first.span, this.prevSpan()),
    });
  };
  expression = (): ProgramExpr => parseExpr(this);
  assignment = (): boolean => isAssignmentTokens(this.tokens, this.index);
  finish = (): void => {
    if (this.match(';')) {
      this.lastBlockEnd = this.prevSpan();
      return;
    }
    if (this.check('}') || this.end()) {
      this.lastBlockEnd = this.current().span;
      return;
    }
    this.fail('asset.expected-terminator', 'Statements must end with ;.');
    this.recover();
  };
  finishEnd = (): SourceSpan => this.lastBlockEnd ?? this.current().span;
  word = (message: string): string => {
    const token = this.current();
    if (token.kind === 'identifier') {
      this.take();
      return token.value;
    }
    this.fail('asset.expected-identifier', message, token);
    return '';
  };
  name = (message = 'Expected a name.'): string => this.id(message).value;
  block = <T>(read: () => T): T[] => {
    this.expect('{', 'Expected { to begin a block.');
    this.enter();
    const values: T[] = [];
    try {
      while (!this.check('}') && !this.end()) this.statement(() => values.push(read()));
      const close = this.expect('}', 'Expected } to close a block.');
      this.lastBlockEnd = close.span;
      return values;
    } finally {
      this.leave();
    }
  };
  blockEnd = (): SourceSpan => this.lastBlockEnd ?? this.current().span;
  valueType = (): AssetValueType => parseAssetValueType(this);

  private count(): void {
    this.declarations += 1;
    if (this.declarations > 4096) {
      this.fail('asset.declaration-limit', 'Asset source declares too many entries.');
      throw new ParserLimit();
    }
  }

  private blockState(imports: ReadonlySet<string>): BlockParserState {
    return {
      tokens: this.tokens,
      path: this.path,
      diagnostics: this.diagnostics,
      index: this.index,
      depth: 0,
      statements: 0,
      imports,
    };
  }

  namedBlock = () => {
    const state = this.blockState(new Set());
    const stmt = parseNamedBlock(state);
    this.index = state.index;
    return stmt;
  };

  private traits(kind: AssetSourceUnit['kind'], decls: UnitDeclarations): void {
    if (kind !== 'asset' || decls.traits)
      this.fail('asset.invalid-declaration', 'Expected a single traits block on a model.');
    const stmt = this.namedBlock();
    stmt.block.statements.forEach(() => this.count());
    decls.traits = readAssetTraits(stmt, this.path, (message, span) => {
      this.failSpan('asset.invalid-traits', message, span);
      throw new ParserAbort();
    });
  }

  private design(exported: boolean, imports: ReadonlySet<string>): AssetDeclaration {
    if (this.tokens[this.index + 2]?.value === ':') {
      const state = this.blockState(imports);
      const result = readSchemaDesign(state, exported, () => this.count());
      this.index = state.index;
      return result;
    }
    return readAssetDesignDecl(this, exported, () => this.count(), this.matchWord);
  }

  private declaration(exported: boolean, imports: ReadonlySet<string>): AssetDeclaration | null {
    this.count();
    const keyword = this.current().value;
    if (HOOK_DECL_KINDS.has(keyword)) {
      skipHookDeclaration(this);
      return null;
    }
    if (keyword === 'design') return this.design(exported, imports);
    if (keyword === 'resource') return this.resource(exported);
    if (keyword === 'skeleton') return parseSkeleton(this, exported);
    if (keyword === 'style') return parseStyle(this, exported);
    if (keyword === 'surface') return parseSurface(this, exported);
    if (keyword === 'component') return parseComponent(this, exported);
    if (!exported && keyword === 'pose') return readPose(this, 'module');
    if (keyword === 'tracks') return parseTracks(this, exported);
    if (keyword === 'motion') return parseMotion(this, exported);
    this.fail(
      'asset.invalid-scope',
      `Statement "${keyword}" is not allowed in module or model unit scope.`,
      undefined,
      docsHint('model'),
      unitScopeDetails(keyword),
    );
    this.recover();
    return null;
  }

  private resource(exported: boolean): AssetDeclaration {
    switch (this.tokens[this.index + 3]?.value) {
      case 'rig_contract':
        return parseRigContract(this, exported);
      case 'surface_contract':
        return parseSurfaceContract(this, exported);
      case 'socket_contract':
        return parseSocketContract(this, exported);
      case 'stamp':
        return parseStamp(this, exported);
      case 'mask':
        return parseMask(this, exported);
      case 'grain':
        return parseGrain(this, exported);
      default:
        this.fail(
          'asset.invalid-declaration',
          'Expected a model resource type.',
          this.tokens[this.index + 3],
        );
        return this.abort();
    }
  }

  private failDeclError(error: unknown, span = this.current().span): never {
    const failures = sourceFailures(error);
    if (failures)
      for (const failure of failures) {
        this.diagnostics.push({
          ...diagnosticDetails(failure),
          code: 'asset.invalid-declaration',
          severity: 'error',
          message: failure.message,
          path: this.path,
          span: failure.location?.span ?? span,
        });
      }
    else
      this.fail(
        'asset.invalid-declaration',
        error instanceof Error ? error.message : 'Invalid block.',
      );
    throw new ParserAbort();
  }

  private unitLookBlock(
    kind: AssetSourceUnit['kind'],
    decls: { look: ParsedLookBlock | null },
  ): boolean {
    if (!this.checkWord('look')) return false;
    if (kind !== 'asset') {
      this.fail('asset.invalid-declaration', 'outputs, preview, and look apply only to models.');
    }
    if (decls.look !== null) {
      this.failSpan(
        'asset.invalid-declaration',
        'expected single look block; got duplicate',
        this.current().span,
      );
    }
    try {
      const res = parseLookTokens(this.tokens, this.index, this.source, this.path);
      decls.look = res.look;
      this.index = res.nextIndex;
    } catch (error) {
      this.failDeclError(error);
    }
    return true;
  }

  private waiver(kind: AssetSourceUnit['kind'], { waivers }: UnitDeclarations): boolean {
    const token = this.id('Expected a model audit gate.');
    const gate = MODEL_AUDIT_GATES.find((id) => id === token.value);
    this.expect('=', 'Expected = before the waiver reason.');
    const reason = this.take();
    if (
      kind !== 'asset' ||
      !gate ||
      waivers[gate] !== undefined ||
      reason.kind !== 'string' ||
      !reason.value.trim()
    ) {
      this.fail(
        'asset.invalid-waiver',
        'Expected a unique model audit gate and a nonempty quoted reason.',
        token,
      );
      throw new ParserAbort();
    }
    waivers[gate] = reason.value.trim();
    this.expect(';', 'Expected ; after the waiver.');
    return true;
  }

  private unitDeclarationBlock(kind: AssetSourceUnit['kind'], decls: UnitDeclarations): boolean {
    if (this.matchWord('waive')) return this.waiver(kind, decls);
    if (this.checkWord('traits')) {
      this.traits(kind, decls);
      return true;
    }
    if (this.unitLookBlock(kind, decls)) return true;
    const outputs = this.checkWord('outputs');
    if (!outputs && !this.checkWord('preview')) return false;
    const state = this.blockState(new Set());
    state.model = outputs ? 'outputs' : 'preview';
    if (!outputs) state.maxFields = Object.keys(modelPreviewSchema.fields).length;
    const header = peekTok(this);
    if (kind !== 'asset')
      this.fail('asset.invalid-declaration', 'outputs and preview apply only to models.', header);
    try {
      const stmt = parseStatement(state, false)!;
      if (stmt.kind === 'named-block' && stmt.blockKind === 'preview')
        decls.previews.push(lowerPreviewFromBlock(stmt, this.path, true));
      else decls.outputs.push(...lowerOutputsStmt(stmt, this.path)!);
      this.index = state.index;
    } catch (error) {
      this.failDeclError(error, header.span);
    }
    return true;
  }

  private isAssemblyStatement(): boolean {
    return (
      this.checkWord('states') ||
      this.checkWord('settings') ||
      this.checkWord('use') ||
      this.checkWord('connect') ||
      this.checkWord('variant') ||
      this.checkWord('hitzone') ||
      ((this.checkWord('skeleton') || this.checkWord('motions')) && this.assignment())
    );
  }

  private statement(read: () => void): void {
    const start = this.index;
    try {
      read();
    } catch (error) {
      if (!(error instanceof ParserAbort) || error instanceof ParserLimit) throw error;
      this.index = start;
      this.recover();
    }
    if (start === this.index) this.recover();
  }

  private unitBody(
    kind: AssetSourceUnit['kind'],
    decls: UnitDeclarations,
    imports: AssetImportDecl[],
    declarations: AssetDeclaration[],
    assembly: ReturnType<typeof createAssemblyState> | null,
  ): void {
    const aliases = createDeclarationImports();
    while (!this.check('}') && !this.end()) {
      this.statement(() => {
        if (isKebabAssignmentTokens(this.tokens, this.index)) {
          this.fail(
            'asset.invalid-key',
            'kebab-case property keys are forbidden; use snake_case.',
            this.current(),
            docsHint('model'),
            kebabDetails(this.tokens, this.index),
          );
          this.recover();
        } else if (this.checkWord('import')) {
          const item = readImportDecl(this, this.path);
          imports.push(item);
          aliases.add(item.alias);
        } else if (this.unitDeclarationBlock(kind, decls)) return;
        else if (assembly !== null && this.isAssemblyStatement()) readAssemblyEntry(this, assembly);
        else {
          const declaration = this.declaration(this.matchWord('export'), aliases);
          if (declaration !== null) declarations.push(declaration);
        }
      });
    }
  }

  private bindAssetLook(
    parsed: ParsedLookBlock | null,
    imports: readonly AssetImportDecl[],
    span: SourceSpan,
  ): LookBlockSpec {
    try {
      return bindLookBlock(parsed, imports, span, this.path);
    } catch (error) {
      return this.failDeclError(error);
    }
  }

  private unit(kind: AssetSourceUnit['kind']): AssetSourceUnit | null {
    const start = this.take();
    const id = this.id('Expected a source unit name.');
    this.expect('{', 'Expected { to begin a source unit.');
    this.enter();
    const imports: AssetImportDecl[] = [];
    const declarations: AssetDeclaration[] = [];
    const decls: UnitDeclarations = {
      outputs: [],
      previews: [],
      look: null,
      traits: null,
      waivers: {},
    };
    const assembly = kind === 'asset' ? createAssemblyState() : null;
    try {
      this.unitBody(kind, decls, imports, declarations, assembly);
      const close = this.expect('}', 'Expected } to close a source unit.');
      const span = join(start.span, close.span);
      if (assembly !== null) {
        this.count();
        declarations.push(buildAssemblyDecl(this, id.value, true, assembly, span));
      }
      const look = kind === 'asset' ? this.bindAssetLook(decls.look, imports, span) : null;
      return freezeUnitDecl(
        kind,
        id.value,
        imports,
        declarations,
        decls.outputs,
        decls.previews,
        decls.waivers,
        decls.traits ?? DEFAULT_TRAITS,
        look,
        span,
      );
    } finally {
      this.leave();
    }
  }

  parse(): AssetSourceUnit | null {
    if (!consumeAssetHeader(this.tokens, this.index, this.take, this.fail)) return null;
    const unit = this.checkWord('module')
      ? this.unit('module')
      : this.checkWord('model')
        ? this.unit('asset')
        : null;
    if (unit === null)
      this.fail('asset.expected-unit', 'Source must declare one module or model unit.');
    if (!this.end()) this.fail('asset.trailing-source', 'Only one source unit is allowed.');
    return unit;
  }

  result(): AssetSourceParseResult {
    let unit: AssetSourceUnit | null = null;
    try {
      unit = this.parse();
    } catch (error) {
      if (!(error instanceof ParserAbort || error instanceof BlockAbort))
        this.fail('asset.parser-failure', 'Parse failed.');
    }
    return buildParseResult(this.path, this.source, unit, this.diagnostics);
  }
}
