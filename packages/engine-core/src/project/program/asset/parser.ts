import { BlockAbort, type BlockParserState } from '../syntax/blockCursor';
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
  AssetValueType,
} from './contract';
import { parseAssetValueType, readAssetDesignDecl, readSchemaDesign } from './design';
import { docsHint } from '../../source/suggest';
import { ParserCursor } from './parserCursor';
import {
  HOOK_DECL_KINDS,
  ParserAbort,
  applyUnitDeclarationTokens,
  buildParseResult,
  consumeAssetHeader,
  freezeUnitDecl,
  join,
  kebabKeyErrorMessage,
  readImportDecl,
  skipHookDeclaration,
  unitScopeErrorMessage,
  type AssetReader,
} from './parserSupport';
import { parseRigContract, parseSkeleton, parseSocketContract } from './rig';
import { parseStamp, parseMask, parseSurface, parseSurfaceContract } from './surface';
import type { RawDeclaredOutput } from '../../directory/declarations';
import {
  bindLookBlock,
  parseLookTokens,
  type LookBlockSpec,
  type ParsedLookBlock,
} from '../../directory/lookDecl';
import type { RawDeclaredPreview } from '../../directory/previewDecl';

export class Parser extends ParserCursor {
  private block<T>(read: () => T): T[] {
    this.expect('{', 'Expected { to begin a block.');
    this.enter();
    const values: T[] = [];
    try {
      while (!this.check('}') && !this.end()) values.push(read());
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

  private valueType(): AssetValueType {
    return parseAssetValueType({
      id: (message) => this.id(message),
      match: (value) => this.match(value),
      expect: (value, message) => this.expect(value, message),
      fail: (code, message, token) => this.fail(code, message, token),
    });
  }

  private reader(): AssetReader {
    return {
      current: () => this.current(),
      end: () => this.end(),
      take: () => this.take(),
      prevSpan: () => this.prevSpan(),
      nextIsWord: (value) => this.nextIsWord(value),
      check: (value) => this.check(value),
      match: (value) => this.match(value),
      checkWord: (value) => this.checkWord(value),
      fail: (code, message, token, hint) => this.fail(code, message, token, hint),
      failSpan: (code, message, span, hint) => this.failSpan(code, message, span, hint),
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
      valueType: () => this.valueType(),
    };
  }

  private importDecl(): AssetImportDecl {
    return readImportDecl(this.reader(), this.path);
  }

  private design(exported: boolean, imports: readonly AssetImportDecl[]): AssetDeclaration {
    if (this.tokens[this.index + 2]?.value === ':') {
      const state: BlockParserState = {
        tokens: this.tokens,
        path: this.path,
        diagnostics: this.diagnostics,
        index: this.index,
        depth: 0,
        statements: 0,
        imports: new Set(imports.map((item) => item.alias)),
      };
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

  private declaration(
    exported: boolean,
    imports: readonly AssetImportDecl[],
  ): AssetDeclaration | null {
    this.count();
    const keyword = this.current().value;
    if (HOOK_DECL_KINDS.has(keyword)) {
      skipHookDeclaration(this.reader());
      return null;
    }
    if (keyword === 'design') return this.design(exported, imports);
    if (keyword === 'socket') {
      this.take();
      return parseSocketContract(this.reader(), exported);
    }
    if (keyword === 'rig') {
      this.take();
      return parseRigContract(this.reader(), exported);
    }
    if (keyword === 'skeleton') return parseSkeleton(this.reader(), exported);
    if (keyword === 'stamp') return parseStamp(this.reader(), exported);
    if (keyword === 'mask') return parseMask(this.reader(), exported);
    if (keyword === 'surface') return this.surfaceDeclaration(exported);
    if (keyword === 'component') return parseComponent(this.reader(), exported);
    if (keyword === 'motion') return parseMotion(this.reader(), exported);
    this.fail('asset.invalid-scope', unitScopeErrorMessage(keyword), undefined, docsHint('model'));
    this.recover();
    return null;
  }

  private surfaceDeclaration(exported: boolean): AssetDeclaration {
    if (this.nextIsWord('contract')) {
      this.take();
      return parseSurfaceContract(this.reader(), exported);
    }
    return parseSurface(this.reader(), exported);
  }

  private failDeclError(error: unknown): never {
    const failure = sourceFailures(error)?.[0];
    this.failSpan(
      'asset.invalid-declaration',
      failure?.message ?? (error instanceof Error ? error.message : 'Invalid block.'),
      failure?.location?.span ?? this.current().span,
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

  private unitDeclarationBlock(
    kind: AssetSourceUnit['kind'],
    decls: {
      outputs: RawDeclaredOutput[];
      previews: RawDeclaredPreview[];
      look: ParsedLookBlock | null;
    },
  ): boolean {
    if (this.unitLookBlock(kind, decls)) return true;
    const isOutputs = this.matchWord('outputs');
    if (!isOutputs && !this.matchWord('preview')) return false;
    if (kind !== 'asset') {
      this.fail('asset.invalid-declaration', 'outputs and preview apply only to models.');
    }
    try {
      this.index = applyUnitDeclarationTokens(
        this.tokens,
        this.index,
        this.path,
        isOutputs,
        decls.outputs,
        decls.previews,
      );
    } catch (error) {
      this.failDeclError(error);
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
      kebabKeyErrorMessage(this.tokens, this.index),
      tok,
      docsHint('model'),
    );
    this.recover();
  }

  private unitBody(
    kind: AssetSourceUnit['kind'],
    decls: {
      outputs: RawDeclaredOutput[];
      previews: RawDeclaredPreview[];
      look: ParsedLookBlock | null;
    },
    imports: AssetImportDecl[],
    declarations: AssetDeclaration[],
    assembly: ReturnType<typeof createAssemblyState> | null,
  ): void {
    while (!this.check('}') && !this.end()) {
      if (this.kebabAssignment()) this.failKebabKey();
      else if (this.checkWord('import')) imports.push(this.importDecl());
      else if (this.unitDeclarationBlock(kind, decls)) continue;
      else if (assembly !== null && this.isAssemblyStatement())
        readAssemblyEntry(this.reader(), assembly);
      else {
        const declaration = this.declaration(this.matchWord('export'), imports);
        if (declaration !== null) declarations.push(declaration);
      }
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
    const decls: {
      outputs: RawDeclaredOutput[];
      previews: RawDeclaredPreview[];
      look: ParsedLookBlock | null;
    } = { outputs: [], previews: [], look: null };
    const assembly = kind === 'asset' ? createAssemblyState() : null;
    try {
      this.unitBody(kind, decls, imports, declarations, assembly);
      const close = this.expect('}', 'Expected } to close a source unit.');
      const span = join(start.span, close.span);
      if (assembly !== null) {
        this.count();
        declarations.push(buildAssemblyDecl(id.value, true, assembly, span));
      }
      const look = kind === 'asset' ? this.bindAssetLook(decls.look, imports, span) : null;
      return freezeUnitDecl(
        kind,
        id.value,
        imports,
        declarations,
        decls.outputs,
        decls.previews,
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
