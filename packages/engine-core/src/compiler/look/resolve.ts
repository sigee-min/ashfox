import { readDeclaration } from '@ashfox/internal-contracts';
import { captureSchema } from '../../project/world/presetSchema';
import { surfaceOf } from '../surface/surfaceLookup';
import type { StructureProduct } from '../structure/contract';
import type {
  LookAnchorStage,
  LookPresetId,
  LookRgb8,
  ResolvedLook,
} from '../../../../../packages/library/sdk/spec/look';
import { INSPECTION_PLANET } from '../../../../../packages/library/sdk/spec/atmo';
import { readResolvedLook } from '../../../../../packages/library/sdk/spec/lookWire';
import { deepFreeze } from '../../immutable';
import { failDecl } from '../../project/directory/declTokens';
import { defaultLookBlock, type LookBlockSpec } from '../../project/directory/lookDecl';
import type { SourceImport } from '../../project/program/syntax/blockAst';
import { addUniqueImport } from '../../project/program/syntax/blockLowering';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { readLookFields } from '../../project/program/syntax/lookFields';
import type { SourceSpan } from '../../project/source/contract';
import { SourceFailureError } from '../../project/source/failure';
import { capabilityPath, optionalDefault } from '../../project/stdlib/defaults';
import {
  readRecordModule,
  singleModuleRecords,
  type RecordEntry,
  type RecordModule,
  type RecordModuleCache,
} from '../../project/stdlib/records';
import { readProvenanceEntry } from '../../project/source/cache';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { SourceReader } from '../../project/stdlib/defaults';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { failWorld, failWorldImport, WorldInputError } from '../../project/world/failure';
import { ImportDepth } from '../directory/imports';

/** Convert a standard preset ID to its exported design name. Empty segments contribute nothing. */
const presetDesignName = (id: string): string =>
  id
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

export const presetLabel = (design: string): string =>
  design.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();

type LookDesignFail = (expected: string, actual: string, candidates?: readonly string[]) => never;
type ReadSource = (path: string) => string | undefined;
type ResolvePath = (owner: string, spec: string) => string | null;
type Rgb = readonly [number, number, number];

interface LookDesignValues {
  readonly planet: ResolvedLook['planet'];
  readonly timeline: ResolvedLook['timeline'];
  readonly hex: (name: string) => string;
  readonly rgb8: (name: string) => LookRgb8;
  readonly num: (name: string) => number;
  readonly anchorStage: LookAnchorStage;
}

const ZERO_SPAN: SourceSpan = Object.freeze({
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
});

const hexRgb8 = (hex: string): LookRgb8 => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

const rethrowLookParseError = (file: string, error: unknown): never => {
  if (error instanceof SourceFailureError && !(error instanceof WorldInputError)) {
    const d = error.diagnostics[0]!;
    if (d.location?.span) {
      const invalidDecl =
        d.code === 'design.invalid-declaration' && d.expected && d.actual !== undefined;
      return failWorld(
        file,
        d.location.span,
        invalidDecl ? d.expected.type : 'valid look module source',
        invalidDecl ? d.actual : d.message,
      );
    }
  }
  throw error;
};

const parseModule = (
  source: string,
  file: string,
  fail: LookDesignFail,
  cache?: RecordModuleCache,
) => {
  let unit;
  try {
    const cached = readProvenanceEntry<RecordModule | null, string | undefined>(
      cache,
      file,
      (prev) => prev === source,
    );
    unit = (cached.hit ? cached.value : null) ?? readRecordModule(file, source, failWorld);
  } catch (error) {
    return rethrowLookParseError(file, error);
  }
  if (unit.kind !== 'module') return fail('look module ' + file, 'not a module');
  return unit;
};

const bindImports = (
  file: string,
  unit: ReturnType<typeof parseModule>,
  sources: Map<string, string>,
  read: ReadSource,
  resolve: ResolvePath,
  visit: (file: string) => void,
): SourceImport[] => {
  const imports: SourceImport[] = [];
  const aliases = new Set<string>();
  for (const stmt of unit.statements) {
    if (stmt.kind !== 'import') continue;
    const path = resolve(file, stmt.path);
    const input = path === null ? undefined : (sources.get(path) ?? read(path));
    if (path === null || input === undefined) {
      return failWorldImport(file, stmt.pathSpan, 'workspace look module', stmt.path);
    }
    addUniqueImport(imports, aliases, { ...stmt, path }, file, failWorld);
    sources.set(path, input);
    visit(path);
  }
  return imports;
};

const evaluateLookGraph = (
  root: string,
  source: string,
  read: ReadSource,
  resolve: ResolvePath,
  fail: LookDesignFail,
  cache?: RecordModuleCache,
) => {
  const sources = new Map([[root, source]]);
  const bound = new Map<
    string,
    { statements: ReturnType<typeof parseModule>; imports: SourceImport[] }
  >();
  const depth = new ImportDepth(
    (path) => fail('acyclic look imports', `import cycle at ${path}`),
    (path, limit) => fail(`look import depth <= ${limit}`, path),
  );
  const visit = (file: string): void =>
    depth.visit(file, () => {
      const statements = parseModule(sources.get(file)!, file, fail, cache);
      bound.set(file, {
        statements,
        imports: bindImports(file, statements, sources, read, resolve, visit),
      });
    });
  visit(root);
  const units = new Map(
    Array.from(bound, ([file, { statements, imports }]) => [
      file,
      {
        imports,
        rawDesigns: Object.fromEntries(
          Array.from(statements.designs, ([name, fields]) => [name, Object.fromEntries(fields)]),
        ),
        designChecks: statements.checks,
      },
    ]),
  );
  const resolved = resolveCrossModuleDesignGraph(
    units,
    (_owner, path) => path,
    undefined,
    (file, design, check, span) =>
      failWorld(file, span, `passing design check "${design}.${check}"`, 'failed'),
  );
  const designs = new Map(
    Object.entries(resolved.get(root)!).map(([name, fields]) => [
      name,
      new Map(Object.entries(fields)),
    ]),
  );
  return {
    sources,
    designs,
    records: singleModuleRecords(root, bound.get(root)!.statements),
    paths: Object.freeze([...sources.keys()]),
  };
};

type LookGraph = ReturnType<typeof evaluateLookGraph>;

const unchanged = (graph: LookGraph, root: string, source: string, read: ReadSource): boolean => {
  for (const [path, previous] of graph.sources) {
    if (previous !== (path === root ? source : read(path))) return false;
  }
  return true;
};

function evaluatedLook(graph: LookGraph, file: string, id: string, fail: LookDesignFail) {
  const fields = graph.designs.get(id)!;
  const entries = Array.from(fields, ([key, expr]) => ({
    key,
    span: expr.span,
    value:
      key === 'anchor_stage' && expr.kind === 'string'
        ? { ...expr, kind: 'path' as const, segments: [expr.value] }
        : expr,
  }));
  const result = readLookFields(id, entries, entries[0]?.span ?? ZERO_SPAN);
  const diagnostic = result.diagnostics[0];
  if (diagnostic) {
    const key = diagnostic.actual?.replace(/^missing /, '');
    if (key && diagnostic.actual === 'missing ' + key) return fail(id + '.' + key, 'missing');
    return failWorld(
      file,
      diagnostic.span,
      diagnostic.expected?.type ?? diagnostic.message,
      diagnostic.actual ?? 'invalid look',
    );
  }
  return result.value as RecordEntry<'look_preset'>['value'];
}

const selectLookDesign = (
  graph: LookGraph,
  file: string,
  id: string,
  fail: LookDesignFail,
): LookDesignValues => {
  const presetRows = graph.records.all('look_preset');
  if (!graph.designs.has(id) && !presetRows.some((row) => row.id === id)) {
    return fail('exported look preset', id, [
      ...presetRows.map((row) => row.id),
      ...graph.designs.keys(),
    ]);
  }
  const value = graph.designs.has(id)
    ? evaluatedLook(graph, file, id, fail)
    : graph.records.get('look_preset', { file, id }).value;
  const planet = graph.records.get('planet_profile', {
    file,
    id: value.planet,
  }).value;
  const fields: Readonly<Record<string, unknown>> = value;
  const hex = (name: string) => String(fields[name]).toLowerCase();
  return {
    hex,
    rgb8: (name) => hexRgb8(hex(name)),
    num: (name) => Number(fields[name]),
    anchorStage: value.anchor_stage,
    planet: {
      radiusKm: planet.radius_km,
      atmosphereRadiusKm: planet.atmosphere_radius_km,
      rayleighPerKm: planet.rayleigh_per_km,
      rayleighHeightKm: planet.rayleigh_height_km,
      mieScatteringPerKm: planet.mie_scattering_per_km,
      mieExtinctionPerKm: planet.mie_scattering_per_km + planet.mie_absorption_per_km,
      mieHeightKm: planet.mie_height_km,
      ozoneAbsorptionPerKm: planet.ozone_absorption_per_km,
      ozonePeakKm: planet.ozone_peak_km,
      ozoneHalfWidthKm: planet.ozone_half_width_km,
      sunRgb: planet.sun_rgb,
      skyRgb: planet.sky_rgb,
      moonRgb: planet.moon_rgb,
      nightZenith: planet.night_zenith,
      nightHorizon: planet.night_horizon,
      moonElevationDeg: planet.moon_elevation_deg,
      twilightDeg: planet.twilight_deg,
      stormAttenuation: planet.storm_attenuation,
      sunRadiusRad: planet.sun_radius_rad,
      refractionRad: planet.refraction_rad,
    },
    timeline: graph.records
      .get('world_timeline', { file, id: value.timeline })
      .value.keys.map((k) => ({
        stage: k.id,
        durationS: k.duration,
        interpolation: k.interpolation,
        emission: k.emission,
        daylight: k.daylight,
        sunElevationDeg: k.elevation,
        sunAzimuthDeg: k.azimuth,
        skyColor: k.zenith,
        horizonColor: k.horizon,
        fogColor: k.fog_color,
        fogDensity: k.fog_density,
        ambientRgb: k.ambient,
        weatherTint: k.weather_tint,
        particleTint: k.particle_tint,
        sunKeyRgb: k.sun_key,
        skyBounceRgb: k.sky_bounce,
        groundBounceRgb: hexRgb8(k.ground_bounce),
        photometry: {
          sunLux: k.sun_lux,
          moonLux: k.moon_lux,
          skyCdM2: k.sky_cd_m2,
          ev100: k.ev100,
          minEv100: k.min_ev100,
          maxEv100: k.max_ev100,
        },
      })),
  };
};

/** Reuse only a fully checked closure. Selection and overrides belong to each caller. */
export const createLookDesignReader = (resolve = resolveImportPath, cache?: RecordModuleCache) => {
  const modules = new Map<string, LookGraph>();
  const graph = (
    source: string,
    modulePath: string,
    fail: LookDesignFail,
    read: ReadSource = () => undefined,
  ) => {
    let entry = modules.get(modulePath);
    if (!entry || !unchanged(entry, modulePath, source, read)) {
      entry = evaluateLookGraph(modulePath, source, read, resolve, fail, cache);
      modules.set(modulePath, entry);
    }
    return entry;
  };
  const readDesign = (
    source: string,
    modulePath: string,
    designName: string | undefined,
    fail: LookDesignFail,
    read: ReadSource = () => undefined,
  ) => {
    const entry = graph(source, modulePath, fail, read);
    if (designName === undefined) {
      const defaults = entry.records.all('look_preset').filter((row) => row.value.implicit);
      if (defaults.length !== 1) {
        return fail('one implicit look preset', String(defaults.length));
      }
      designName = defaults[0]!.id;
    }
    return {
      ...selectLookDesign(entry, modulePath, designName, fail),
      designName,
      paths: entry.paths,
    };
  };
  return Object.freeze(Object.assign(readDesign, { resolve, graph }));
};

const lookReader = ({ packages }: SourceReader) =>
  createLookDesignReader(
    packages ? (owner, spec) => resolveWorkspaceImport(packages, owner, spec) : resolveImportPath,
  );

const designTriple = (design: LookDesignValues, prefix: string): Rgb => [
  design.num(`${prefix}_r`),
  design.num(`${prefix}_g`),
  design.num(`${prefix}_b`),
];

const buildResolvedLook = (
  preset: string,
  design: LookDesignValues,
  spec: LookBlockSpec,
): ResolvedLook => ({
  preset,
  planet: design.planet,
  timeline: design.timeline,
  sky: {
    zenithRgb: design.rgb8('zenith'),
    horizonRgb: design.rgb8('horizon'),
    haloRgb: design.rgb8('sun_halo'),
    horizonGlow: design.num('horizon_glow'),
    alpenglow: design.num('alpenglow'),
    mieHalo: design.num('mie_halo'),
  },
  sun: {
    keyRgb: designTriple(design, 'sun_key'),
    elevationDeg: spec.sunElevationDeg ?? design.num('sun_elevation'),
    azimuthDeg: spec.sunAzimuthDeg ?? design.num('sun_azimuth'),
  },
  bounce: {
    skyRgb: designTriple(design, 'sky_bounce'),
    groundRgb: design.rgb8('ground_bounce'),
    ambientRgb: designTriple(design, 'ambient'),
  },
  fog: {
    color: spec.fogColor ?? design.hex('fog_color'),
    density: spec.fogDensity ?? design.num('fog_density'),
    heightFalloff: spec.fogHeightFalloff ?? design.num('fog_height_falloff'),
  },
  clouds: (() => {
    const base = spec.clouds ?? {
      altitude: design.num('cloud_altitude'),
      coverage: design.num('cloud_coverage'),
    };
    const density = base.density ?? design.num('cloud_density');
    const contrast = base.contrast ?? design.num('cloud_contrast');
    return {
      altitude: base.altitude,
      coverage: base.coverage,
      ...(density !== 1 ? { density } : {}),
      ...(contrast !== 1 ? { contrast } : {}),
    };
  })(),
  ...(spec.valleyMist ? { valleyMist: spec.valleyMist } : {}),
  ...(() => {
    const weather = spec.weather ?? {
      rain: design.num('weather_rain'),
      wetness: design.num('weather_wetness'),
      puddleLevel: design.num('weather_puddle_level'),
      rippleRate: design.num('weather_ripple_rate'),
    };
    const active =
      spec.weather !== undefined ||
      weather.rain > 0 ||
      weather.wetness > 0 ||
      weather.puddleLevel > 0 ||
      weather.rippleRate > 0;
    return active ? { weather } : {};
  })(),
  exposureEv: design.num('exposure_ev'),
  grade: {
    saturation: design.num('grade_saturation'),
    shadowFade: design.num('grade_shadow_fade'),
    highlightFade: design.num('grade_highlight_fade'),
    contrast: design.num('grade_contrast'),
  },
  blockLightRgb: design.rgb8('block_light'),
  nightEmissiveGain: design.num('night_emissive_gain'),
  anchorStage: design.anchorStage,
});

/** A neutral inspection light for assets with neither a look declaration nor a provider. */
const inspectionLight: ResolvedLook = deepFreeze(
  readResolvedLook({
    preset: 'inspection',
    planet: INSPECTION_PLANET,
    timeline: [
      {
        stage: 'inspection',
        durationS: 1,
        interpolation: 'hold',
        daylight: true,
        emission: 0,
        weatherTint: [1, 1, 1],
        particleTint: [1, 1, 1],
        sunElevationDeg: 48,
        sunAzimuthDeg: 210,
        skyColor: '#3560a3',
        horizonColor: '#d8e2ec',
        fogColor: '#d8e2ec',
        fogDensity: 0.00013,
        ambientRgb: [0.88, 0.91, 0.96],
        sunKeyRgb: [1, 1.01, 1.04],
        skyBounceRgb: [0.36, 0.4, 0.46],
        groundBounceRgb: [125, 128, 120],
        photometry: {
          sunLux: 100000,
          moonLux: 0,
          skyCdM2: 5500,
          ev100: 13.5,
          minEv100: 8,
          maxEv100: 16,
        },
      },
    ],
    sky: {
      zenithRgb: [53, 96, 163],
      horizonRgb: [216, 226, 236],
      haloRgb: [255, 255, 255],
      horizonGlow: 0.08,
      alpenglow: 0.04,
      mieHalo: 0.36,
    },
    sun: { keyRgb: [1, 1.01, 1.04], elevationDeg: 48, azimuthDeg: 210 },
    bounce: {
      skyRgb: [0.36, 0.4, 0.46],
      groundRgb: [125, 128, 120],
      ambientRgb: [0.88, 0.91, 0.96],
    },
    fog: { color: '#d8e2ec', density: 0.00013, heightFalloff: 0.01 },
    clouds: { altitude: 220, coverage: 0.44, density: 1.15, contrast: 1.25 },
    exposureEv: 0,
    grade: { saturation: 1.1, shadowFade: 0.1, highlightFade: 0, contrast: 1.3 },
    blockLightRgb: [255, 194, 122],
    nightEmissiveGain: 1.1,
    anchorStage: 'inspection',
  }),
);

export const resolveAssetLook = (...args: Parameters<typeof resolveLook>) => {
  const [spec, file, read] = args;
  if (typeof spec === 'string' || spec.preset.kind !== 'default' || spec.preset.id !== undefined)
    return resolveLook(...args);
  if (!optionalDefault(read.packages ?? [], 'look', file))
    return { look: inspectionLight, paths: [] };
  // An implicit provider supplies the light. Only an authored look requests world grading.
  const { look, paths } = resolveLook(...args);
  return { look: { ...look, preset: inspectionLight.preset }, paths };
};

/** Resolves a source LookBlockSpec or bare preset id into a closed ResolvedLook. */
export const resolveLook = (
  specOrPreset: LookBlockSpec | LookPresetId,
  entryPath: string,
  readSource: SourceReader,
  readLookDesign = lookReader(readSource),
): { readonly look: ResolvedLook; readonly paths: readonly string[] } => {
  const spec: LookBlockSpec =
    typeof specOrPreset === 'string'
      ? { preset: { kind: 'default', id: specOrPreset }, span: ZERO_SPAN }
      : specOrPreset;
  const ref = spec.preset;
  const specifier =
    ref.kind === 'default' ? capabilityPath(readSource, 'look', entryPath) : ref.path;
  const modulePath =
    ref.kind === 'default' ? specifier : readLookDesign.resolve(entryPath, specifier);
  const source = modulePath === null ? undefined : readSource(modulePath);
  if (modulePath === null || source === undefined) {
    return failWorldImport(entryPath, spec.span, 'workspace look module', specifier);
  }
  const fail: LookDesignFail = (expected, actual, candidates) =>
    failWorld(entryPath, spec.span, expected, actual, candidates);
  const designName =
    ref.kind === 'design'
      ? ref.design
      : ref.id === undefined
        ? undefined
        : presetDesignName(ref.id);
  if (
    ref.kind === 'default' &&
    ref.id !== undefined &&
    designName !== undefined &&
    presetLabel(designName) !== ref.id
  ) {
    fail('look preset', ref.id);
  }
  const design = readLookDesign(source, modulePath, designName, fail, readSource);
  const ev = design.num('exposure_ev');
  if (!Number.isFinite(ev) || ev < -126 || ev > 127) {
    fail('exposure_ev in [-126, 127]', String(ev));
  }
  const preset =
    ref.kind === 'default' ? presetLabel(design.designName) : `${ref.alias}.${ref.design}`;
  return {
    look: readResolvedLook(buildResolvedLook(preset, design, spec)),
    paths: design.paths,
  };
};

const readCapture = (graph: LookGraph, file: string) => {
  const candidates = [...graph.designs.values()].filter((design) =>
    Object.keys(captureSchema.fields).some((key) => design.has(key)),
  );
  if (candidates.length > 1)
    return failWorld(file, ZERO_SPAN, 'one capture design', String(candidates.length));
  const [fields] = candidates;
  if (!fields) return;
  const entries = Array.from(fields, ([key, value]) => ({ key, value, span: value.span }));
  const result = readDeclaration(
    captureSchema,
    { entries, span: entries[0]?.span ?? ZERO_SPAN },
    { schemas: {}, imports: new Set() },
  );
  const error = result.diagnostics[0];
  if (error)
    return failWorld(
      file,
      error.span,
      error.expected?.type ?? error.message,
      error.actual ?? 'invalid capture',
    );
  return result.value as Record<keyof typeof captureSchema.fields, string>;
};

export const resolveCapture = (
  file: string,
  read: SourceReader,
  subject?: { spec: LookBlockSpec; structure: StructureProduct },
) => {
  const reader = lookReader(read);
  const provider = optionalDefault(read.packages ?? [], 'look', file);
  const source = provider && read(provider);
  const graph =
    provider && source !== undefined
      ? reader.graph(
          source,
          provider,
          (expected, actual, candidates) =>
            failWorld(file, ZERO_SPAN, expected, actual, candidates),
          read,
        )
      : undefined;
  const preset = graph && provider ? readCapture(graph, provider) : undefined;
  const spec = subject?.spec ?? preset?.vfx ?? defaultLookBlock(ZERO_SPAN);
  const primary = resolveAssetLook(spec, file, read, reader);
  if (!subject || !preset)
    return { ...primary, capture: { twilight: primary.look, stage: undefined } };
  const twilight = resolveLook(preset.twilight, file, read, reader);
  const surface = (id: string) => surfaceOf(subject.structure, id);
  return {
    look: primary.look,
    paths: [...primary.paths, ...twilight.paths],
    capture: {
      twilight: twilight.look,
      stage: {
        twilightTint: preset.twilight_tint,
        ground: surface(
          subject.structure.grid.auditProfile === 'tree' ? preset.tree_ground : preset.ground,
        ),
        soil: surface(preset.soil),
        stone: surface(preset.stone),
        apron: surface(preset.apron),
        verge: surface(preset.verge),
      },
    },
  };
};

/** Share standard designs within one source snapshot, keeping authored overrides separate. */
export const createPresetLookResolver = (entryPath: string, readSource: SourceReader) => {
  const reader = lookReader(readSource);
  const presets = new Map<LookPresetId, ResolvedLook>();
  return (id: LookPresetId): ResolvedLook => {
    const cached = presets.get(id);
    if (cached) return cached;
    try {
      const look = deepFreeze(resolveLook(id, entryPath, readSource, reader).look);
      presets.set(id, look);
      return look;
    } catch (error) {
      if (error instanceof SourceFailureError && error.diagnostics[0]?.file === entryPath) {
        failDecl(entryPath, `Invalid look "${id}": ${error.message}`);
      }
      throw error;
    }
  };
};
