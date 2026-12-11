import { downmixWavToMono, type SoundProduct } from '@ashfox/audio-core';
import {
  requiredJavaResourcePackFormat,
  type DirectoryExport,
  type JavaResourcePack,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { archivePack } from '../archive';
import { createPackBuilder, type PackBuilder } from '../builder';
import {
  BuildFailure,
  type Artifact,
  type CatalogAsset,
  type PackEncoder,
} from '../../bundle/contract';

export const assertJavaSoundNoLoop = (
  source: string,
  variants: readonly Pick<SoundProduct, 'playback'>[],
): void => {
  if (variants.some((variant) => variant.playback.kind === 'loop'))
    throw new BuildFailure(
      'sound.loop.target',
      `${source}: Minecraft sound events do not support loop playback`,
    );
};

/** Minecraft Java positions only mono sounds: downmix unless the event asks for stereo. */
const encodeEventOgg = async (
  wav: Uint8Array,
  filePath: string,
  sound: JavaResourcePack['sounds'][number],
  encoded: Map<string, Uint8Array>,
  encoder: PackEncoder,
): Promise<Uint8Array> => {
  const stereo = sound.channels === 'stereo';
  const cacheKey = `${filePath}#${stereo ? 'stereo' : 'mono'}`;
  const cached = encoded.get(cacheKey);
  if (cached) return cached;
  let pcm = wav;
  if (!stereo) {
    try {
      pcm = downmixWavToMono(wav);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new BuildFailure(
        'pack.downmix',
        `${sound.source}: mono downmix cannot keep the source loudness: ${detail}`,
        1,
        undefined,
        'Lower the source `target`, or declare `"channels": "stereo"` for a non-positional event.',
      );
    }
  }
  const ogg = await encoder.encode(pcm);
  encoded.set(cacheKey, ogg);
  return ogg;
};

const appendSoundEventVariants = async (
  sound: JavaResourcePack['sounds'][number],
  writer: PackBuilder,
  encoded: Map<string, Uint8Array>,
  encoder?: PackEncoder,
) => {
  if (!encoder)
    throw new BuildFailure('pack.encoder', 'Sound packs require the Node Vorbis encoder adapter');
  const source = writer.asset(sound.source);
  if (source.kind !== 'sound')
    throw new BuildFailure('pack.source', sound.source + ': expected sound');
  assertJavaSoundNoLoop(sound.source, source.metadata.variants);
  const validVariantIds = new Set(source.metadata.variants.map((v) => v.id));
  const selected =
    sound.variants === 'all'
      ? source.metadata.variants.map((v) => ({ id: v.id, weight: 1 }))
      : sound.variants;
  const [namespace, event] = sound.id.split(':');
  const entries = [];
  for (const variant of [...selected].sort((a, b) => compareText(a.id, b.id))) {
    if (!validVariantIds.has(variant.id))
      throw new BuildFailure('pack.variant', `${sound.source}: ${variant.id}`);
    const filePath = writer.wav(sound.source, variant.id);
    if (!filePath) throw new BuildFailure('pack.source', sound.source + ': missing WAV');
    const ogg = await encodeEventOgg(writer.bytes(filePath), filePath, sound, encoded, encoder);
    const resource = `${event}/${variant.id}`;
    writer.add(`assets/${namespace}/sounds/${resource}.ogg`, ogg);
    entries.push({
      name: `${namespace}:${resource}`,
      volume: sound.volume,
      pitch: sound.pitch,
      stream: sound.stream,
      weight: variant.weight,
    });
  }
  return { namespace: namespace!, event: event!, entries };
};

type PackVersion = readonly [number, number];

const compareVersion = (left: PackVersion, right: PackVersion): number =>
  left[0] !== right[0] ? left[0] - right[0] : left[1] - right[1];

/** The model's export profile is the one authority for the pack format it
 * requires (see requiredJavaResourcePackFormat); the declaration must cover it. */
const assertPackCoversModel = (
  pack: JavaResourcePack,
  source: string,
  exports: readonly DirectoryExport[],
): void => {
  const target = exports.find((entry) => entry.name === source);
  if (target?.format !== 'java_block' && target?.format !== 'geckolib5')
    throw new BuildFailure('pack.source', `${pack.name}: ${source} is not a pack model export`);
  const required = requiredJavaResourcePackFormat(target.format);
  if (required === null) return;
  const metadata = pack.metadata;
  const covered =
    compareVersion(metadata.minFormat, required) <= 0 &&
    compareVersion(required, metadata.maxFormat) <= 0;
  if (!covered)
    throw new BuildFailure(
      'pack.format',
      `${pack.name}: declared pack format does not include ${required.join('.')} required by model ${source}`,
    );
};

/**
 * A model export is a standalone resource pack plus delivery metadata. The pack
 * owns pack.mcmeta, and lineage/hooks files are not game resources, so only
 * `assets/` files merge.
 */
const appendPackAssets = (
  pack: JavaResourcePack,
  writer: PackBuilder,
  exports: readonly DirectoryExport[],
): void => {
  const metadata = pack.metadata;
  writer.addJson('pack.mcmeta', {
    pack: {
      min_format: metadata.minFormat,
      max_format: metadata.maxFormat,
      description: metadata.description,
    },
  });
  if (pack.icon !== null) writer.add('pack.png', writer.png(pack.icon));
  for (const source of [...pack.models].sort(compareText)) {
    assertPackCoversModel(pack, source, exports);
    for (const file of writer.asset(source).files) {
      const relative = file.path.slice(`assets/${source}/`.length);
      if (relative.startsWith('assets/')) writer.add(relative, writer.bytes(file.path));
    }
  }
  for (const item of [...pack.items].sort((a, b) => compareText(a.id, b.id))) {
    const [namespace, itemPath] = item.id.split(':');
    writer.add(`assets/${namespace}/textures/item/${itemPath}.png`, writer.png(item.source));
    writer.addJson(`assets/${namespace}/models/item/${itemPath}.json`, {
      parent: `minecraft:item/${item.parent}`,
      textures: { layer0: `${namespace}:item/${itemPath}` },
    });
    writer.addJson(`assets/${namespace}/items/${itemPath}.json`, {
      model: { type: 'minecraft:model', model: `${namespace}:item/${itemPath}` },
    });
  }
};

export const compileJavaPack = async (
  pack: JavaResourcePack,
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
  exports: readonly DirectoryExport[],
  encoder?: PackEncoder,
): Promise<readonly Artifact[]> => {
  const writer = createPackBuilder(pack.name, assets, artifacts);
  appendPackAssets(pack, writer, exports);
  const sounds = new Map<string, Map<string, unknown>>(),
    encoded = new Map<string, Uint8Array>();
  for (const sound of [...pack.sounds].sort((a, b) => compareText(a.id, b.id))) {
    const { namespace, event, entries } = await appendSoundEventVariants(
      sound,
      writer,
      encoded,
      encoder,
    );
    const events = sounds.get(namespace) ?? new Map<string, unknown>();
    events.set(event, {
      replace: sound.replace,
      ...(sound.subtitle === null ? {} : { subtitle: sound.subtitle }),
      sounds: entries,
    });
    sounds.set(namespace, events);
  }
  for (const [namespace, events] of sounds)
    writer.addJson(`assets/${namespace}/sounds.json`, Object.fromEntries(events));
  return archivePack(pack.name, 'resource-pack', pack.archive, writer.files, artifacts.length);
};
