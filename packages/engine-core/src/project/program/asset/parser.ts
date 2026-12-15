import { MODEL_AUDIT_GATES, type AuditGateId } from '../../../../../library/sdk/language/audit';
import { createDeclarationImports, diagnosticDetails } from '@ashfox/internal-contracts';
import { readAssetTraits } from '../syntax/designReader';
import { parseNamedBlock, parseStatement } from '../syntax/blockParser';
import { DEFAULT_TRAITS, type AssetTraits } from '../syntax/schemas';
import { BlockAbort, peekTok, type BlockParserState } from '../syntax/blockCursor';
import type { SourceSpan } from '../../source/contract';
import { sourceFailures } from '../../source/failure';
import { buildAssemblyDecl, createAssemblyState, readAssemblyEntry } from './assembly';
import { parseMotion } from './motion';
import { parseComponent } from './component';
import type {
  AssetDeclaration,
  AssetImportDecl,
  AssetSourceParseResult,
  AssetSourceUnit,
} from './contract';
import { parseAssetValueType, readAssetDesignDecl, readSchemaDesign } from './design';
import { docsHint } from '../../source/suggest';
import { ParserCursor, ParserLimit } from './parserCursor';
import {
  HOOK_DECL_KINDS,
  ParserAbort,
  buildParseResult,
  consumeAssetHeader,
  freezeUnitDecl,
  join,
  kebabDetails,
  readImportDecl,
  skipHookDeclaration,
  unitScopeDetails,
  type AssetReader,
} from './parserSupport';
import { parseRigContract, parseSkeleton, parseSocketContract } from './rig';
import { parseStyle, parseStamp, parseMask, parseSurface, parseSurfaceContract } from './surface';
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

interface UnitDeclarations {
  outputs: RawDeclaredOutput[];
  previews: RawDeclaredPreview[];
  look: ParsedLookBlock | null;
  traits: AssetTraits | null;
  waivers: Partial<Record<AuditGateId, string>>;
}

export class Parser extends ParserCursor {
  private block<T>(read: () => T): T[] {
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
  }

  private blockEnd(): SourceSpan {
    return this.lastBlockEnd ?? this.current().span;
  }

  private reader(): AssetReader {
    const reader: AssetReader = {
      source: this.source,
      current: () => this.current(),
      end: () => this.end(),
      take: () => this.take(),
      prevSpan: () => this.prevSpan(),
      nextIsWord: (value) => this.nextIsWord(value),
      check: (value) => this.check(value),
      match: (value) => this.match(value),
      checkWord: (value) => this.checkWord(value),
      fail: (...args) => this.fail(...args),
      failSpan: (...args) => this.failSpan(...args),
      expect: (value, message) => this.expect(value, message),
      expectWord: (value, message) => this.expectWord(value, message),
      enter: (token) => this.enter(token),
      leave: () => this.leave(),
      abort: () => this.abort(),
      recover: () => this.recover(),
      scopeError: (scope) => this.scopeError(scope),
      id: (message) => this.id(message),
      qualified: (message) => this.qualified(message),
      expression: () => this.expression(),
      assignment: () => this.assignment(),
      finish: () => this.finish(),
      finishEnd: () => this.finishEnd(),
      word: (message) => this.word(message),
      name: (message) => this.name(message),
      block: <T>(read: () => T): T[] => this.block(read),
      blockEnd: () => this.blockEnd(),
      valueType: () => parseAssetValueType(reader),
    };
    return reader;
  }

  private importDecl(): AssetImportDecl {
    return readImportDecl(this.reader(), this.path);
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

  private traits(kind: AssetSourceUnit['kind'], decls: UnitDeclarations): void {
    if (kind !== 'asset' || decls.traits)
      this.fail('asset.invalid-declaration', 'Expected a single traits block on a model.');
    const state = this.blockState(new Set());
    const stmt = parseNamedBlock(state);
    this.index = state.index;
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
    return readAssetDesignDecl(
      this.reader(),
      exported,
      () => this.count(),
      (word) => this.matchWord(word),
    );
  }

  private declaration(exported: boolean, imports: ReadonlySet<string>): AssetDeclaration | null {
    this.count();
    const keyword = this.current().value;
    if (HOOK_DECL_KINDS.has(keyword)) {
      skipHookDeclaration(this.reader());
      return null;
    }
    if (keyword === 'design') return this.design(exported, imports);
    if (keyword === 'resource') return this.resource(exported);
    if (keyword === 'skeleton') return parseSkeleton(this.reader(), exported);
    if (keyword === 'style') return parseStyle(this.reader(), exported);
    if (keyword === 'surface') return parseSurface(this.reader(), exported);
    if (keyword === 'component') return parseComponent(this.reader(), exported);
    if (keyword === 'motion') return parseMotion(this.reader(), exported);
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
    const reader = this.reader();
    switch (this.tokens[this.index + 3]?.value) {
      case 'rig_contract':
        return parseRigContract(reader, exported);
      case 'surface_contract':
        return parseSurfaceContract(reader, exported);
      case 'socket_contract':
        return parseSocketContract(reader, exported);
      case 'stamp':
        return parseStamp(reader, exported);
      case 'mask':
        return parseMask(reader, exported);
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
      this.checkWord('settings') ||
      this.checkWord('use') ||
      this.checkWord('connect') ||
      this.checkWord('variant') ||
      this.checkWord('hitzone') ||
      ((this.checkWord('skeleton') || this.checkWord('motions')) && this.assignment())
    );
  }

  private failKebabKey(): void {
    const tok = this.current();
    this.fail(
      'asset.invalid-key',
      'kebab-case property keys are forbidden; use snake_case.',
      tok,
      docsHint('model'),
      kebabDetails(this.tokens, this.index),
    );
    this.recover();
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
        if (this.kebabAssignment()) this.failKebabKey();
        else if (this.checkWord('import')) {
          const item = this.importDecl();
          imports.push(item);
          aliases.add(item.alias);
        } else if (this.unitDeclarationBlock(kind, decls)) return;
        else if (assembly !== null && this.isAssemblyStatement())
          readAssemblyEntry(this.reader(), assembly);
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
        declarations.push(buildAssemblyDecl(this.reader(), id.value, true, assembly, span));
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
    if (
      !consumeAssetHeader(
        this.tokens,
        this.index,
        () => this.take(),
        (c, m, t) => this.fail(c, m, t),
      )
    ) {
      return null;
    }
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
