import { assertClosedKeys } from '@ashfox/internal-contracts';
import { deepFreeze } from '../immutable';
import {
  DEFAULT_VFX_SCALE_CURVE,
  VFX_KIND,
  VFX_SCHEMA_VERSION,
  type CompiledVfx,
  type CompiledVfxElement,
  type VfxBakedBurst,
  type VfxElementSpec,
  type VfxEmitterSpec,
  type VfxLifeStop,
  type VfxPalette,
  type VfxRecipe,
  type VfxRuntimeStats,
} from './contract';
import { cardOutline, isFragment, planVfxFlipbook } from './flipbook';
import { resolvePaletteHex } from './oklch';
import { emissionStops } from './particleCurves';
import { simulateVoxelBurst } from './particles';
import { buildVfxPrimitive } from './primitives';
import { preflightVfxBudget, checkKeyBytes, keyLayout } from './texBudget';
import { synthesizeVfxTexture } from './textures';

const RECIPE_KEYS = new Set([
  'schema',
  'kind',
  'name',
  'durationSeconds',
  'fps',
  'loop',
  'palette',
  'elements',
  'emitters',
]);
const PALETTE_KEYS = new Set(['name', 'core', 'mid', 'edge', 'smoke']);
const ELEMENT_KEYS = new Set([
  'id',
  'startTime',
  'endTime',
  'blendMode',
  'emissive',
  'emissiveOverLife',
  'primitive',
  'texture',
  'dissolve',
  'colorRole',
  'position',
  'rotationDeg',
  'spinDeg',
  'scaleCurve',
  'alphaCurve',
]);
const EMITTER_KEYS = new Set([
  'id',
  'startTime',
  'endTime',
  'seed',
  'count',
  'shape',
  'shapeParams',
  'particle',
  'frameSize',
  'secondary',
  'texture',
  'speedMin',
  'speedMax',
  'lifeMin',
  'lifeMax',
  'gravity',
  'drag',
  'turbulence',
  'vortex',
  'ground',
  'sizeOverLife',
  'colorOverLife',
  'velocityStretch',
  'spinSpeedDeg',
  'blendMode',
  'emissive',
  'emissiveOverLife',
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const assertClosedVfxKeys = (
  obj: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
): void =>
  assertClosedKeys(obj, allowed, (key) => {
    throw new Error(`Unknown key "${key}" in VFX contract at ${path}.`);
  });

const validateHexField = (obj: Record<string, unknown>, role: keyof VfxPalette): string => {
  const val = obj[role];
  if (typeof val !== 'string' || !/^#[0-9a-f]{6}$/i.test(val)) {
    throw new RangeError(`VFX palette.${role} must be an opaque 6-digit #rrggbb hex color.`);
  }
  return val;
};

const validatePalette = (palette: unknown): VfxPalette => {
  if (!isRecord(palette)) throw new TypeError('VFX palette must be an object.');
  assertClosedVfxKeys(palette, PALETTE_KEYS, 'palette');
  const name =
    typeof palette.name === 'string' && palette.name.length > 0 ? palette.name : 'custom';
  return {
    name,
    core: validateHexField(palette, 'core'),
    mid: validateHexField(palette, 'mid'),
    edge: validateHexField(palette, 'edge'),
    smoke: validateHexField(palette, 'smoke'),
  };
};

const isElementArray = (value: unknown): value is readonly VfxElementSpec[] => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const el = value[i];
    if (!isRecord(el)) throw new TypeError(`VFX elements[${i}] must be an object.`);
    assertClosedVfxKeys(el, ELEMENT_KEYS, `elements[${i}]`);
  }
  return true;
};

const isEmitterArray = (value: unknown): value is readonly VfxRecipe['emitters'][number][] => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const em = value[i];
    if (!isRecord(em)) throw new TypeError(`VFX emitters[${i}] must be an object.`);
    assertClosedVfxKeys(em, EMITTER_KEYS, `emitters[${i}]`);
    if (em.secondary !== undefined) {
      const child = em.secondary;
      if (!isRecord(child)) throw new TypeError('Expected secondary burst');
      assertClosedVfxKeys(child, new Set(['trigger', 'count']), 'secondary');
      if (
        !(child.trigger === 'death' || (child.trigger === 'collision' && em.ground)) ||
        typeof child.count !== 'number' ||
        !Number.isInteger(child.count) ||
        child.count < 1 ||
        child.count > 8 ||
        !isFragment(em.particle as VfxEmitterSpec['particle'])
      )
        throw new RangeError('Expected 1..8 secondary fragments on death or ground collision');
    }
  }
  return true;
};

/**
 * Emitter births must fall inside the clip, and a looping life must not outlast the clip, so the
 * part wrapped over the seam ends by the time the same particle is born again. Returns the first
 * violation (pointer + expectation + actual) so the directory compiler reports it as a diagnostic.
 */
export const findVfxEmitterTimingIssue = (
  emitters: readonly Pick<VfxEmitterSpec, 'startTime' | 'endTime' | 'lifeMin' | 'lifeMax'>[],
  duration: number,
  loop: VfxRecipe['loop'],
):
  | {
      readonly pointer: string;
      readonly expected: string;
      readonly actual: string;
    }
  | undefined => {
  for (let i = 0; i < emitters.length; i += 1) {
    const em = emitters[i]!;
    if (!(em.startTime >= 0 && em.startTime <= em.endTime && em.endTime <= duration)) {
      return {
        pointer: `emitters[${i}].at`,
        expected: `an emission window start..end within 0..${duration}`,
        actual: `${em.startTime}..${em.endTime}`,
      };
    }
    if (!(em.lifeMin > 0 && em.lifeMin <= em.lifeMax && Number.isFinite(em.lifeMax)))
      return {
        pointer: `emitters[${i}].life`,
        expected: 'ordered positive lifetimes',
        actual: `${em.lifeMin}..${em.lifeMax}`,
      };
    if (loop === 'loop' && !(em.lifeMax <= duration)) {
      return {
        pointer: `emitters[${i}].life`,
        expected: `a max life no longer than the looping clip (${duration}s)`,
        actual: String(em.lifeMax),
      };
    }
  }
  return undefined;
};

/** Closed reader/validator for an `ashfox 1` VFX recipe; rejects unknown keys. */
const readVfxRecipe = (input: unknown): VfxRecipe => {
  if (!isRecord(input)) throw new TypeError('VFX recipe must be an object.');
  assertClosedVfxKeys(input, RECIPE_KEYS, 'recipe');
  if (input.schema !== VFX_SCHEMA_VERSION) {
    throw new RangeError(`VFX schema must be "${VFX_SCHEMA_VERSION}".`);
  }
  if (input.kind !== VFX_KIND) {
    throw new RangeError(`VFX kind must be "${VFX_KIND}".`);
  }
  if (typeof input.name !== 'string' || input.name.length === 0) {
    throw new TypeError('VFX name must be a non-empty string.');
  }
  if (typeof input.durationSeconds !== 'number' || input.durationSeconds <= 0) {
    throw new RangeError('VFX durationSeconds must be positive.');
  }
  if (typeof input.fps !== 'number' || input.fps <= 0) {
    throw new RangeError('VFX fps must be positive.');
  }
  if (input.loop !== 'once' && input.loop !== 'loop') {
    throw new RangeError('VFX loop must be "once" or "loop".');
  }
  const palette = validatePalette(input.palette);
  if (!isElementArray(input.elements) || !isEmitterArray(input.emitters)) {
    throw new TypeError('VFX elements and emitters must be arrays.');
  }
  if (input.loop === 'loop' && input.emitters.some((em) => em.secondary))
    throw new RangeError('Secondary bursts require a one-shot effect');
  const timing = findVfxEmitterTimingIssue(input.emitters, input.durationSeconds, input.loop);
  if (timing) {
    throw new RangeError(`VFX ${timing.pointer} must be ${timing.expected}, got ${timing.actual}.`);
  }
  const recipe: VfxRecipe = {
    schema: VFX_SCHEMA_VERSION,
    kind: VFX_KIND,
    name: input.name,
    durationSeconds: input.durationSeconds,
    fps: input.fps,
    loop: input.loop,
    palette,
    elements: structuredClone(input.elements),
    emitters: structuredClone(input.emitters),
  };
  return deepFreeze(recipe);
};

const DEFAULT_ALPHA_CURVE: readonly VfxLifeStop<number>[] = Object.freeze([
  { t: 0, value: 1 },
  { t: 1, value: 0 },
]);

const compileElement = (el: VfxElementSpec, palette: VfxPalette): CompiledVfxElement => {
  if (!(
    el.startTime >= 0 &&
    Math.fround(el.startTime) < Math.fround(el.endTime) &&
    Number.isFinite(Math.fround(el.endTime))
  ))
    throw new RangeError('Expected an ordered element lifetime.');
  const ring = el.primitive.kind === 'ring' ? el.primitive : undefined;
  if (ring?.refraction !== undefined && !(ring.refraction > 0 && ring.refraction <= 8))
    throw new RangeError('Ring refraction must be positive and at most eight screen pixels');
  const mesh = buildVfxPrimitive(el.primitive);
  const texture = synthesizeVfxTexture(el.texture, palette);
  return Object.freeze({
    id: el.id,
    emission: emissionStops(el),
    ...(ring?.refraction ? { wave: [ring.outerRadius, ring.refraction] as const } : {}),
    startTime: el.startTime,
    endTime: el.endTime,
    blendMode: el.blendMode,
    mesh,
    texture,
    ...(el.dissolve
      ? {
          dissolve: {
            ...el.dissolve,
            edgeHex: resolvePaletteHex(palette, el.dissolve.edgeGlowRole),
          },
        }
      : {}),
    colorHex: resolvePaletteHex(palette, el.colorRole),
    ...(el.texture.tintRole ? { tintHex: palette[el.texture.tintRole] } : {}),
    ...(el.position ? { position: el.position } : {}),
    ...(el.rotationDeg ? { rotationDeg: el.rotationDeg } : {}),
    ...(el.spinDeg !== undefined ? { spinDeg: el.spinDeg } : {}),
    scaleCurve: el.scaleCurve.length > 0 ? el.scaleCurve : DEFAULT_VFX_SCALE_CURVE,
    alphaCurve: el.alphaCurve ?? DEFAULT_ALPHA_CURVE,
    drawCalls: 1,
  });
};

const computeStats = (
  elements: readonly CompiledVfxElement[],
  bursts: readonly VfxBakedBurst[],
): VfxRuntimeStats => {
  let drawCalls = 0;
  let triangles = 0;
  let textureBytes = 0;
  let meshBytes = 0;
  let animBytes = 0;
  let particleCount = 0;
  for (const el of elements) {
    drawCalls += el.drawCalls;
    triangles += el.mesh.triangleCount;
    meshBytes += el.mesh.vertexCount * 20 + el.mesh.triangleCount * 6;
    textureBytes += el.texture.rgba.byteLength;
    animBytes += keyLayout(
      2 + el.alphaCurve.length + el.emission.length + (el.dissolve ? 2 : 0),
    ).bytes;
  }
  for (const burst of bursts) {
    drawCalls += burst.drawCalls;
    textureBytes += burst.atlas.rgba.byteLength;
    particleCount += burst.particleCount;
    const solid = isFragment(burst.particleShape);
    const vertices = solid ? 24 : cardOutline(burst.particleShape).length;
    const tris = solid ? 12 : vertices - 2;
    triangles += tris * burst.particleCount;
    meshBytes += vertices * 20 + tris * 6;
    let texels = 2 + burst.paletteColors.length + burst.emission.length + 2 * burst.particleCount;
    for (const tr of burst.tracks)
      texels +=
        tr.position.times.length + 2 * (tr.rotation?.times.length ?? 0) + tr.scale.times.length;
    animBytes += keyLayout(texels).bytes;
  }
  checkKeyBytes(animBytes);
  return Object.freeze({
    drawCalls,
    triangles,
    estimatedGlbBytes: 512 + meshBytes + textureBytes + animBytes,
    particleCount,
    textureBytes,
  });
};

/** Deterministically compile a closed `VfxRecipe` into triple-delivery `CompiledVfx` IR. */
export const compileVfxRecipe = (recipeInput: VfxRecipe): CompiledVfx => {
  const recipe = readVfxRecipe(recipeInput);
  preflightVfxBudget(recipe);
  const elements = Object.freeze(recipe.elements.map((el) => compileElement(el, recipe.palette)));
  const particleBursts = Object.freeze(
    recipe.emitters.map((em) => simulateVoxelBurst(em, recipe.palette, recipe)),
  );
  const stats = computeStats(elements, particleBursts);
  return Object.freeze({
    schema: recipe.schema,
    kind: recipe.kind,
    name: recipe.name,
    durationSeconds: recipe.durationSeconds,
    fps: recipe.fps,
    loop: recipe.loop,
    palette: recipe.palette,
    elements,
    particleBursts,
    stats,
    flipbookManifest: planVfxFlipbook(recipe.durationSeconds, recipe.fps),
  });
};
