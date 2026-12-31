import type { EffectControls, Layer, MATERIAL_ACTIONS } from './effectSchema';
import type { SoundPlayback } from '../../../packages/library/sdk/spec/playback';
export {
  isBakedLoopFrameCount,
  MIN_BAKED_LOOP_FRAMES,
  readBakedPlayback,
} from '../../../packages/library/sdk/spec/playback';

export type CurveEasing = 'linear' | 'smooth' | 'ease_in' | 'ease_out' | 'ease_in_out' | 'snap';

export interface CurvePoint {
  readonly at: number;
  readonly value: number;
  readonly easing?: CurveEasing;
}

export interface Curve {
  readonly domain: 'linear' | 'log';
  readonly interpolation: 'linear' | 'smooth';
  readonly points: readonly CurvePoint[];
}

export type Control = number | Curve;

export type EnvelopeControl =
  | {
      readonly env: 'ad';
      readonly attack: number;
      readonly peak?: number;
      readonly curve?: 'linear' | 'exp';
    }
  | {
      readonly env: 'adsr';
      readonly attack: number;
      readonly decay: number;
      readonly sustain: number;
      readonly release: number;
      readonly peak?: number;
      readonly curve?: 'linear' | 'exp';
    };

export type GainControl = Control | EnvelopeControl;

type Span = readonly [number, number];

/** A body as resonating partials; every value comes from a pack's `modal` declaration. */
export interface ModalBankData {
  readonly ratios: readonly number[];
  readonly q: number;
  readonly highDamping: number;
  readonly inharmonicity: number;
  readonly strikeNoise: number;
  readonly scrapeNoise: number;
  readonly compression: number;
  readonly modeSpacing: number;
  readonly pitchDrop: number;
  readonly pitchDropTime: number;
}

export interface GrainBankData {
  readonly kernel: 'click' | 'band' | 'tone' | 'flow' | 'fm' | 'sine';
  readonly pitch: number;
  readonly length: number;
  readonly spread: number;
  readonly q: Span;
  readonly gain: number;
  readonly chirp: Span;
  readonly rise: Span;
  readonly lengthLimit?: Span;
}

export interface ImpulseBankData {
  readonly pitch: number;
  readonly length: number;
  readonly q: Span;
  readonly click: number;
}

export const SOUND_BANDS = ['sub', 'low', 'low_mid', 'high_mid', 'presence', 'air'] as const;
export type SoundBand = (typeof SOUND_BANDS)[number];

export interface BandShare {
  readonly bands: readonly SoundBand[];
  readonly range: Span;
}

export interface ScoringData {
  readonly crest: Span;
  readonly crestFloor: number;
  readonly percussive: boolean;
  readonly attack?: Span;
  readonly centroid: Span;
  readonly harshCap: number;
  readonly highCap: number;
  readonly ultraHighCap: number;
  readonly screechCap: number;
  readonly onset: Span;
  readonly presence: Span;
  readonly decay: Span;
  readonly flatness: Span;
  readonly periodicity: Span;
  readonly fill: readonly BandShare[];
  readonly limit?: BandShare;
}

export interface BankData {
  readonly ambience: {
    readonly input: string;
    readonly sequence: Readonly<Record<string, unknown>>;
    readonly body: Readonly<Record<string, unknown>>;
  };
  readonly vowel: {
    readonly formants: readonly number[];
    readonly bandwidths: readonly number[];
  };
  readonly instrument: {
    readonly damping: number;
    readonly stiffness?: number;
    readonly brightness: number;
    readonly burstMs?: number;
    readonly coupling?: number;
    readonly pressure?: number;
    readonly friction?: number;
    readonly jetDelay?: number;
  };
  readonly room_ir: RoomResponse;
  readonly room: {
    readonly impulse: string;
    readonly send?: number;
    readonly rt60?: number;
    readonly damping?: number;
  };
  readonly boundary: {
    readonly absorption: readonly number[];
    readonly reflection: readonly number[];
    readonly profile?: string;
    readonly surfaces: readonly string[];
  };
  readonly zone: {
    readonly min: readonly number[];
    readonly max: readonly number[];
    readonly profile: string;
    readonly priority: number;
    readonly fade: number;
  };
  readonly modal: ModalBankData;
  readonly grain: GrainBankData;
  readonly impulse: ImpulseBankData;
  readonly scoring: ScoringData;
}
export type BankKind = keyof BankData;

export interface RoomResponse {
  readonly mix: number;
  readonly decay: number;
  readonly damping: number;
  readonly size: number;
  readonly preDelayMs: number;
  readonly width: number;
  readonly erGain: number;
  readonly fdnGain: number;
}

export interface NoiseSource {
  readonly kind: 'noise';
  readonly color: 'white' | 'pink' | 'brown';
}

export interface MaterialSource {
  readonly kind: 'material';
  readonly material: ModalBankData;
  readonly pitch: Control;
  readonly size?: number;
  readonly hardness?: number;
  readonly damping?: number;
  readonly brightness?: number;
  readonly modes?: number;
  readonly strike?: (typeof MATERIAL_ACTIONS)[number];
  readonly bounces?: number;
  readonly twinBeat?: number;
  readonly splash?: number;
  readonly stereoSpread?: number;
}

export interface GranularSource {
  readonly kind: 'granular';
  readonly texture: GrainBankData;
  readonly density: Control;
  readonly grainMs?: number;
  readonly pitch?: Control;
  readonly spread?: number;
  readonly burstiness?: number;
  readonly turbulence?: number;
  readonly stereoWidth?: number;
  readonly itdMs?: number;
}

export interface OscSource {
  readonly kind: 'osc';
  readonly waveform: 'sine' | 'triangle' | 'saw' | 'square' | 'pulse';
  readonly pitch: Control;
  readonly pulseWidth?: Control;
  readonly unison?: number;
  readonly detuneCents?: number;
}

export interface FmSource {
  readonly kind: 'fm';
  readonly pitch: Control;
  readonly ratio: number;
  readonly index: Control;
  readonly vibratoHz?: number;
  readonly vibratoCents?: number;
}

export interface VocalSource {
  readonly kind: 'vocal';
  readonly pitch: Control;
  readonly vowels?: readonly BankData['vowel'][];
  readonly formants?: readonly Control[];
  readonly bandwidths?: readonly number[];
  readonly breath?: number;
  readonly jitter?: number;
  readonly roughness?: number;
  readonly growl?: number;
  readonly chest?: number;
  readonly nasal?: number;
  readonly rattle?: number;
  readonly bite?: number;
}

export interface ChirpSource {
  readonly kind: 'chirp';
  readonly pitch: Control;
  readonly trillHz?: number;
  readonly trillCents?: number;
  readonly trillDepth?: number;
  readonly breath?: number;
  readonly jitterCents?: number;
  readonly brightness: Control;
}

export interface WhooshSource {
  readonly kind: 'whoosh';
  readonly velocity: Control;
  readonly thickness?: number;
  readonly doppler?: number;
  readonly sweepPan?: Control;
  readonly noiseTone?: number;
}

export interface WaveguideSource {
  readonly kind: 'waveguide';
  readonly model: BankData['instrument'];
  readonly pitch: Control;
  readonly damping?: number;
  readonly stiffness?: number;
  readonly bowPressure?: number;
  readonly brightness?: number;
}

export interface ShockwaveSource {
  readonly kind: 'shockwave';
  readonly pitch: Control;
  readonly riseMs?: number;
  readonly durationMs?: number;
  readonly pitchDropMs?: number;
  readonly punchMs?: number;
  readonly crackMs?: number;
  readonly tailMs?: number;
  readonly punch?: number;
  readonly crack?: number;
  readonly tail?: number;
  readonly drive?: number;
  readonly stereoSpread?: number;
}

export interface ParticlesSource {
  readonly kind: 'particles';
  readonly texture: ImpulseBankData;
  readonly density: Control;
  readonly burst?: number;
  readonly impulseMs?: number;
  readonly pitch?: Control;
  readonly spread?: number;
  readonly burstiness?: number;
  readonly crispness?: number;
  readonly stereoWidth?: number;
}

export interface VoiceExciterSpec {
  readonly amount: number;
  readonly freq?: number;
  readonly air?: number;
}

export interface FilterSpec {
  readonly kind: 'lowpass' | 'highpass' | 'bandpass' | 'notch';
  readonly cutoff: Control;
  readonly q?: Control;
}

interface VoiceEqSpec {
  readonly low?: { readonly hz: number; readonly db: number };
  readonly mid?: {
    readonly hz: number;
    readonly db: number;
    readonly q?: number;
  };
  readonly high?: { readonly hz: number; readonly db: number };
}

type VoiceDriveSpec =
  | number
  | {
      readonly amount: number;
      readonly mode: 'tape' | 'tube' | 'grit' | 'fold';
    };

export type VoiceFxItem =
  | {
      readonly kind: 'chorus';
      readonly mix: number;
      readonly rate?: number;
      readonly depth?: number;
    }
  | {
      readonly kind: 'phaser';
      readonly mix: number;
      readonly rate?: number;
      readonly stages?: number;
    }
  | {
      readonly kind: 'delay';
      readonly mix: number;
      readonly timeMs: number;
      readonly feedback?: number;
      readonly damping?: number;
      readonly pingPong?: boolean;
    }
  | {
      readonly kind: 'shimmer';
      readonly mix: number;
      readonly feedback?: number;
      readonly shiftSemitones?: number;
    };

interface VoiceDuckSpec {
  readonly by: string;
  readonly amount: number;
  readonly releaseMs: number;
}

export interface VoiceDriftSpec {
  readonly rate?: number;
  readonly depth: number;
  readonly target: 'gain' | 'cutoff' | 'pitch' | 'pan';
  readonly seed?: number;
}

export interface SpaceSpec {
  readonly preset?: RoomResponse;
  readonly mix?: number;
  readonly decay?: number;
  readonly damping?: number;
  readonly size?: number;
  readonly preDelayMs?: number;
  readonly width?: number;
}

export interface MasterSpec {
  readonly gainDb: number;
  readonly peakDb: number;
  readonly targetLufs?: number;
  readonly punch?: number;
  readonly warmth?: number;
  readonly air?: number;
  readonly glue?: number;
  readonly width?: number;
  readonly limit?: boolean;
}

export type SoundSource =
  | NoiseSource
  | OscSource
  | FmSource
  | VocalSource
  | ChirpSource
  | MaterialSource
  | GranularSource
  | WhooshSource
  | WaveguideSource
  | ShockwaveSource
  | ParticlesSource;

export interface SoundVoice {
  readonly id: string;
  readonly source: SoundSource;
  readonly excitation?: Control;
  readonly gain: GainControl;
  readonly highpass?: Control;
  readonly lowpass?: Control;
  readonly filter?: FilterSpec;
  readonly eq?: VoiceEqSpec;
  readonly drive?: VoiceDriveSpec;
  readonly exciter?: VoiceExciterSpec;
  readonly body?: {
    readonly rate: number;
    readonly left: readonly number[];
    readonly right?: readonly number[];
    readonly wet: number;
    readonly attack?: number;
    readonly sustain?: number;
  };
  readonly fx?: readonly VoiceFxItem[];
  readonly pan?: Control;
  readonly duck?: VoiceDuckSpec;
  readonly drift?: VoiceDriftSpec;
}

export type Range = readonly [number, number];

interface SoundVary {
  readonly timing?: Range;
  readonly pitchCents?: Range;
  readonly gain?: Range;
  readonly duration?: Range;
}

export interface SoundStep {
  readonly id: string;
  readonly voice: string;
  readonly at: number;
  readonly duration: number;
  readonly gain?: number;
  readonly pitchCents?: number;
  readonly vary?: SoundVary;
}

export interface SoundSequence {
  readonly layer?: Layer;
  readonly id: string;
  readonly start: number;
  readonly repeat?: { readonly count: number; readonly period: number };
  readonly steps: readonly SoundStep[];
}

export interface SoundVariant {
  readonly id: string;
  readonly seed: number;
}

export interface SoundRecipe {
  readonly sfx?: EffectControls;
  readonly id: string;
  /** The name of the scoring bank, and its data when the compile could bind it. */
  readonly profile: string;
  readonly scoring?: ScoringData;
  readonly duration: number;
  readonly sample_rate: 48000;
  readonly channels?: 1 | 2;
  readonly seed: number;
  readonly variants: readonly SoundVariant[];
  readonly space?: SpaceSpec;
  readonly output: MasterSpec;
  readonly voices: readonly SoundVoice[];
  readonly sequences: readonly SoundSequence[];
  readonly playback:
    | { readonly kind: 'oneshot' }
    | {
        readonly kind: 'loop';
        readonly start: number;
        readonly end: number;
        readonly crossfade: number;
      };
}

export interface SoundProduct {
  readonly sfx?: EffectControls & { readonly seed: number; readonly layers: readonly Layer[] };
  /** Peak per-event occupancy and rejected arrivals across rendered particle passes. */
  readonly impulses?: { readonly peak: number; readonly overflow: number };
  readonly id: string;
  readonly profile: string;
  readonly scoring?: ScoringData;
  /** Why the audit cannot score this sound. */
  readonly unscored?: string;
  readonly variant: string;
  readonly wav: Uint8Array;
  readonly frames: number;
  readonly rawFrames: number;
  readonly sample_rate: 48000;
  readonly channels: 1 | 2;
  readonly peak: number;
  readonly rms: number;
  readonly dc: number;
  readonly playback: SoundPlayback;
  readonly seamDelta: number;
  readonly maxAdjacentDelta: number;
}
