import { sha256Digest } from '../provenance/digest';
import type { TextureAsset } from '../model/texture';
import { CHANNEL_TONES, recolorTone, type ChannelLayout } from '../../../library/sdk/spec/channels';
import { hexToOklch, oklchToHex } from './oklch';

const BASE_TONE = 2;
/** An entry id is one byte. */
const MAX_CHANNELS = 255 / CHANNEL_TONES;

/** One layout for every texture of a model. A name means the same colour everywhere. */
export const channelLayout = (textures: Iterable<TextureAsset>): ChannelLayout | undefined => {
  const found = new Map<string, readonly string[]>();
  for (const texture of textures)
    for (const [name, tones] of Object.entries(texture.raster?.channels ?? {})) {
      const prior = found.get(name);
      if (prior && prior.join() !== tones.join())
        throw new Error(`Colour channel "${name}" is declared with two different defaults.`);
      found.set(name, tones);
    }
  if (!found.size) return undefined;
  if (found.size > MAX_CHANNELS)
    throw new RangeError(`A model holds at most ${MAX_CHANNELS} colour channels.`);
  const channels = [...found.keys()].sort().map((name) => ({ name, tones: found.get(name)! }));
  return { revision: sha256Digest(JSON.stringify(channels)), channels };
};

/**
 * The index image of one texture: R is the entry id, G tells charts apart so a filter box can
 * stay inside its own. Ids are data, so the image is opaque and never filtered.
 */
export const channelImage = (texture: TextureAsset, { channels }: ChannelLayout): Uint8Array => {
  const rgba = new Uint8Array(texture.width * texture.height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  const first = new Map(channels.map((c, i) => [c.name, 1 + i * CHANNEL_TONES]));
  const charts = new Map<string, number>();
  for (const { id, x, y, width, height, paint } of texture.raster?.canvasDetails ?? []) {
    const chart = id.replace(/:(paint|bleed):.*$/, '');
    let ordinal = charts.get(chart);
    if (ordinal === undefined) charts.set(chart, (ordinal = 1 + (charts.size % 255)));
    const entry = paint ? first.get(paint.channel)! + paint.tone : 0;
    for (let row = y; row < y + height; row += 1)
      for (let col = x; col < x + width; col += 1) {
        const at = 4 * (row * texture.width + col);
        rgba[at] = entry;
        rgba[at + 1] = ordinal;
      }
  }
  return rgba;
};

/** The five steps of a channel for another colour. The default keeps its authored hexes. */
export const channelTones = (authored: readonly string[], color: string): readonly string[] => {
  const next = color.toLowerCase();
  if (next === authored[BASE_TONE]) return authored;
  const base = hexToOklch(authored[BASE_TONE]!);
  const to = hexToOklch(next);
  return authored.map((hex, step) =>
    step === BASE_TONE ? next : oklchToHex(recolorTone(hexToOklch(hex), base, to)),
  );
};
