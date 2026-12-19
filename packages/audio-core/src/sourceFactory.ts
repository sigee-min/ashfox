import { createChirp } from './chirp';
import { createFm } from './fm';
import { createGranular } from './granular';
import { createMaterial } from './material';
import { createNoise } from './noise';
import { createOsc } from './osc';
import { createParticles } from './particles';
import { random } from './random';
import type { Event } from './schedule';
import { createShockwave } from './shockwave';
import { createVoice } from './voice';
import { createWaveguide } from './waveguide';
import { createWhoosh } from './whoosh';

type StereoSampler = (i: number, outLR: Float64Array) => void;

/** Instantiate the stereo sample generator for a scheduled sound event. */
export const createSourceSampler = (event: Event, rate: number, channels: 1 | 2): StereoSampler => {
  const { source } = event.voice;
  const invLen = 1 / Math.max(1, event.frames - 1);
  const bipolar = (domain: 'noise' | 'breath' | 'jitter' | 'trill-phase') => {
    const r = event.stream(domain);
    return () => r() * 2 - 1;
  };
  switch (source.kind) {
    case 'osc': {
      const osc = createOsc(source, rate, event.pitch);
      return (i, outLR) => osc(i * invLen, outLR);
    }
    case 'fm':
      return createFm(source, event.frames, event.pitch);
    case 'vocal': {
      const vocal = createVoice(source, rate, event.pitch, bipolar('jitter'), bipolar('breath'));
      return (i, outLR) => vocal(i * invLen, outLR);
    }
    case 'chirp': {
      const chirp = createChirp(
        source,
        rate,
        event.pitch,
        bipolar('jitter'),
        bipolar('breath'),
        bipolar('trill-phase'),
      );
      return (i, outLR) => chirp(i / rate, i * invLen, outLR);
    }
    case 'material':
      return createMaterial(source, event.frames, event.pitch, event.stream('excitation'));
    case 'granular':
      return createGranular(
        source,
        rate,
        event.frames,
        event.pitch,
        event.stream('grain'),
        event.stream('turbulence'),
      );
    case 'whoosh':
      return createWhoosh(source, rate, event.frames, event.pitch, event.stream('vortex'));
    case 'waveguide':
      return createWaveguide(source, rate, event.frames, event.pitch, event.stream('excitation'));
    case 'noise': {
      const noiseL = event.stream('noise');
      const noiseR =
        channels === 2
          ? random((Math.floor(noiseL() * 0xffffffff) ^ 0x9e3779b9) >>> 0 || 1)
          : undefined;
      const noise = createNoise(source, noiseL, noiseR);
      return (_i, outLR) => noise(outLR);
    }
    case 'shockwave':
      return createShockwave(source, rate, event.frames, event.pitch, event.stream('noise'));
    case 'particles':
      return createParticles(source, rate, event.frames, event.pitch, event.stream('grain'));
  }
};
