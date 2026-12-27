import { SLASH_ARC, VFX_PRIMITIVES } from '../../../library/sdk/language/vfx';
import type { Vec3 } from '../model/identity';

export const VFX_SCHEMA_VERSION = 'ashfox 1' as const;
export const VFX_KIND = 'vfx' as const;
/** Authored VFX distances, sizes and speeds are in pixels; 16 px = 1 block / glTF metre. */
export const VFX_UNIT_SCALE = 1 / 16;

export type VfxBlendMode = import('../../../library/sdk/spec/vfx').VfxRuntimeBlendMode;
export type VfxLoopMode = 'once' | 'loop';
export type VfxPaletteRole = 'core' | 'mid' | 'edge' | 'smoke';

export interface VfxPalette {
  readonly name: string;
  readonly core: string;
  readonly mid: string;
  readonly edge: string;
  readonly smoke: string;
}

/** A constant, a read of `u`, `v`, an earlier step or a palette role, or `[op, ...operands]`. */
export type VfxSampleExpr = number | string | readonly [string, ...VfxSampleExpr[]];

export interface VfxSampleProgram {
  /** Evaluated in order for every texel. */
  readonly steps: readonly (readonly [string, VfxSampleExpr])[];
  readonly color: VfxSampleExpr;
  readonly alpha: VfxSampleExpr;
}

export interface VfxTextureSpec {
  /** The pack's record name, delivered as a label; no compiler decision reads it. */
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly blendMode: VfxBlendMode;
  readonly tintRole?: VfxPaletteRole;
  readonly program: VfxSampleProgram;
}

export interface VfxTextureBuffer {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  /** Straight (non-premultiplied) alpha for every blend mode; see `encodeVfxCoverageAlpha`. */
  readonly rgba: Uint8Array;
  readonly alphaMode: 'soft';
  readonly blendMode: VfxBlendMode;
  readonly extras: {
    readonly ashfoxBlendMode: VfxBlendMode;
    readonly ashfoxUnlit: true;
  };
}

export type VfxDissolveMode = 'voronoi' | 'simplex' | 'directional_wipe' | 'radial_noise';

export interface VfxDissolveSpec {
  readonly mode: VfxDissolveMode;
  readonly edgeWidth: number;
  readonly edgeGlowRole: VfxPaletteRole;
  readonly seed?: number;
  readonly directionDeg?: number;
}

export { SLASH_ARC };
export type VfxPrimitiveKind = (typeof VFX_PRIMITIVES)[number];

export interface VfxSlashArcSpec {
  readonly kind: typeof SLASH_ARC;
  readonly innerRadius: number;
  readonly outerRadius: number;
  readonly thetaStartDeg: number;
  readonly thetaEndDeg: number;
  readonly segments?: number;
  readonly tipTaper?: number;
  readonly pitchTwistDeg?: number;
  readonly crossed?: boolean;
}

export interface VfxRibbonSpec {
  readonly kind: 'ribbon';
  readonly points: readonly Vec3[];
  readonly segmentsPerSpan?: number;
  readonly widthStart: number;
  readonly widthEnd: number;
  readonly profile: 'crossed' | 'tube';
}

export interface VfxRingSpec {
  readonly kind: 'ring';
  readonly innerRadius: number;
  readonly outerRadius: number;
  readonly segments?: number;
  readonly refraction?: number;
  readonly bevelHeight?: number;
  readonly rippleAmp?: number;
  readonly rippleFreq?: number;
}

export interface VfxBeamSpec {
  readonly kind: 'beam';
  readonly start: Vec3;
  readonly end: Vec3;
  readonly width: number;
  readonly style: 'column' | 'lightning';
  readonly segments?: number;
  readonly jaggedAmp?: number;
  readonly forks?: number;
  readonly forkDepth?: number;
  readonly seed?: number;
}

export interface VfxDomeSpec {
  readonly kind: 'dome';
  readonly shape: 'hemisphere' | 'sphere' | 'cone' | 'torus';
  readonly radius: number;
  readonly innerRadius?: number;
  readonly height?: number;
  readonly subdiv: 1 | 2;
}

export type VfxPrimitiveSpec =
  | { readonly kind: 'flash'; readonly radius: number }
  | VfxSlashArcSpec
  | VfxRibbonSpec
  | VfxRingSpec
  | VfxBeamSpec
  | VfxDomeSpec;

export interface VfxPrimitiveMesh {
  readonly kind: VfxPrimitiveKind;
  readonly positions: Float64Array;
  readonly normals: Float32Array;
  readonly uvs: Float64Array;
  readonly indices: Uint32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
}

export type VfxParticleShape = 'voxel_cube' | 'chip' | 'shard' | 'puff' | 'cross_card';
export type VfxEmitterShape = 'point' | 'cone' | 'sphere' | 'ring' | 'box' | 'arc';
export type VfxCurveEasing = 'linear' | 'ease_out' | 'ease_in' | 'ease_in_out' | 'snap';

export interface VfxLifeStop<T> {
  readonly t: number;
  readonly value: T;
  readonly easing?: VfxCurveEasing;
}

interface VfxTurbulenceSpec {
  readonly mode: 'curl';
  readonly freq: number;
  readonly amp: number;
}

interface VfxVortexSpec {
  readonly axis: Vec3;
  readonly center: Vec3;
  readonly strength: number;
  readonly radialPull?: number;
}

interface VfxGroundSpec {
  readonly y: number;
  readonly bounce: number;
  readonly friction: number;
}

export interface VfxEmitterShapeParams {
  readonly angleDeg?: number;
  readonly radius?: number;
  readonly innerRadius?: number;
  readonly size?: Vec3;
  readonly sweepDeg?: number;
  readonly offset?: Vec3;
}

interface VfxEmission {
  /** Multiplicative linear radiance gain. */
  readonly emissive?: number;
  readonly emissiveOverLife?: readonly VfxLifeStop<number>[];
}
export interface VfxEmitterSpec extends VfxEmission {
  readonly secondary?: { readonly trigger: 'collision' | 'death'; readonly count: number };
  readonly id: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly seed: number;
  readonly count: number;
  readonly shape: VfxEmitterShape;
  readonly shapeParams?: VfxEmitterShapeParams;
  readonly particle: VfxParticleShape;
  readonly frameSize?: number;
  readonly texture?: VfxTextureSpec;
  readonly speedMin: number;
  readonly speedMax: number;
  readonly lifeMin: number;
  readonly lifeMax: number;
  readonly gravity: number;
  readonly drag: number;
  readonly turbulence?: VfxTurbulenceSpec;
  readonly vortex?: VfxVortexSpec;
  readonly ground?: VfxGroundSpec;
  readonly sizeOverLife: readonly VfxLifeStop<number>[];
  readonly colorOverLife: readonly VfxPaletteRole[];
  readonly velocityStretch?: number;
  readonly spinSpeedDeg?: number;
  readonly blendMode?: VfxBlendMode;
}

export type VfxQuat = readonly [number, number, number, number];

interface VfxVec3Track {
  readonly times: readonly number[];
  readonly values: readonly Vec3[];
  readonly interpolation: 'LINEAR';
}

interface VfxQuatTrack {
  readonly times: readonly number[];
  readonly values: readonly VfxQuat[];
  readonly interpolation: 'LINEAR';
}

export interface VfxParticleTrack {
  readonly particleIndex: number;
  readonly spinVelocity: number;
  readonly birthTime: number;
  /** Authored death (`birthTime + life`); may pass the clip end. See `vfxClipSpans`. */
  readonly deathTime: number;
  readonly position: VfxVec3Track;
  readonly rotation: VfxQuatTrack | null;
  readonly scale: VfxVec3Track;
}

export interface VfxBakedBurst {
  readonly emission: readonly VfxLifeStop<number>[];
  readonly id: string;
  readonly particleShape: VfxParticleShape;
  readonly atlas: {
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
  };
  readonly blendMode: VfxBlendMode;
  readonly paletteColors: readonly string[];
  readonly particleCount: number;
  readonly drawCalls: number;
  readonly tracks: readonly VfxParticleTrack[];
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
}

export interface VfxElementSpec extends VfxEmission {
  readonly id: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly blendMode: VfxBlendMode;
  readonly primitive: VfxPrimitiveSpec;
  readonly texture: VfxTextureSpec;
  readonly dissolve?: VfxDissolveSpec;
  readonly colorRole: VfxPaletteRole;
  readonly position?: Vec3;
  readonly rotationDeg?: Vec3;
  readonly spinDeg?: number;
  readonly scaleCurve: readonly VfxLifeStop<number>[];
  readonly alphaCurve?: readonly VfxLifeStop<number>[];
}

/** The one element scale curve used when `scale` is not authored (source, preview, export). */
export const DEFAULT_VFX_SCALE_CURVE: readonly VfxLifeStop<number>[] = Object.freeze([
  Object.freeze({ t: 0, value: 0.7 }),
  Object.freeze({ t: 0.35, value: 1 }),
  Object.freeze({ t: 1, value: 1.15 }),
]);

export interface VfxRecipe {
  readonly schema: typeof VFX_SCHEMA_VERSION;
  readonly kind: typeof VFX_KIND;
  readonly name: string;
  readonly durationSeconds: number;
  readonly fps: number;
  readonly loop: VfxLoopMode;
  readonly palette: VfxPalette;
  readonly elements: readonly VfxElementSpec[];
  readonly emitters: readonly VfxEmitterSpec[];
}

export interface CompiledVfxElement {
  readonly wave?: readonly [number, number];
  readonly emission: readonly VfxLifeStop<number>[];
  readonly id: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly blendMode: VfxBlendMode;
  readonly mesh: VfxPrimitiveMesh;
  readonly texture: VfxTextureBuffer;
  readonly dissolve?: VfxDissolveSpec & { readonly edgeHex: string };
  readonly colorHex: string;
  readonly tintHex?: string;
  readonly position?: Vec3;
  readonly rotationDeg?: Vec3;
  readonly spinDeg?: number;
  readonly scaleCurve: readonly VfxLifeStop<number>[];
  readonly alphaCurve: readonly VfxLifeStop<number>[];
  readonly drawCalls: number;
}

export interface VfxRuntimeStats {
  readonly drawCalls: number;
  readonly triangles: number;
  readonly estimatedGlbBytes: number;
  readonly particleCount: number;
  readonly textureBytes: number;
}

export interface VfxFlipbookManifest {
  readonly columns: number;
  readonly rows: number;
  readonly frameCount: number;
  readonly fps: number;
  readonly durationSeconds: number;
}

export interface CompiledVfx {
  readonly schema: typeof VFX_SCHEMA_VERSION;
  readonly kind: typeof VFX_KIND;
  readonly name: string;
  readonly durationSeconds: number;
  readonly fps: number;
  readonly loop: VfxLoopMode;
  readonly palette: VfxPalette;
  readonly elements: readonly CompiledVfxElement[];
  readonly particleBursts: readonly VfxBakedBurst[];
  readonly stats: VfxRuntimeStats;
  readonly flipbookManifest: VfxFlipbookManifest;
}
