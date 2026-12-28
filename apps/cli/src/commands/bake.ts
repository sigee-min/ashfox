import { parseArgs } from 'node:util';
import { bakeModelSprites, BuildFailure, checkSnapshot } from '@ashfox/asset-build';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import type { sampleModelSprites } from '@ashfox/render-core/observation/browser';
import { ChromeRenderer } from '../observe/chrome';
import { prepare, readObservationFileSnapshot } from '../observe/prepare';
import { extractModelGlbMeta } from '../observe/operations';

function argumentsForBake(args: readonly string[]) {
  const value = { type: 'string' } as const;
  const { values, positionals } = parseArgs({
    args: args.slice(1),
    allowPositionals: true,
    options: {
      clip: value,
      ticks: value,
      rate: value,
      camera: value,
      directions: value,
      scale: value,
      canvas: value,
      anchor: value,
      palette: value,
      output: value,
      sprite: { ...value, multiple: true },
      'no-outline': { type: 'boolean' },
    },
  });
  const required = (v: string | undefined) => {
    if (!v?.trim())
      throw new BuildFailure(
        'cli.arguments',
        'Expected model and all bake parameters. See ashfox bake --help',
        2,
      );
    return v;
  };
  const numbers = (v: string | undefined) =>
    required(v)
      .split(',')
      .map((s) => Number(required(s)));
  const pair = (v: string | undefined) => {
    const parts = numbers(v);
    if (parts.length !== 2)
      throw new BuildFailure('cli.arguments', 'Expected a pair of numbers', 2);
    return [parts[0]!, parts[1]!] as const;
  };
  if (positionals.length !== 1) throw new BuildFailure('cli.arguments', 'Expected one model', 2);
  const [width, height] = pair(values.canvas);
  const [x, y] = pair(values.anchor);
  const [azimuth, elevation] = pair(values.camera);
  return {
    file: required(positionals[0]),
    output: required(values.output),
    sprites: values.sprite ?? [],
    view: {
      clip: required(values.clip),
      width,
      height,
      pivot: { x, y },
      azimuth,
      elevation,
      scale: Number(required(values.scale)),
      ticks: numbers(values.ticks),
      ticksPerSecond: Number(required(values.rate)),
      directions: Number(required(values.directions)),
      outline: !values['no-outline'],
      ramp: required(values.palette).split(','),
    },
  };
}

async function capture(input: Parameters<typeof sampleModelSprites>[0], signal: AbortSignal) {
  const renderer = new ChromeRenderer();
  const cancel = () => renderer.interrupt();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await renderer.start();
    signal.throwIfAborted();
    const payload = JSON.stringify(encodeTransportJson(input));
    return (await renderer.evaluate(
      'AshfoxObserver.sampleModelSprites(JSON.parse(' + payload + '))',
    )) as Awaited<ReturnType<typeof sampleModelSprites>>;
  } finally {
    signal.removeEventListener('abort', cancel);
    await renderer.close();
  }
}

export async function runBakeCommand(args: readonly string[], signal: AbortSignal) {
  const { file, output, sprites, view } = argumentsForBake(args);
  const snapshot = readObservationFileSnapshot(file);
  const asset = prepare(snapshot);
  const glbMeta = extractModelGlbMeta(asset);
  const { document } = asset;
  if (!glbMeta || !document || asset.product?.kind !== 'model')
    throw new BuildFailure('bake.model', 'Expected a model', 2);
  const clip = Object.values(document.animations).find(
    (c) => c.id === view.clip || c.actions?.includes(view.clip),
  );
  if (!clip) throw new BuildFailure('bake.clip', 'Unknown clip ' + view.clip, 2);
  const native = sprites.flatMap((source) =>
    checkSnapshot(readObservationFileSnapshot(source)).products.map((p) => {
      if (p.kind !== 'sprite') throw new BuildFailure('bake.sprite', 'Expected a native sprite', 2);
      return p.sprite;
    }),
  );
  const job = {
    ...view,
    id: asset.product.entry.entryName,
    revision: document.revision,
    closure: snapshot.hash,
    durationSeconds: clip.durationSeconds,
  };
  const key = await bakeModelSprites(job, native, output, signal, () =>
    capture({ document, glbMeta, view: { ...view, clip: clip.id } }, signal),
  );
  process.stdout.write(key + '\n');
}
