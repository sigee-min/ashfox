import { alignQuatHemisphere, normalizeQuat, IDENTITY_QUAT } from '../animation/quat';
import { isFragment } from './flipbook';
import { keyLayout, checkKeyBytes } from './texBudget';
import type { EffectLayer } from '../../../library/sdk/spec/vfx';
import { srgbFromHex, toLinear } from '../textures/colorSpace';
import {
  VFX_UNIT_SCALE,
  type VfxBakedBurst,
  type CompiledVfxElement,
  type VfxParticleTrack,
} from './contract';
import { hexToOklch, type OklchColor } from '../textures/oklch';
import {
  VFX_KIND,
  VFX_SCHEMA_VERSION,
  type CompiledVfx,
  type VfxBlendMode,
  type VfxFlipbookManifest,
  type VfxRuntimeStats,
} from './contract';

interface VfxRuntimePaletteRole {
  readonly hex: string;
  readonly oklch: OklchColor;
}

export interface VfxRuntimeSpec {
  readonly schema: typeof VFX_SCHEMA_VERSION;
  readonly kind: typeof VFX_KIND;
  readonly name: string;
  readonly durationSeconds: number;
  readonly markStartSeconds: number;
  readonly fps: number;
  readonly loop: 'once' | 'loop';
  readonly palette: {
    readonly name: string;
    readonly core: VfxRuntimePaletteRole;
    readonly mid: VfxRuntimePaletteRole;
    readonly edge: VfxRuntimePaletteRole;
    readonly smoke: VfxRuntimePaletteRole;
  };
  readonly elements: readonly {
    readonly id: string;
    readonly startTime: number;
    readonly endTime: number;
    readonly blendMode: VfxBlendMode;
    readonly primitiveKind: string;
    readonly textureKind: string;
    readonly colorHex: string;
    readonly effect: EffectLayer;
    readonly drawCalls: number;
  }[];
  readonly bursts: readonly {
    readonly id: string;
    readonly particleShape: string;
    readonly blendMode: VfxBlendMode;
    readonly particleCount: number;
    readonly paletteColors: readonly string[];
    readonly effect: EffectLayer;
    readonly drawCalls: number;
  }[];
  readonly flipbook: VfxFlipbookManifest;
  readonly stats: VfxRuntimeStats;
}

/** Emit an engine-native `.vfx.json` structured runtime spec from a compiled VFX asset. */
export const emitVfxRuntimeSpec = (compiled: CompiledVfx): VfxRuntimeSpec => {
  const roleEntry = (hex: string): VfxRuntimePaletteRole => ({
    hex,
    oklch: hexToOklch(hex),
  });
  return Object.freeze({
    schema: compiled.schema,
    kind: compiled.kind,
    name: compiled.name,
    durationSeconds: compiled.durationSeconds,
    markStartSeconds: compiled.elements.reduce(
      (end, el) => (el.mesh.kind === 'flash' ? Math.max(end, el.endTime) : end),
      0,
    ),
    fps: compiled.fps,
    loop: compiled.loop,
    palette: {
      name: compiled.palette.name,
      core: roleEntry(compiled.palette.core),
      mid: roleEntry(compiled.palette.mid),
      edge: roleEntry(compiled.palette.edge),
      smoke: roleEntry(compiled.palette.smoke),
    },
    elements: compiled.elements.map((el) => ({
      id: el.id,
      startTime: el.startTime,
      endTime: el.endTime,
      blendMode: el.blendMode,
      primitiveKind: el.mesh.kind,
      textureKind: el.texture.name,
      colorHex: el.colorHex,
      effect: elementEffect(el),
      drawCalls: el.drawCalls,
    })),
    bursts: compiled.particleBursts.map((burst) => ({
      id: burst.id,
      particleShape: burst.particleShape,
      blendMode: burst.blendMode,
      particleCount: burst.particleCount,
      paletteColors: burst.paletteColors,
      effect: burstEffect(burst, compiled),
      drawCalls: burst.drawCalls,
    })),
    flipbook: compiled.flipbookManifest,
    stats: compiled.stats,
  });
};

function packet(count: number, pixels: number[]): EffectLayer {
  const { width, bytes } = keyLayout(pixels.length / 4);
  checkKeyBytes(bytes);
  while (pixels.length % (4 * width)) pixels.push(0);
  return { count, width, pixels };
}

function appendCurve(pixels: number[], curve: CompiledVfxElement['alphaCurve']) {
  curve.forEach((a, i) =>
    pixels.push(
      a.t,
      a.value,
      ['linear', 'ease_in', 'ease_out', 'ease_in_out', 'snap'].indexOf(
        a.easing ?? curve[i - 1]?.easing ?? 'linear',
      ),
      0,
    ),
  );
}

export function elementEffect(el: CompiledVfxElement): EffectLayer {
  const d = el.dissolve;
  const modes = {
    voronoi: 1,
    simplex: 2,
    directional_wipe: 3,
    radial_noise: 4,
  };
  const pixels = [
    el.startTime,
    el.endTime,
    el.alphaCurve.length,
    0,
    d ? modes[d.mode] : 0,
    el.mesh.kind === 'flash' ? 1 : 0,
    d ? Math.min(0.4, Math.max(0.02, d.edgeWidth)) : 0,
    el.emission.length,
  ];
  appendCurve(pixels, el.alphaCurve);
  appendCurve(pixels, el.emission);
  if (d) {
    const angle = ((d.directionDeg ?? 0) * Math.PI) / 180;
    const seed = (d.seed ?? 1337) >>> 0;
    pixels.push(
      ...toLinear(srgbFromHex(d.edgeHex)),
      seed & 65535,
      Math.cos(angle),
      Math.sin(angle),
      seed >>> 16,
      0,
    );
  }
  const layer = packet(0, pixels);
  return el.wave ? { ...layer, wave: [el.wave[0] * VFX_UNIT_SCALE, el.wave[1]] } : layer;
}

export function burstEffect(burst: VfxBakedBurst, clip: CompiledVfx): EffectLayer {
  const pixels = [
    clip.loop === 'loop' ? clip.durationSeconds : 0,
    clip.durationSeconds,
    burst.paletteColors.length,
    VFX_UNIT_SCALE,
    0,
    burst.particleShape === 'puff' ? 1 : 0,
    isFragment(burst.particleShape) ? -1 : 0,
    burst.emission.length,
  ];
  for (const hex of burst.paletteColors) pixels.push(...toLinear(srgbFromHex(hex)), 1);
  appendCurve(pixels, burst.emission);
  const base = pixels.length;
  for (const tr of burst.tracks)
    pixels.push(0, 0, 0, tr.birthTime, tr.deathTime, tr.spinVelocity, 0, 0);
  const append = (keys: VfxParticleTrack['position']) => {
    const first = pixels.length / 4;
    keys.times.forEach((t, i) => pixels.push(...keys.values[i]!, t));
    return first;
  };
  burst.tracks.forEach((tr, i) => {
    const offset = base + 8 * i;
    pixels[offset] = append(tr.position);
    pixels[offset + 1] = append(tr.scale);
    pixels[offset + 2] = pixels.length / 4;
    if (isFragment(burst.particleShape)) {
      if (!tr.rotation) throw new RangeError('Missing fragment rotation');
      const { times, values } = tr.rotation;
      let previous = IDENTITY_QUAT;
      times.forEach((t, j) => {
        const q = values[j]!;
        const norm = Math.hypot(...q);
        if (!(norm > 1e-8 && Number.isFinite(norm)))
          throw new RangeError('Invalid fragment rotation');
        previous = alignQuatHemisphere(previous, normalizeQuat(q));
        pixels.push(...previous, t, 0, 0, 0);
      });
      pixels[offset + 6] = pixels.length / 4;
    }
  });
  return { ...packet(burst.particleCount, pixels), min: burst.boundsMin, max: burst.boundsMax };
}
