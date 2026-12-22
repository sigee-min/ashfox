type DiscoveryTarget = 'three' | 'godot' | 'unity';
type DiscoveryMajor<T extends DiscoveryTarget> = T extends 'three'
  ? 'v185'
  : T extends 'godot'
    ? 'v4'
    : 'v6';

/** Canonical Phase 2 producer descriptors in frame execution order (A, B, C). */
const PRODUCER_DESCRIPTORS = Object.freeze([
  Object.freeze({
    id: 'voxelGi',
    threeEntry: 'index.ts',
    threeImports: Object.freeze(['createThreeVoxelGiPass']),
    threeExportOnly: Object.freeze([]),
    godotClass: 'AshfoxVoxelGi',
    unityClass: 'AshfoxVoxelGi',
  }),
  Object.freeze({
    id: 'sunVisibility',
    threeEntry: 'index.ts',
    threeImports: Object.freeze(['SunVisibilityPass', 'registerWorldSunVisibilityPass']),
    threeExportOnly: Object.freeze(['getWorldSunVisibilityPass']),
    godotClass: null,
    unityClass: null,
  }),
  Object.freeze({
    id: 'depthSurface',
    threeEntry: 'index.ts',
    threeImports: Object.freeze(['ThreeWaterSnapshotPool']),
    threeExportOnly: Object.freeze([]),
    godotClass: 'AshfoxDepthSurface',
    unityClass: 'AshfoxDepthSurface',
  }),
] as const);

type ProducerDescriptor = (typeof PRODUCER_DESCRIPTORS)[number];
type LookPhase2ProducerModule = ProducerDescriptor['id'];

const CORE_EXTENSIONS: Readonly<Record<DiscoveryTarget, readonly string[]>> = Object.freeze({
  three: Object.freeze(['.ts']),
  godot: Object.freeze(['.gd']),
  unity: Object.freeze(['.cs']),
});

const SHADER_EXTENSIONS: Readonly<Record<DiscoveryTarget, readonly string[]>> = Object.freeze({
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
  readonly descriptor: ProducerDescriptor;
  readonly specs: readonly DiscoveredModuleFile[];
  readonly core: readonly DiscoveredModuleFile[];
  readonly shaders: readonly DiscoveredModuleFile[];
}

interface LookPhase2Inventory<T extends DiscoveryTarget = DiscoveryTarget> {
  readonly target: T;
  readonly major: DiscoveryMajor<T>;
  readonly ids: readonly LookPhase2ProducerModule[];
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
  target: DiscoveryTarget,
  descriptor: ProducerDescriptor,
  core: readonly DiscoveredModuleFile[],
  shaders: readonly DiscoveredModuleFile[],
): void => {
  const { id } = descriptor;
  if (core.length === 0 && shaders.length > 0) {
    throw new Error(
      `Partial Phase 2 producer "${id}": shaders present without ${target}/core/${id}/`,
    );
  }
  if (core.length === 0) return;
  if (target === 'three') {
    const entry = core.find((file) => file.relativePath === descriptor.threeEntry);
    if (!entry) {
      throw new Error(
        `Partial Phase 2 producer "${id}": missing required entry three/core/${id}/${descriptor.threeEntry}`,
      );
    }
    for (const sym of [...descriptor.threeImports, ...descriptor.threeExportOnly]) {
      if (!hasThreeExport(entry.content, sym)) {
        throw new Error(`Missing required Phase 2 producer binding "${sym}" in "${entry.key}"`);
      }
    }
    return;
  }
  const [checkClass, className] =
    target === 'godot'
      ? [hasGodotClass, descriptor.godotClass]
      : [hasUnityClass, descriptor.unityClass];
  if (className === null) return;
  if (!core.some((file) => checkClass(file.content, className))) {
    throw new Error(
      `Missing required Phase 2 producer class "${className}" in ${target}/core/${id}/`,
    );
  }
};

/** Discovers and validates all present Phase 2 producer tracks from one canonical inventory. */
export const discoverLookPhase2Inventory = <T extends DiscoveryTarget>(
  target: T,
  major: DiscoveryMajor<T>,
  library?: Readonly<Record<string, string | undefined>>,
): LookPhase2Inventory<T> => {
  const map = readLibraryMap(library);
  const keys = Object.keys(map);
  const ids: LookPhase2ProducerModule[] = [];
  const producers: DiscoveredProducer[] = [];
  for (const descriptor of PRODUCER_DESCRIPTORS) {
    if (
      (target === 'godot' && descriptor.godotClass === null) ||
      (target === 'unity' && descriptor.unityClass === null)
    ) {
      continue;
    }
    const { id } = descriptor;
    const specs = collectUnderPrefix(map, keys, id, `spec/${id}/`, ['.ts'], true);
    const core = collectUnderPrefix(
      map,
      keys,
      id,
      `${target}/core/${id}/`,
      CORE_EXTENSIONS[target],
      target === 'three',
    );
    const shaders = collectUnderPrefix(
      map,
      keys,
      id,
      `${target}/adapters/${major}/shaders/${id}/`,
      SHADER_EXTENSIONS[target],
      false,
    );
    validateProducer(target, descriptor, core, shaders);
    if (core.length === 0) continue;
    ids.push(id);
    producers.push(Object.freeze({ module: id, descriptor, specs, core, shaders }));
  }
  return Object.freeze({
    target,
    major,
    ids: Object.freeze(ids),
    producers: Object.freeze(producers),
  });
};

/** Renders the Three.js producer registry from the canonical inventory (module or inline). */
export const renderThreeProducerRegistry = (
  inventory: LookPhase2Inventory<'three'>,
  options: { readonly mode: 'module' | 'inline' },
): string => {
  const { ids } = inventory;
  const imports: string[] =
    options.mode === 'module'
      ? [
          `import type { Phase2ProducerFactoryContext, Phase2ProducerRuntime } from './frameBindings';`,
        ]
      : [];
  const initLines: string[] = [];
  const disposeLines: string[] = [];
  const fields: string[] = ['ids: LOOK_PHASE2_PRODUCER_IDS'];
  let usesCtx = false;
  for (const descriptor of PRODUCER_DESCRIPTORS) {
    if (!ids.includes(descriptor.id)) {
      fields.push(`${descriptor.id}: undefined`);
      continue;
    }
    if (options.mode === 'module') {
      imports.push(`import { ${descriptor.threeImports.join(', ')} } from '../${descriptor.id}';`);
    }
    if (descriptor.id === 'voxelGi') {
      const [createPass] = descriptor.threeImports;
      usesCtx = true;
      initLines.push(
        `  const makeVoxelGi = (tier: Phase2ProducerFactoryContext['tier']) => {`,
        `    if (!ctx.renderer || tier === 'mobile') return undefined;`,
        `    const pass = ${createPass}(ctx.renderer, tier);`,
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
    } else if (descriptor.id === 'sunVisibility') {
      const [PassCtor, registerPass] = descriptor.threeImports;
      usesCtx = true;
      initLines.push(
        `  const makeSunVisibility = (tier: Phase2ProducerFactoryContext['tier']) => {`,
        `    const pass = new ${PassCtor}(tier);`,
        `    pass.attachToGroup(ctx.root);`,
        `    ${registerPass}(ctx.root, pass);`,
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
    } else if (descriptor.id === 'depthSurface') {
      const [PoolCtor] = descriptor.threeImports;
      initLines.push(`  const depthSurface = new ${PoolCtor}();`);
      disposeLines.push(`      depthSurface.dispose();`);
      fields.push('depthSurface');
    }
  }
  const exportKw = options.mode === 'module' ? 'export ' : '';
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
  const voxelGi = inventory.producers.find((p) => p.descriptor.id === 'voxelGi')?.descriptor;
  const createLines = voxelGi?.godotClass
    ? [`\tif tier != "mobile":`, `\t\tout["${voxelGi.id}"] = ${voxelGi.godotClass}.new(tier)`]
    : [];
  return [
    `const ASHFOX_P2_PRODUCERS := ${JSON.stringify(inventory.ids)}`,
    `static func ashfox_create_phase2_producers(tier: String) -> Dictionary:`,
    `\tvar out: Dictionary = {}`,
    ...createLines,
    `\treturn out`,
  ].join('\n');
};

/** Renders Unity 6 producer registration metadata from the canonical inventory. */
export const renderUnityProducerRegistry = (inventory: LookPhase2Inventory<'unity'>): string =>
  inventory.ids.length === 0
    ? 'Array.Empty<string>()'
    : `new string[] { ${inventory.ids.map((id) => JSON.stringify(id)).join(', ')} }`;
