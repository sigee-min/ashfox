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
    readonly drawCalls: number;
  }[];
  readonly bursts: readonly {
    readonly id: string;
    readonly particleShape: string;
    readonly blendMode: VfxBlendMode;
    readonly particleCount: number;
    readonly paletteColors: readonly string[];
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
      textureKind: el.texture.kind,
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
      drawCalls: el.drawCalls,
    })),
    bursts: compiled.particleBursts.map((burst) => ({
      id: burst.id,
      particleShape: burst.particleShape,
      blendMode: burst.blendMode,
      particleCount: burst.particleCount,
      paletteColors: burst.paletteColors,
      drawCalls: burst.drawCalls,
    })),
    flipbook: compiled.flipbookManifest,
    stats: compiled.stats,
  });
};
