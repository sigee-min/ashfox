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
    readonly dissolve?: {
      readonly mode: string;
      readonly frames: number;
      readonly columns: number;
      readonly rows: number;
    };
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
      ...(el.dissolveAtlas
        ? {
            dissolve: {
              mode: el.dissolveAtlas.mode,
              frames: el.dissolveAtlas.frameCount,
              columns: el.dissolveAtlas.columns,
              rows: el.dissolveAtlas.rows,
            },
          }
        : {}),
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
  const width = Math.min(1024, pixels.length / 4);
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
  const atlas = el.dissolveAtlas;
  const pixels = [
    el.startTime,
    el.endTime,
    el.alphaCurve.length,
    0,
    atlas?.columns ?? 1,
    atlas?.rows ?? 1,
    atlas?.frameCount ?? 1,
    el.emission.length,
  ];
  appendCurve(pixels, el.alphaCurve);
  appendCurve(pixels, el.emission);
  return packet(0, pixels);
}

export function burstEffect(burst: VfxBakedBurst, clip: CompiledVfx): EffectLayer {
  const pixels = [
    clip.loop === 'loop' ? clip.durationSeconds : 0,
    clip.durationSeconds,
    burst.paletteColors.length,
    VFX_UNIT_SCALE,
    1,
    1,
    1,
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
  });
  return { ...packet(burst.particleCount, pixels), min: burst.boundsMin, max: burst.boundsMax };
}
