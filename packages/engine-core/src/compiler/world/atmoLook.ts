import { round2 } from '@ashfox/internal-contracts';
import {
  LOOK_PRESET_IDS,
  type LookAnchorStage,
  type LookPresetId,
  type ResolvedLook,
} from '../../../../../library/sdk/spec/look';
import { readResolvedLook } from '../../../../../library/sdk/spec/lookWire';
import { WORLD_TIME_STAGES } from '../../../../../library/sdk/spec/worldManifest';
import type { LookBlockSpec } from '../../project/directory/lookDecl';
import { assertClosedChoice } from '../../project/program/syntax/blockLowering';
import type { SourceSpan } from '../../project/source/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import {
  WORLD_LOOK_STD_MODULE,
  resolveImportPath,
  virtualLibraryLogicalPath,
} from '../../project/stdlib/resolve';
import type { WorldTimeStageSpec } from './contract';
import { readLookDesign, type LookDesignValues } from './lookDesign';

type Rgb = readonly [number, number, number];
type TimeStage = WorldTimeStageSpec['stage'];

/** `golden_hour` -> `GoldenHour`: the std presets design a bare preset id names. */
const stdLookDesignName = (id: string): string =>
  id
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

const readAnchorStage = (design: LookDesignValues, fail: (e: string, a: string) => never) => {
  const stage = design.text('anchor_stage');
  return (WORLD_TIME_STAGES as readonly string[]).includes(stage)
    ? (stage as LookAnchorStage)
    : fail(`anchor_stage in ${WORLD_TIME_STAGES.join(', ')}`, stage);
};

const designTriple = (design: LookDesignValues, prefix: string): Rgb => [
  design.num(`${prefix}_r`),
  design.num(`${prefix}_g`),
  design.num(`${prefix}_b`),
];

/** Applies a source's look overrides to an evaluated preset design. */
const buildResolvedLook = (
  preset: string,
  design: LookDesignValues,
  spec: LookBlockSpec,
  anchorStage: LookAnchorStage,
): ResolvedLook => ({
  preset,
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
    warmMix: design.num('fog_warm_mix'),
    heightFalloff: design.num('fog_height_falloff'),
  },
  clouds: spec.clouds ?? {
    altitude: design.num('cloud_altitude'),
    coverage: design.num('cloud_coverage'),
  },
  ...(spec.valleyMist ? { valleyMist: spec.valleyMist } : {}),
  exposureEv: design.num('exposure_ev'),
  grade: {
    warmRgb: design.rgb8('grade_warm'),
    coolRgb: design.rgb8('grade_cool'),
    contrast: design.num('grade_contrast'),
    saturation: design.num('grade_saturation'),
  },
  bloom: { threshold: design.num('bloom_threshold'), intensity: design.num('bloom_intensity') },
  blockLightRgb: design.rgb8('block_light'),
  nightEmissiveGain: design.num('night_emissive_gain'),
  anchorStage,
});

const ZERO_SPAN: SourceSpan = Object.freeze({
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
});

/** Workspace path of the module a look preset resolves from (null when unresolvable). */
const lookModulePath = (spec: LookBlockSpec, entryPath: string): string | null =>
  spec.preset.kind === 'std'
    ? virtualLibraryLogicalPath(WORLD_LOOK_STD_MODULE)
    : resolveImportPath(entryPath, spec.preset.path);

/**
 * Resolves a source `LookBlockSpec` or bare std preset id into a closed `ResolvedLook`
 * (and the module it came from): its preset design (from `std/core/look/presets`, or an
 * imported `alias.Design`) plus any authored overrides. The single look resolver for
 * worlds, structures, models and callers with no source block.
 */
export const resolveLook = (
  specOrPreset: LookBlockSpec | LookPresetId,
  entryPath: string,
  readSource: (path: string) => string | undefined,
): { readonly look: ResolvedLook; readonly modulePath: string } => {
  const spec: LookBlockSpec =
    typeof specOrPreset === 'string'
      ? {
          preset: {
            kind: 'std',
            id: assertClosedChoice(
              specOrPreset,
              LOOK_PRESET_IDS,
              entryPath,
              ZERO_SPAN,
              'look preset',
              failWorld,
            ),
          },
          span: ZERO_SPAN,
        }
      : specOrPreset;
  const ref = spec.preset;
  const modulePath = lookModulePath(spec, entryPath);
  const specifier = ref.kind === 'std' ? WORLD_LOOK_STD_MODULE : ref.path;
  const source = modulePath === null ? undefined : readSource(modulePath);
  if (modulePath === null || source === undefined) {
    return failWorldImport(entryPath, spec.span, 'workspace look module', specifier);
  }
  const fail = (expected: string, actual: string): never =>
    failWorld(entryPath, spec.span, expected, actual);
  const designName = ref.kind === 'std' ? stdLookDesignName(ref.id) : ref.design;
  const design = readLookDesign(source, modulePath, designName, fail);
  const preset = ref.kind === 'std' ? ref.id : `${ref.alias}.${ref.design}`;
  return {
    look: readResolvedLook(buildResolvedLook(preset, design, spec, readAnchorStage(design, fail))),
    modulePath,
  };
};

const byteHex = (v: number): string =>
  Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, '0');
const rgbHex = (rgb: Rgb): string => `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;
const wrapDeg = (deg: number): number => round2(((deg % 360) + 360) % 360);
const roundDensity = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Canonical diurnal cycle: each stage's own sun, sky, fog and ambient. A world's look replaces
 * its anchor stage; the other stages are offset from these by the authored sun and fog.
 */
const CANONICAL_STAGES: readonly WorldTimeStageSpec[] = [
  {
    stage: 'dawn',
    sunElevationDeg: 10,
    sunAzimuthDeg: 95,
    skyColor: '#6f87b2',
    horizonColor: '#f2b88a',
    fogColor: '#dfb89c',
    fogDensity: 0.0024,
    ambientRgb: [0.68, 0.62, 0.72],
  },
  {
    stage: 'noon',
    sunElevationDeg: 52,
    sunAzimuthDeg: 210,
    skyColor: '#4880ca',
    horizonColor: '#cfe4f7',
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  {
    stage: 'golden_hour',
    sunElevationDeg: 22,
    sunAzimuthDeg: 235,
    skyColor: '#485c8c',
    horizonColor: '#ffc280',
    fogColor: '#e8c49e',
    fogDensity: 0.0022,
    ambientRgb: [0.82, 0.72, 0.62],
  },
  {
    stage: 'night',
    sunElevationDeg: -14,
    sunAzimuthDeg: 315,
    skyColor: '#12182b',
    horizonColor: '#243052',
    fogColor: '#1d2642',
    fogDensity: 0.0028,
    ambientRgb: [0.24, 0.3, 0.46],
  },
];

/** The anchor stage a look describes: its sun, sky, fog and ambient. */
const lookStage = (stage: TimeStage, look: ResolvedLook): WorldTimeStageSpec => ({
  stage,
  sunElevationDeg: look.sun.elevationDeg,
  sunAzimuthDeg: wrapDeg(look.sun.azimuthDeg),
  skyColor: rgbHex(look.sky.zenithRgb),
  horizonColor: rgbHex(look.sky.horizonRgb),
  fogColor: look.fog.color,
  fogDensity: look.fog.density,
  ambientRgb: look.bounce.ambientRgb,
});

/**
 * Urban non-anchor atmospheric perspective defaults: crisp daytime sky-haze and deep-indigo
 * city-glow night horizon so distant coarse LOD towers soften cleanly into aerial scatter.
 */
const URBAN_STAGE_OVERRIDES: Readonly<
  Partial<
    Record<
      TimeStage,
      Pick<
        WorldTimeStageSpec,
        'skyColor' | 'horizonColor' | 'fogColor' | 'fogDensity' | 'ambientRgb'
      >
    >
  >
> = {
  noon: {
    skyColor: '#4c84cc',
    horizonColor: '#c4daf0',
    fogColor: '#bed3e8',
    fogDensity: 0.0022,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  night: {
    skyColor: '#0e1428',
    horizonColor: '#262f59',
    fogColor: '#1d2547',
    fogDensity: 0.0034,
    ambientRgb: [0.26, 0.31, 0.5],
  },
};

/**
 * Derives the runtime time stages from the resolved look: the look's anchor stage carries the
 * look's sun, fog and sky; the other canonical stages keep their elevation and look, rotated by
 * the look's sun azimuth and scaled by its fog density relative to the canonical anchor stage.
 */
export const deriveTimeStages = (
  look: ResolvedLook,
  urban = false,
): readonly WorldTimeStageSpec[] => {
  const anchor = CANONICAL_STAGES.find((s) => s.stage === look.anchorStage)!;
  const azDelta = look.sun.azimuthDeg - anchor.sunAzimuthDeg;
  const fogScale = look.fog.density / anchor.fogDensity;
  return CANONICAL_STAGES.map((s) => {
    if (s.stage === look.anchorStage) return lookStage(s.stage, look);
    const base = {
      ...s,
      sunAzimuthDeg: wrapDeg(s.sunAzimuthDeg + azDelta),
      fogDensity: roundDensity(s.fogDensity * fogScale),
    };
    const urbanLook = urban ? URBAN_STAGE_OVERRIDES[s.stage] : undefined;
    if (!urbanLook) return base;
    return {
      ...base,
      skyColor: urbanLook.skyColor,
      horizonColor: urbanLook.horizonColor,
      fogColor: urbanLook.fogColor,
      fogDensity: Math.max(base.fogDensity, urbanLook.fogDensity),
      ambientRgb: urbanLook.ambientRgb,
    };
  });
};
