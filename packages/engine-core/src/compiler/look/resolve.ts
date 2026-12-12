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
import { readLookDesign, type LookDesignValues } from './design';

type Rgb = readonly [number, number, number];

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
