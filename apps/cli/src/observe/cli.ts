import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { addAbortSignal } from 'node:stream';
import { BroadcastChannel } from 'node:worker_threads';
import { BuildFailure } from '@ashfox/asset-build';
import { resolveStudioPresets } from '@ashfox/engine-core/exports/nonWorld';
import { readRenderControls } from '@ashfox/render-core/observation/contract';
import { parseCliArgs, type CliOptionSpec } from '../commands/args';
import { withChromeRenderer } from './chrome';
import { assertObservationActive, type Media, type SourceInput } from './contract';
import { mergeEquipmentSpecs, resolveRenderEquipment } from './equipment';
import { renderMedia } from './operations';
import { sealObservation } from './prepare';
import { readInput } from './read';
import { traceRender } from './trace';
import { prepareWorker } from './worker';

export const STDIN_LIMIT_BYTES = 16 * 1024 * 1024;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

interface SourceArgs {
  readonly file?: string;
  readonly name?: string;
  readonly stdin?: true;
  readonly inputJson?: true;
}

const parseEquipList = (
  entries: readonly string[] | undefined,
): Record<string, string> | undefined => {
  if (!entries?.length) return undefined;
  const equipment = Object.create(null) as Record<string, string>;
  for (const raw of entries) {
    const eq = raw.indexOf('=');
    const slot = eq > 0 ? raw.slice(0, eq).trim() : '';
    const target = eq > 0 ? raw.slice(eq + 1).trim() : '';
    if (!slot || !target)
      throw new BuildFailure('observe.arguments', 'Expected --equip <slot>=<path-or-id>', 2);
    if (Object.hasOwn(equipment, slot))
      throw new BuildFailure('observe.arguments', `Duplicate --equip slot: ${slot}`, 2);
    equipment[slot] = target;
  }
  return equipment;
};

const SOURCE_OPTIONS = {
  '--stdin': 'b',
  '--input-json': 'b',
  '--name': 'se',
} as const;

const RENDER_OPTIONS = {
  '--input-json': 'b*',
  '--camera': 'se',
  '--look': 'se',
  '--quality': 'se',
  '--output': 'se',
  '--camera-set': 's*e',
  '--equip': 's*e',
  '--view': 's*e',
} as const;

const validateSourceArgs = (source: SourceArgs, output: string | undefined): void => {
  const { file, name, stdin, inputJson } = source;
  if (file === '') throw new BuildFailure('observe.arguments', 'Input path must not be empty', 2);
  if (output === '')
    throw new BuildFailure('observe.arguments', '--output path must not be empty', 2);
  const useStdin = stdin || (!file && !inputJson);
  if ((stdin || inputJson) && file)
    throw new BuildFailure('observe.arguments', 'Choose file or stdin', 2);
  if (!file && !stdin && !inputJson && process.stdin.isTTY)
    throw new BuildFailure('observe.arguments', 'Supply a file or pipe source to stdin', 2);
  if (name !== undefined && !useStdin)
    throw new BuildFailure('observe.arguments', '--name requires --stdin', 2);
  if (inputJson && stdin)
    throw new BuildFailure('observe.arguments', 'Choose --stdin or --input-json', 2);
};

export const parseObserveArgs = <T extends string>(
  args: readonly string[],
  extraOptions: Readonly<Record<T, CliOptionSpec>>,
  onUnknown: (flag: string, next: string | undefined) => string = (flag) =>
    `Unknown option: ${flag}`,
) => {
  const parsed = parseCliArgs(args, {
    options: { ...SOURCE_OPTIONS, ...extraOptions } as Readonly<
      Record<keyof typeof SOURCE_OPTIONS | T, CliOptionSpec>
    >,
    code: 'observe.arguments',
    onUnknown,
    onMissing: (flag) => `Missing or unknown option: ${flag}`,
  });
  if (parsed.positionals.length > 1)
    throw new BuildFailure('observe.arguments', 'Duplicate input', 2);
  const source: SourceArgs = {
    file: parsed.positionals[0],
    name: parsed.values['--name'],
    stdin: parsed.flags.has('--stdin') ? true : undefined,
    inputJson: parsed.flags.has('--input-json') ? true : undefined,
  };
  validateSourceArgs(source, (parsed.values as Record<string, string | undefined>)['--output']);
  return { ...parsed, source };
};

const parseRenderArgs = (args: readonly string[]) => {
  const { values, lists, source } = parseObserveArgs(
    args,
    RENDER_OPTIONS,
    (flag, next) =>
      `${next === undefined || next.startsWith('--') ? 'Missing or unknown option: ' : 'Unknown option: '}${flag}`,
  );
  const views = new Set<string>();
  for (const view of lists['--view'] ?? []) {
    if (views.has(view)) throw new BuildFailure('observe.arguments', 'Duplicate --view', 2);
    views.add(view);
  }
  const [first = 'default', ...rest] = views;
  return {
    ...source,
    cameraPreset: values['--camera'],
    cameraSet: lists['--camera-set'],
    look: values['--look'],
    quality: values['--quality'],
    output: values['--output'],
    views: [first, ...rest] as readonly [string, ...string[]],
    equipment: parseEquipList(lists['--equip']),
  };
};

export const loadSourceInput = async (
  parsed: SourceArgs,
  signal: AbortSignal,
): Promise<SourceInput> => {
  if (parsed.file) return readInput({ file: parsed.file });
  let length = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of addAbortSignal(signal, process.stdin)) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > STDIN_LIMIT_BYTES)
        throw new BuildFailure(
          'observe.budget',
          `stdin exceeds ${STDIN_LIMIT_BYTES / (1024 * 1024)} MiB`,
          2,
        );
      chunks.push(bytes);
    }
  } finally {
    assertObservationActive(signal);
  }
  let source: string;
  try {
    source = FATAL_UTF8_DECODER.decode(Buffer.concat(chunks));
  } catch {
    throw new BuildFailure('observe.arguments', 'Expected valid UTF-8 on stdin', 2);
  }
  if (!parsed.inputJson)
    return readInput({ source, ...(parsed.name ? { name: parsed.name } : {}) });
  try {
    return readInput(JSON.parse(source));
  } catch (error) {
    if (error instanceof BuildFailure) throw error;
    throw new BuildFailure('observe.arguments', 'Invalid JSON passed to --input-json', 2);
  }
};

const writeMedia = async (media: Media, output: string | undefined, signal: AbortSignal) => {
  void traceRender(`captured ${media.bytes.length} bytes`);
  if (media.bytes.length === 0) throw new BuildFailure('observe.output', 'Empty media', 3);
  if (!output && process.stdout.isTTY)
    throw new BuildFailure(
      'observe.terminal',
      'Binary stdout requires a pipe, redirection, or --output',
      2,
    );
  assertObservationActive(signal);
  if (output) fs.writeFileSync(output, media.bytes, { flag: 'wx' });
  else
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(media.bytes, (error) => (error ? reject(error) : resolve())),
    );
};

const renderArgument = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    throw new BuildFailure(
      'observe.arguments',
      error instanceof Error ? error.message : String(error),
      2,
    );
  }
};

const resolveMultiViewDir = (views: readonly string[], output: string | undefined) => {
  if (views.length === 1) return undefined;
  if (!output || output === '-')
    throw new BuildFailure('observe.arguments', 'Multiple --view values require --output <dir>', 2);
  if (fs.existsSync(output) && !fs.statSync(output).isDirectory())
    throw new BuildFailure(
      'observe.arguments',
      'Multiple --view values require an output directory',
      2,
    );
  return output;
};

const resolveViewOutputs = (
  views: readonly string[],
  directory: string | undefined,
  output: string | undefined,
) =>
  views.map((view) => {
    const dest = directory ? path.join(directory, `${view}.png`) : output;
    if (directory && dest && fs.lstatSync(dest, { throwIfNoEntry: false })) {
      throw new BuildFailure('observe.output', `Output already exists: ${dest}`, 3);
    }
    return { view, output: dest };
  });

export const runMediaCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const { look, quality, cameraPreset, cameraSet, ...parsed } = parseRenderArgs(args);
  const controls = renderArgument(() =>
    readRenderControls({ look, quality, cameraPreset, cameraSet }),
  );
  const directory = resolveMultiViewDir(parsed.views, parsed.output);
  const rawInput = await loadSourceInput(parsed, signal);
  const mergedEquipment = mergeEquipmentSpecs(rawInput.equipment, parsed.equipment);
  const input = mergedEquipment ? { ...rawInput, equipment: mergedEquipment } : rawInput;
  assertObservationActive(signal);
  const sealed = sealObservation(input);
  renderArgument(() =>
    resolveStudioPresets(
      sealed,
      sealed.outputSource ?? sealed.input,
      controls.look,
      controls.cameraOverrides?.preset,
    ),
  );
  try {
    await withChromeRenderer(signal, async (renderer) => {
      const warmup = new BroadcastChannel(randomUUID());
      warmup.addEventListener(
        'message',
        () => {
          if (!signal.aborted) renderer.warmup();
        },
        { once: true },
      );
      try {
        void traceRender('prepare');
        const prepared = await prepareWorker(
          executable,
          sealed,
          signal,
          {
            previewViews: parsed.views,
            controls,
            ...(!input.equipment ? { warmupChannel: warmup.name } : {}),
          },
          input.file,
        );
        const equipment = await resolveRenderEquipment(input, executable, signal);
        const asset = equipment ? { ...prepared, equipment } : prepared;
        assertObservationActive(signal);
        void traceRender('prepared');
        for (const { view, output } of resolveViewOutputs(parsed.views, directory, parsed.output)) {
          void traceRender(`rendering ${view}`);
          const media = await renderMedia(
            asset,
            view,
            renderer,
            signal,
            asset.worldView ? undefined : controls,
          );
          if (directory) fs.mkdirSync(directory, { recursive: true });
          await writeMedia(media, output, signal);
        }
      } finally {
        warmup.close();
      }
    });
  } finally {
    assertObservationActive(signal);
  }
};
