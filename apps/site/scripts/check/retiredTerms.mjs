import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { walk } from './fs.mjs';

export const retiredAuthoredContractTerms = [
  /\bminecraft-model\b/iu,
  /\bIntent Program\b/u,
  /\bintent-program(?:-v1)?\b/u,
  /\bintentProgram\b/u,
  /\bmodel-v\d+\b/iu,
  /\bsemantic candidate\b/iu,
  /\bsemantic[ _-]+(?:intent|profile|readiness)\b/iu,
  /\bauthoring[ _-]+(?:profile|invariant|readiness)\b/iu,
  /\b(?:AuthoringProfile|authoringProfile)\b/u,
  /\b(?:invalid[._-](?:intent|authoring(?:[._-](?:profile|invariant))?)|pending[._-]source)\b/iu,
  /(?:project|compiler)\/program\/(?:semantic|profile|review|design)\b/iu,
  /\breadiness\/(?:intent|authoring)\b/iu,
  /\bVisual Form Plan\b/iu,
  /project\/program\/design/iu,
  /compiler\/program\/design/iu,
  /\bAuthoredDesignProgram\b/u,
  /\bauthoredDesignProgram\b/u,
  /\bAuthoredDesign\b/u,
  /\bauthoredDesign\b/u,
  /authored\.design/iu,
  /authored-design/iu,
  /authored visual design/iu,
  /authored-visual-design/iu,
  /\bAuthoredModel(?:Source)?\b/u,
  /\bauthoredModel(?:Source)?\b/u,
  /\bauthored model source\b/iu,
  /\bauthored-model\b/iu,
  /\bexplicit-model-source\b/iu,
  /\bauthored\.model\.replace\b/iu,
  /\breplace-authored-model\b/iu,
  /(?:project|compiler)\/program\/model\b/iu,
  /\bmask-ref\b/iu,
  /\b(?:FillRectShadeLike|FillShadeDirection|FILL_SHADE_DIRECTIONS|fillShade|textureFillShade|pixelRectShade|deterministicPixelNoise|stableTextureSeed|pixelTonePalette)\b/iu,
  /\b(?:support host|body relationships|focal meaning|face host|idle mode)\b/iu,
  /\b(?:let ashfox|ashfox) derive (?:ids|pivots|uvs|texture pixels)\b/iu,
];

export const retiredAuthoredStatementSyntax = [
  /(^|\n)[ \t]*use\s*\{/u,
  /(^|\n)[ \t]*usage\s*=/u,
  // `pattern blotch` owns texel scale; reject only the retired static form.
  /(^|\n)[ \t]*scale\s*=(?!=)(?![^\n]*tx\b)/iu,
  /(^|\n)[ \t]*symmetry\s*=/u,
  /\bsampling\s*=(?!=)/iu,
  /\btranslate\s*=(?!=)/iu,
  /\brotate\s*=(?!=)/iu,
  /\bstatic\s+scale\s*=(?!=)/iu,
  /(^|\n)[ \t]*animation\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\{/u,
  /\bfn\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/iu,
  /(^|\n)[ \t]*macro\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/u,
  /(^|\n)[ \t]*call\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/u,
  /(^|\n)[ \t]*(?:class|trait|mixin)\s+[A-Za-z_$][A-Za-z0-9_$-]*/u,
  /(^|\n)[ \t]*extends\s+[A-Za-z_$][A-Za-z0-9_$-]*/u,
  /\bbox-uv\s*=(?!=)/iu,
  /\buv-offset\s*=(?!=)/iu,
  /\buv-origin\s*=(?!=)/iu,
  /(^|\n)[ \t]*uv\s*=(?!=)/iu,
  /(^|\n)[ \t]*alpha\s*=(?!=)/iu,
  // Animation `layer` blocks own joint `mask = [...]`; reject only retired mask forms.
  /(^|\n)[ \t]*mask(?:[ \t]+[A-Za-z_$][A-Za-z0-9_$-]*|[ \t]*=(?![ \t]*\[))/u,
  /(^|\n)[ \t]*shade\s*\{/iu,
  /(^|\n)[ \t]*grain\s+clustered\s*\{[^}]*\b(?:scale|density|phase)\s*=(?!=)/isu,
  /(^|\n)[ \t]*amount\s*=(?!=)/iu,
  /(^|\n)[ \t]*colors\s*=/iu,
  // PBR `material`/`chart` blocks own numeric roughness; reject only non-numeric legacy forms.
  /(^|\n)[ \t]*roughness\s*=(?!=)(?![ \t]*[0-9.])/iu,
  /(^|\n)[ \t]*continuity\s*=(?!=)/iu,
  /(^|\n)[ \t]*(?:pixel|rect)\s*\(/u,
  /\b(?:direction|cluster)\s*=(?!=)/iu,
  /(^|\n)[ \t]*(?:shadow|base|light)\s*=\s*#[0-9a-f]{6}\s*;/iu,
  /(^|\n)[ \t]*(?:annotate|assert)\b/iu,
];

export const retiredCaptureModeTerms = [
  /\b(?:createResultPng|createAnimatedGif|renderAnimatedGif|resultCaptureFile)\b/u,
  /\bkind\s*[:=]\s*['"](?:result|animation|history)['"]/iu,
  /\b(?:result|animation|history)[ _-]+capture\b/iu,
  /\bcapture[ _-]+(?:result|animation|history)\b/iu,
];

const RETIRED_CONTRACT_SCOPES = [
  'apps/site/src',
  'packages/engine-core/src',
  'packages/internal-contracts/src',
  'docs',
  'showcase',
  'library/std',
  'skills/ashfox',
];

// Release history records removed contracts; only current guidance is checked.
const RETIRED_CONTRACT_FILES = [
  'README.md',
  '.github/CONTRIBUTING.md',
  'config/development-manifest.json',
  'config/development-manifest.schema.json',
];

// Model retirement rules do not define the sprite, sound, structure, vfx, or world property grammars.
const isOtherAssetGrammar = (source) =>
  /^ashfox 1(?:\s|\/\/[^\n]*(?:\n|$))+(?:sprite|sound|structure|vfx|world)\b/u.test(
    source.trim(),
  ) ||
  (/^ashfox 1\s+module\b/u.test(source.trim()) &&
    /\bexport\s+(?:mask|material|tile|stamp|prefab|voice|seq|palette|element|emitter|recipe)\b/u.test(
      source,
    ));

const isOtherAssetGrammarFile = (file, source) =>
  isOtherAssetGrammar(source) ||
  /[/\\]language[/\\](?:structures|sprites|sounds|worlds)\.md$/u.test(file);

const stripNonModelCodeBlocks = (source) =>
  source
    .replace(/```(?:text|ashfox)?\n(ashfox 1[\s\S]*?)```/gu, (block, body) =>
      isOtherAssetGrammar(body) ? '' : block,
    )
    .replace(
      /```(?:ts|typescript|js|javascript|csharp|cs|gdscript|gd|json|sh|bash)\r?\n[\s\S]*?```/gu,
      '',
    );

const checkRetiredSourceFile = async (file, failures) => {
  const source = await readFile(file, 'utf8');
  for (const term of retiredAuthoredContractTerms) {
    if (term.test(source)) {
      failures.push(`${file}: retired authored contract term remains in source`);
    }
  }
  for (const term of retiredCaptureModeTerms) {
    if (term.test(source)) {
      failures.push(`${file}: retired capture mode term remains in source`);
    }
  }
  // These patterns describe authored DSL statements. Restrict them to
  // authored/documentation text so ordinary TypeScript/JavaScript `class`,
  // `extends`, and similar language constructs do not become false positives.
  if (!/\.(?:ashfox|md|html|json)$/u.test(file)) return;
  const modelStatements = isOtherAssetGrammarFile(file, source)
    ? ''
    : stripNonModelCodeBlocks(source);
  for (const term of retiredAuthoredStatementSyntax) {
    if (term.test(modelStatements)) {
      failures.push(`${file}: retired authored statement syntax remains in source`);
    }
  }
};

export const checkRetiredTermsInSources = async (repositoryRoot, failures) => {
  const scopedFiles = await Promise.all(
    RETIRED_CONTRACT_SCOPES.map(async (scope) =>
      (await walk(path.join(repositoryRoot, scope))).filter((file) =>
        /\.(?:ashfox|json|md|mjs|js|ts|tsx)$/u.test(file),
      ),
    ),
  );
  const files = [
    ...scopedFiles.flat(),
    ...RETIRED_CONTRACT_FILES.map((file) => path.join(repositoryRoot, file)),
  ];
  for (const file of files) {
    await checkRetiredSourceFile(file, failures);
  }
};

export const checkRetiredTermsInHtml = (file, html, failures) => {
  for (const term of retiredAuthoredContractTerms) {
    if (term.test(html)) {
      failures.push(`${file}: retired authored contract term is published`);
    }
  }
  for (const term of retiredCaptureModeTerms) {
    if (term.test(html)) {
      failures.push(`${file}: retired capture mode term is published`);
    }
  }
};
