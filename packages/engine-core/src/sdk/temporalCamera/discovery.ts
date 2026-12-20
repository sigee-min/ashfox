import type { SdkMajor, SdkTarget } from '../contract';

/** Canonical Phase 2 producer tracks in frame execution order (A, B, C). */
const LOOK_PHASE2_PRODUCER_MODULES = Object.freeze([
  'voxelGi',
  'sunVisibility',
  'depthSurface',
] as const);

type LookPhase2ProducerModule = (typeof LOOK_PHASE2_PRODUCER_MODULES)[number];

interface ProducerContract {
  readonly threeEntry: string;
  readonly threeRequiredExports: readonly string[];
  readonly godotClass: string;
  readonly unityNamespace: string;
  readonly unityClass: string;
}

const PRODUCER_CONTRACTS: Readonly<Record<LookPhase2ProducerModule, ProducerContract>> =
  Object.freeze({
    voxelGi: Object.freeze({
      threeEntry: 'index.ts',
      threeRequiredExports: Object.freeze(['createThreeVoxelGiPass']),
      godotClass: 'AshfoxVoxelGi',
      unityNamespace: 'Ashfox.Sdk.VoxelGi',
      unityClass: 'AshfoxVoxelGi',
    }),
    sunVisibility: Object.freeze({
      threeEntry: 'index.ts',
      threeRequiredExports: Object.freeze([
        'SunVisibilityPass',
        'registerWorldSunVisibilityPass',
        'getWorldSunVisibilityPass',
      ]),
      godotClass: 'AshfoxSunVisibility',
      unityNamespace: 'Ashfox.Sdk.SunVisibility',
      unityClass: 'SunVisibilityMath',
    }),
    depthSurface: Object.freeze({
      threeEntry: 'index.ts',
      threeRequiredExports: Object.freeze(['ThreeWaterSnapshotPool']),
      godotClass: 'AshfoxDepthSurface',
      unityNamespace: 'Ashfox.Sdk.DepthSurface',
      unityClass: 'AshfoxDepthSurface',
    }),
  });

const CORE_EXTENSIONS: Readonly<Record<SdkTarget, readonly string[]>> = Object.freeze({
  three: Object.freeze(['.ts']),
  godot: Object.freeze(['.gd']),
  unity: Object.freeze(['.cs']),
});

const SHADER_EXTENSIONS: Readonly<Record<SdkTarget, readonly string[]>> = Object.freeze({
  three: Object.freeze(['.glsl']),
  godot: Object.freeze(['.gdshader', '.gdshaderinc', '.glsl']),
  unity: Object.freeze(['.shader', '.hlsl']),
});

interface DiscoveredModuleFile {
  readonly module: LookPhase2ProducerModule;
  readonly key: string;
  readonly relativePath: string;
  readonly content: string;
}

interface DiscoveredProducer {
  readonly module: LookPhase2ProducerModule;
  readonly specs: readonly DiscoveredModuleFile[];
  readonly core: readonly DiscoveredModuleFile[];
  readonly shaders: readonly DiscoveredModuleFile[];
}

interface LookPhase2Inventory<T extends SdkTarget = SdkTarget> {
  readonly target: T;
  readonly major: SdkMajor<T>;
  readonly producers: readonly DiscoveredProducer[];
}

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sortIndexLast = (a: string, b: string): number => {
  const aIdx = a.endsWith('/index.ts') || a === 'index.ts';
  const bIdx = b.endsWith('/index.ts') || b === 'index.ts';
  if (aIdx !== bIdx) return aIdx ? 1 : -1;
  return compareKeys(a, b);
};

const readLibraryMap = (
  override?: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> => {
  const map =
    override ??
    (typeof ASHFOX_SDK_LIBRARY !== 'undefined'
      ? ASHFOX_SDK_LIBRARY
      : globalThis.ASHFOX_SDK_LIBRARY);
  if (!map || typeof map !== 'object') {
    throw new Error(
      'Missing ASHFOX_SDK_LIBRARY bundle: build with ASHFOX_SDK_LIBRARY define or load tsRegister.',
    );
  }
  return map;
};

const matchesExt = (key: string, extensions: readonly string[]): boolean =>
  extensions.some((ext) => key.endsWith(ext));

const normalizeSymbol = (module: LookPhase2ProducerModule, relativePath: string): string => {
  const stem = relativePath.replace(/\.[^.]+$/u, '').replace(/[^A-Za-z0-9]+/gu, '_');
  return `${module}_${stem}`;
};

const stripCodeCommentsAndStrings = (source: string, isGd: boolean): string => {
  const re = isGd
    ? /#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/gu
    : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/gu;
  return source.replace(re, (match) => match.replace(/[^\n]/gu, ' '));
};

const hasThreeExport = (source: string, symbol: string): boolean => {
  const code = stripCodeCommentsAndStrings(source, false);
  const direct = new RegExp(
    `\\bexport\\s+(?:declare\\s+)?(?:const|let|var|async\\s+function|function|abstract\\s+class|class)\\s+${symbol}\\b`,
    'u',
  );
  if (direct.test(code)) return true;
  for (const match of code.matchAll(/\bexport\s*\{([^}]*)\}/gu)) {
    for (const part of match[1]!.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/u, '');
      if (!cleaned) continue;
      const pieces = cleaned.split(/\s+as\s+/u);
      if (pieces[pieces.length - 1]!.trim() === symbol) return true;
    }
  }
  return false;
};

const hasGodotClass = (source: string, className: string): boolean => {
  const code = stripCodeCommentsAndStrings(source, true);
  return new RegExp(`^\\s*class_name\\s+${className}\\b`, 'mu').test(code);
};

const hasUnityClass = (source: string, className: string): boolean => {
  const code = stripCodeCommentsAndStrings(source, false);
  return new RegExp(`\\b(?:class|struct)\\s+${className}\\b`, 'u').test(code);
};

const collectUnderPrefix = (
  map: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
  module: LookPhase2ProducerModule,
  prefix: string,
  extensions: readonly string[],
  indexLast: boolean,
): readonly DiscoveredModuleFile[] => {
  const found: DiscoveredModuleFile[] = [];
  const seen = new Set<string>();
  const matched = keys.filter((key) => key.startsWith(prefix));
  matched.sort(indexLast ? sortIndexLast : compareKeys);
  for (const key of matched) {
    if (!matchesExt(key, extensions)) {
      throw new Error(
        `Unexpected Phase 2 producer file "${key}" (expected ${extensions.join(', ')})`,
      );
    }
    const content = map[key];
    if (typeof content !== 'string') {
      throw new Error(`Missing SDK library file "${key}" in ASHFOX_SDK_LIBRARY.`);
    }
    if (content.trim().length === 0) {
      throw new Error(`Empty Phase 2 producer module "${key}"`);
    }
    const relativePath = key.slice(prefix.length);
    const sym = normalizeSymbol(module, relativePath);
    if (seen.has(sym)) {
      throw new Error(`Duplicate Phase 2 producer binding "${sym}" for "${key}"`);
    }
    seen.add(sym);
    found.push(Object.freeze({ module, key, relativePath, content }));
  }
  return Object.freeze(found);
};

const validateProducer = (
  target: SdkTarget,
  module: LookPhase2ProducerModule,
  core: readonly DiscoveredModuleFile[],
  shaders: readonly DiscoveredModuleFile[],
): void => {
  if (core.length === 0 && shaders.length > 0) {
    throw new Error(
      `Partial Phase 2 producer "${module}": shaders present without ${target}/core/${module}/`,
    );
  }
  if (core.length === 0) return;
  const contract = PRODUCER_CONTRACTS[module];
  if (target === 'three') {
    const entry = core.find((file) => file.relativePath === contract.threeEntry);
    if (!entry) {
      throw new Error(
        `Partial Phase 2 producer "${module}": missing required entry three/core/${module}/${contract.threeEntry}`,
      );
    }
    for (const sym of contract.threeRequiredExports) {
      if (!hasThreeExport(entry.content, sym)) {
        throw new Error(`Missing required Phase 2 producer binding "${sym}" in "${entry.key}"`);
      }
    }
    return;
  }
  if (target === 'godot') {
    if (!core.some((file) => hasGodotClass(file.content, contract.godotClass))) {
      throw new Error(
        `Missing required Phase 2 producer class "${contract.godotClass}" in godot/core/${module}/`,
      );
    }
    return;
  }
  if (!core.some((file) => hasUnityClass(file.content, contract.unityClass))) {
    throw new Error(
      `Missing required Phase 2 producer class "${contract.unityClass}" in unity/core/${module}/`,
    );
  }
};

/** Discovers and validates all present Phase 2 producer tracks from one canonical inventory. */
export const discoverLookPhase2Inventory = <T extends SdkTarget>(
  target: T,
  major: SdkMajor<T>,
  library?: Readonly<Record<string, string | undefined>>,
): LookPhase2Inventory<T> => {
  const map = readLibraryMap(library);
  const keys = Object.keys(map);
  const producers: DiscoveredProducer[] = [];
  for (const module of LOOK_PHASE2_PRODUCER_MODULES) {
    const specs = collectUnderPrefix(map, keys, module, `spec/${module}/`, ['.ts'], true);
    const core = collectUnderPrefix(
      map,
      keys,
      module,
      `${target}/core/${module}/`,
      CORE_EXTENSIONS[target],
      target === 'three',
    );
    const shaders = collectUnderPrefix(
      map,
      keys,
      module,
      `${target}/adapters/${major}/shaders/${module}/`,
      SHADER_EXTENSIONS[target],
      false,
    );
    validateProducer(target, module, core, shaders);
    if (core.length === 0) continue;
    producers.push(Object.freeze({ module, specs, core, shaders }));
  }
  return Object.freeze({ target, major, producers: Object.freeze(producers) });
};

/** Renders the Three.js producer registry from the canonical inventory (module or inline). */
export const renderThreeProducerRegistry = (
  inventory: LookPhase2Inventory<'three'>,
  options: { readonly mode: 'module' | 'inline' },
): string => {
  const ids = inventory.producers.map((p) => p.module);
  const has = (m: LookPhase2ProducerModule): boolean => ids.includes(m);
  const imports: string[] = [];
  if (options.mode === 'module') {
    imports.push(
      `import type { Phase2ProducerFactoryContext, Phase2ProducerRuntime } from './frameBindings';`,
    );
    if (has('voxelGi')) imports.push(`import { createThreeVoxelGiPass } from '../voxelGi';`);
    if (has('sunVisibility')) {
      imports.push(
        `import { SunVisibilityPass, registerWorldSunVisibilityPass } from '../sunVisibility';`,
      );
    }
    if (has('depthSurface')) {
      imports.push(`import { ThreeWaterSnapshotPool } from '../depthSurface';`);
    }
  }
  const initLines: string[] = [];
  const disposeLines: string[] = [];
  const fields: string[] = ['ids: LOOK_PHASE2_PRODUCER_IDS'];
  if (has('voxelGi')) {
    initLines.push(
      `  const makeVoxelGi = (tier: Phase2ProducerFactoryContext['tier']) => {`,
      `    if (!ctx.renderer || tier === 'mobile') return undefined;`,
      `    const pass = createThreeVoxelGiPass(ctx.renderer, tier);`,
      `    pass.warmup();`,
      `    ctx.registerVoxelGi?.(pass);`,
      `    return pass;`,
      `  };`,
      `  let activeVoxelGi = makeVoxelGi(ctx.tier);`,
    );
    disposeLines.push(
      `      if (activeVoxelGi) {`,
      `        ctx.clearVoxelGi?.(activeVoxelGi);`,
      `        activeVoxelGi.dispose();`,
      `        activeVoxelGi = undefined;`,
      `      }`,
    );
    fields.push(
      `get voxelGi() {\n      return activeVoxelGi;\n    }`,
      [
        `replaceVoxelGi(tier: Phase2ProducerFactoryContext['tier']) {`,
        `      if (activeVoxelGi) {`,
        `        ctx.clearVoxelGi?.(activeVoxelGi);`,
        `        activeVoxelGi.dispose();`,
        `      }`,
        `      activeVoxelGi = makeVoxelGi(tier);`,
        `      return activeVoxelGi;`,
        `    }`,
      ].join('\n'),
    );
  } else {
    fields.push('voxelGi: undefined');
  }
  if (has('sunVisibility')) {
    initLines.push(
      `  const makeSunVisibility = (tier: Phase2ProducerFactoryContext['tier']) => {`,
      `    const pass = new SunVisibilityPass(tier);`,
      `    pass.attachToGroup(ctx.root);`,
      `    registerWorldSunVisibilityPass(ctx.root, pass);`,
      `    return pass;`,
      `  };`,
      `  let activeSunVisibility = makeSunVisibility(ctx.tier);`,
    );
    disposeLines.push(`      activeSunVisibility.dispose();`);
    fields.push(
      `get sunVisibility() {\n      return activeSunVisibility;\n    }`,
      [
        `replaceSunVisibility(tier: Phase2ProducerFactoryContext['tier']) {`,
        `      activeSunVisibility.dispose();`,
        `      activeSunVisibility = makeSunVisibility(tier);`,
        `      return activeSunVisibility;`,
        `    }`,
      ].join('\n'),
    );
  } else {
    fields.push('sunVisibility: undefined');
  }
  if (has('depthSurface')) {
    initLines.push(`  const depthSurface = new ThreeWaterSnapshotPool();`);
    disposeLines.push(`      depthSurface.dispose();`);
    fields.push('depthSurface');
  } else {
    fields.push('depthSurface: undefined');
  }
  const exportKw = options.mode === 'module' ? 'export ' : '';
  const usesCtx = has('voxelGi') || has('sunVisibility');
  const signature = usesCtx
    ? `${exportKw}function createPhase2Producers(ctx: Phase2ProducerFactoryContext): Phase2ProducerRuntime {`
    : `${exportKw}const createPhase2Producers: (\n  ctx: Phase2ProducerFactoryContext,\n) => Phase2ProducerRuntime = () => {`;
  const header =
    options.mode === 'module'
      ? `// Generated by scripts/quality/sdkParityBindings.js — do not hand-edit.\n${imports.join('\n')}\n\n`
      : '';
  const inlineIds = `[${ids.map((id) => `'${id}'`).join(', ')}]`;
  const idsLine = `const LOOK_PHASE2_PRODUCER_IDS: readonly string[] = Object.freeze(${inlineIds});`;
  const idsDecl =
    idsLine.length <= 100
      ? idsLine
      : [
          `const LOOK_PHASE2_PRODUCER_IDS: readonly string[] = Object.freeze([`,
          ...ids.map((id) => `  '${id}',`),
          `]);`,
        ].join('\n');
  const body = [
    `/** Canonical build-time inventory of present Phase 2 producers. */`,
    idsDecl,
    ``,
    `/** Creates runtime instances for every registered Phase 2 producer. */`,
    signature,
    ...initLines,
    `  let disposed = false;`,
    `  return {`,
    `    ${fields.join(',\n    ')},`,
    `    dispose(): void {`,
    `      if (disposed) return;`,
    `      disposed = true;`,
    ...disposeLines,
    `    },`,
    `  };`,
    usesCtx ? `}` : `};`,
    ``,
  ].join('\n');
  return header + body;
};

/** Renders Godot 4 producer registration constants from the canonical inventory. */
export const renderGodotProducerRegistry = (inventory: LookPhase2Inventory<'godot'>): string => {
  const ids = inventory.producers.map((p) => p.module);
  const createLines = ids.includes('voxelGi')
    ? [`\tif tier != "mobile":`, `\t\tout["voxelGi"] = AshfoxVoxelGi.new(tier)`]
    : [];
  return [
    `const ASHFOX_P2_PRODUCERS := ${JSON.stringify(ids)}`,
    `static func ashfox_create_phase2_producers(tier: String) -> Dictionary:`,
    `\tvar out: Dictionary = {}`,
    ...createLines,
    `\treturn out`,
  ].join('\n');
};

/** Renders Unity 6 producer registration metadata from the canonical inventory. */
export const renderUnityProducerRegistry = (inventory: LookPhase2Inventory<'unity'>): string => {
  const ids = inventory.producers.map((p) => p.module);
  if (ids.length === 0) return 'Array.Empty<string>()';
  return `new string[] { ${ids.map((id) => JSON.stringify(id)).join(', ')} }`;
};
