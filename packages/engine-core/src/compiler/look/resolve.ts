import { failDecl } from '../../project/directory/declTokens';
import { SourceFailureError } from '../../project/source/failure';
import { standardSpecifier } from '../../project/stdlib/defaults';
import {
  type LookPresetId,
  type ResolvedLook,
} from '../../../../../packages/library/sdk/spec/look';
import { readResolvedLook } from '../../../../../packages/library/sdk/spec/lookWire';
import { deepFreeze } from '../../immutable';
import type { LookBlockSpec } from '../../project/directory/lookDecl';
import { presetLabel } from '../presetDesignName';
import type { SourceSpan } from '../../project/source/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';

import { presetDesignName } from '../presetDesignName';
import { createLookDesignReader, type LookDesignValues } from './design';

type Rgb = readonly [number, number, number];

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
  anchorStage: design.anchorStage,
});

const ZERO_SPAN: SourceSpan = Object.freeze({
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
});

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
  readLookDesign = createLookDesignReader(),
): { readonly look: ResolvedLook; readonly paths: readonly string[] } => {
  const spec: LookBlockSpec =
    typeof specOrPreset === 'string'
      ? {
          preset: {
            kind: 'std',
            id: specOrPreset,
          },
          span: ZERO_SPAN,
        }
      : specOrPreset;
  const ref = spec.preset;
  const specifier = ref.kind === 'std' ? standardSpecifier(readSource, 'look') : ref.path;
  const modulePath = readLookDesign.resolve(entryPath, specifier);
  const source = modulePath === null ? undefined : readSource(modulePath);
  if (modulePath === null || source === undefined) {
    return failWorldImport(entryPath, spec.span, 'workspace look module', specifier);
  }
  const fail = (expected: string, actual: string, candidates?: readonly string[]): never =>
    failWorld(entryPath, spec.span, expected, actual, candidates);
  const designName =
    ref.kind === 'design'
      ? ref.design
      : ref.id === undefined
        ? undefined
        : presetDesignName(ref.id);
  if (
    ref.kind === 'std' &&
    ref.id !== undefined &&
    designName !== undefined &&
    presetLabel(designName) !== ref.id
  )
    fail('look preset', ref.id);
  const design = readLookDesign(source, modulePath, designName, fail, readSource);
  const preset = ref.kind === 'std' ? presetLabel(design.designName) : `${ref.alias}.${ref.design}`;
  return {
    look: readResolvedLook(buildResolvedLook(preset, design, spec)),
    paths: design.paths,
  };
};

/** Share standard designs within one source snapshot, keeping authored overrides separate. */
export const createPresetLookResolver = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
) => {
  const reader = createLookDesignReader();
  const presets = new Map<LookPresetId, ResolvedLook>();
  return (id: LookPresetId): ResolvedLook => {
    const cached = presets.get(id);
    if (cached) return cached;
    try {
      const look = deepFreeze(resolveLook(id, entryPath, readSource, reader).look);
      presets.set(id, look);
      return look;
    } catch (error) {
      if (error instanceof SourceFailureError && error.diagnostics[0]?.file === entryPath)
        failDecl(entryPath, `Invalid look "${id}": ${error.message}`);
      throw error;
    }
  };
};
