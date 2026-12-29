const PCM16_MAX = 32767;
const toPcm16 = (sample: number): number => Math.round(sample * PCM16_MAX);

/** Round in place to the samples recovered from the canonical PCM16 WAV. */
export const quantizePcm16 = (pcm: Float64Array): void => {
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = toPcm16(pcm[i]!) / PCM16_MAX;
};

/** Fixed PCM16 mono or stereo encoding; no host metadata or encoder process. */
export const encodeWav = (pcm: Float64Array, rate = 48000, channels: 1 | 2 = 1): Uint8Array => {
  const blockAlign = channels * 2;
  const byteLength = pcm.length * 2;
  const bytes = new Uint8Array(44 + byteLength),
    view = new DataView(bytes.buffer);
  const word = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i);
  };
  word(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  word(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  word(36, 'data');
  view.setUint32(40, byteLength, true);
  for (let i = 0; i < pcm.length; i += 1) {
    const sample = pcm[i]!;
    if (!Number.isFinite(sample) || Math.abs(sample) > 1)
      throw new Error('Non-finite or clipped PCM');
    view.setInt16(44 + i * 2, toPcm16(sample), true);
  }
  return bytes;
};

interface WavChunkInfo {
  readonly format: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly bitsPerSample: number;
  readonly dataOffset: number;
  readonly dataSize: number;
  readonly declaredDataSize: number;
  readonly hasFmt: boolean;
  readonly hasData: boolean;
}

const ASCII_DECODER = new TextDecoder('ascii');

const readAscii4 = (bytes: Uint8Array, offset: number): string =>
  ASCII_DECODER.decode(bytes.subarray(offset, offset + 4));

/** Parse RIFF/WAVE chunk headers without assuming fixed 44-byte offsets. */
export const inspectWav = (wav: Uint8Array): WavChunkInfo => {
  if (wav.length < 44 || readAscii4(wav, 0) !== 'RIFF' || readAscii4(wav, 8) !== 'WAVE') {
    throw new Error('Invalid WAV header');
  }
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let format = 1;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = 44;
  let dataSize = Math.max(0, wav.length - 44);
  let declaredDataSize = dataSize;
  let hasFmt = false;
  let hasData = false;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = readAscii4(wav, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (chunkId === 'fmt ' && body + 16 <= wav.length) {
      hasFmt = true;
      format = view.getUint16(body, true);
      channels = Math.max(1, view.getUint16(body + 2, true));
      sampleRate = Math.max(1, view.getUint32(body + 4, true));
      bitsPerSample = Math.max(8, view.getUint16(body + 14, true));
    } else if (chunkId === 'data') {
      hasData = true;
      dataOffset = body;
      declaredDataSize = chunkSize;
      dataSize = Math.min(chunkSize, Math.max(0, wav.length - body));
      break;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }
  return {
    format,
    channels,
    sampleRate,
    bitsPerSample,
    dataOffset,
    dataSize,
    declaredDataSize,
    hasFmt,
    hasData,
  };
};

const deinterleavePcm16 = (
  view: DataView,
  dataOffset: number,
  frames: number,
  channels: 1 | 2,
): readonly Float32Array[] => {
  const channelData = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let ch = 0; ch < channels; ch++) {
      channelData[ch]![i] = view.getInt16(dataOffset + (i * channels + ch) * 2, true) / 32768;
    }
  }
  return channelData;
};

/** Validate a canonical 48 kHz PCM16 WAV and read its dimensions without decoding samples. */
export const readCanonicalPcm16Header = (
  wav: Uint8Array,
): { readonly channels: 1 | 2; readonly frames: number } => {
  const info = inspectWav(wav);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const channels = view.getUint16(22, true);
  const blockAlign = channels * 2;
  if (
    !info.hasFmt ||
    !info.hasData ||
    info.format !== 1 ||
    (channels !== 1 && channels !== 2) ||
    info.sampleRate !== 48000 ||
    info.bitsPerSample !== 16 ||
    view.getUint32(16, true) !== 16 ||
    view.getUint32(28, true) !== 48000 * blockAlign ||
    view.getUint16(32, true) !== blockAlign ||
    info.dataOffset !== 44 ||
    view.getUint32(4, true) !== wav.length - 8 ||
    info.declaredDataSize !== info.dataSize ||
    info.declaredDataSize !== wav.length - 44 ||
    info.dataSize % blockAlign !== 0
  ) {
    throw new Error('Expected 48 kHz mono or stereo PCM16 WAV');
  }
  return { channels, frames: info.dataSize / blockAlign };
};

/** Decode a canonical 48 kHz mono/stereo PCM16 WAV into interleaved Float64 samples matching `measure()`. */
export const decodeCanonicalPcm16Samples = (
  wav: Uint8Array,
): {
  readonly sample_rate: number;
  readonly channels: 1 | 2;
  readonly frames: number;
  readonly pcm: Float64Array;
} => {
  const { channels, frames } = readCanonicalPcm16Header(wav);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const totalSamples = frames * channels;
  const pcm = new Float64Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    pcm[i] = view.getInt16(44 + i * 2, true) / PCM16_MAX;
  }
  return { sample_rate: 48000, channels, frames, pcm };
};

/** Decode a canonical 48 kHz mono/stereo PCM16 WAV into normalized per-channel Float32 arrays. */
export const decodeCanonicalPcm16Wav = (
  wav: Uint8Array,
): {
  readonly sample_rate: number;
  readonly channels: 1 | 2;
  readonly channelData: readonly Float32Array[];
} => {
  const { channels, frames } = readCanonicalPcm16Header(wav);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  return {
    sample_rate: 48000,
    channels,
    channelData: deinterleavePcm16(view, 44, frames, channels),
  };
};

/** Peak-per-bin waveform of a canonical PCM16 WAV; shared by observation capture and dev viewer. */
export const soundWaveBins = (
  sound: { readonly wav: Uint8Array; readonly frames: number; readonly channels: number },
  bins: number,
): number[] => {
  const view = new DataView(sound.wav.buffer, sound.wav.byteOffset, sound.wav.byteLength);
  return Array.from({ length: bins }, (_, x) => {
    const start = Math.floor((x * sound.frames) / bins);
    const end = Math.floor(((x + 1) * sound.frames) / bins);
    let peak = 0;
    for (let i = start; i < end; i += 1) {
      for (let ch = 0; ch < sound.channels; ch += 1) {
        const sample = view.getInt16(44 + (i * sound.channels + ch) * 2, true);
        peak = Math.max(peak, Math.abs(sample / 32768));
      }
    }
    return peak;
  });
};
