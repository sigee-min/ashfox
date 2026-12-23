import type { SourceImport } from '../program/syntax/blockAst';
import { SourceInputError, type SourceInputDetail } from '../source/failure';
import type { RawDeclaredOutput } from '../directory/declarations';
import type { RawDeclaredPreview } from '../directory/previewDecl';
import type { AshfoxBareStmt, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { DesignCheck } from '../program/syntax/designExtract';
import type { VfxPalette, VfxRecipe } from '../../vfx/contract';

export class VfxInputError extends SourceInputError {
  constructor(detail: SourceInputDetail) {
    super(detail);
    this.name = 'VfxInputError';
  }
}

export interface VfxSourceUnit {
  readonly kind: 'vfx' | 'module';
  readonly id: string;
  readonly imports: readonly SourceImport[];
  readonly outputs: readonly RawDeclaredOutput[];
  readonly previews: readonly RawDeclaredPreview[];
  readonly params: Readonly<Record<string, AshfoxExpr>>;
  readonly designs?: Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>;
  readonly designChecks?: Readonly<Record<string, readonly DesignCheck[]>>;
  readonly palettes: Readonly<Record<string, VfxPalette>>;
  readonly paletteBlocks?: Readonly<Record<string, AshfoxNamedBlock>>;
  readonly elementBlocks: Readonly<Record<string, AshfoxNamedBlock>>;
  readonly emitterBlocks: Readonly<Record<string, AshfoxNamedBlock>>;
  readonly recipeBlocks: Readonly<Record<string, AshfoxNamedBlock>>;
  readonly textureBlocks: Readonly<Record<string, AshfoxNamedBlock>>;
  readonly entryElements: readonly AshfoxNamedBlock[];
  readonly entryEmitters: readonly AshfoxNamedBlock[];
  readonly uses: readonly (AshfoxBareStmt | AshfoxNamedBlock)[];
  readonly props: Readonly<Record<string, AshfoxExpr>>;
  readonly paletteRef: string | null;
  readonly recipe: VfxRecipe | null;
}
