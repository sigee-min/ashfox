import * as fs from 'node:fs';
import * as path from 'node:path';
import { addAbortSignal } from 'node:stream';
import { BuildFailure } from '@ashfox/asset-build';
import { readRenderControls } from '@ashfox/render-core/observation/contract';
import type { AshfoxSettingsOverride } from '@ashfox/engine-core';
import { assertObservationActive } from './cancellation';
import { ChromeRenderer } from './chrome';
import type { Media, ObservationCheckResult, SourceInput } from './contract';
import { mergeEquipmentSpecs, resolveRenderEquipment } from './equipment';
import { resolveStudioPresets } from './studioLook';
import { renderMedia } from './operations';
import { sealObservation } from './prepare';
import { readInput } from './read';
import { traceRender } from './trace';
import { openRendererWarmup } from './warmup';
import { checkWorker, prepareWorker } from './worker';

export const STDIN_LIMIT_BYTES = 16 * 1024 * 1024;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

interface SourceArgs {
  readonly file?: string;
  readonly name?: string;
  readonly stdin?: true;
  readonly inputJson?: true;
}

const setOnce = <T>(current: T | undefined, value: T, flag: string): T => {
  if (current !== undefined) throw new BuildFailure('observe.arguments', 'Duplicate ' + flag, 2);
  return value;
};

const parseEquip = (equipment: Record<string, string>, raw: string): void => {
  const eq = raw.indexOf('=');
  const slot = eq > 0 ? raw.slice(0, eq).trim() : '';
  const target = eq > 0 ? raw.slice(eq + 1).trim() : '';
  if (!slot || !target)
    throw new BuildFailure('observe.arguments', 'Expected --equip <slot>=<path-or-id>', 2);
  if (Object.prototype.hasOwnProperty.call(equipment, slot))
    throw new BuildFailure('observe.arguments', `Duplicate --equip slot: ${slot}`, 2);
  Object.defineProperty(equipment, slot, {
    value: target,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const validateSourceArgs = (
  file: string | undefined,
  name: string | undefined,
  stdin: true | undefined,
  inputJson: true | undefined,
  output: string | undefined,
): void => {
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

const parseArgs = (args: readonly string[], mode: 'check' | 'render') => {
  const views = new Set<string>();
  const s: Record<string, string | undefined> = {};
  let cameraSet: string[] | undefined;
  let stdin: true | undefined;
  let inputJson: true | undefined;
  let jsonFlag: true | undefined;
  let noCache: true | undefined;
  let equipment: Record<string, string> | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (mode === 'check' && arg === '--json') jsonFlag = setOnce(jsonFlag, true, arg);
    else if (mode === 'check' && arg === '--no-cache') noCache = setOnce(noCache, true, arg);
    else if (arg === '--stdin') stdin = setOnce(stdin, true, arg);
    else if (arg === '--input-json')
      inputJson = mode === 'check' ? setOnce(inputJson, true, arg) : true;
    else if (!arg.startsWith('--')) s.file = setOnce(s.file, arg, 'input');
    else {
      if (mode === 'check' && arg !== '--name')
        throw new BuildFailure('observe.arguments', 'Unknown option: ' + arg, 2);
      const next = args[++i];
      if (next === undefined || next.startsWith('--'))
        throw new BuildFailure('observe.arguments', 'Missing or unknown option: ' + arg, 2);
      if (arg === '--camera-set') (cameraSet ??= []).push(next);
      else if (arg === '--equip') parseEquip((equipment ??= {}), next);
      else if (arg === '--view') {
        if (views.has(next)) throw new BuildFailure('observe.arguments', 'Duplicate --view', 2);
        views.add(next);
      } else if (
        arg === '--name' ||
        arg === '--camera' ||
        arg === '--look' ||
        arg === '--quality' ||
        arg === '--output'
      ) {
        s[arg] = setOnce(s[arg], next, arg);
      } else throw new BuildFailure('observe.arguments', 'Unknown option: ' + arg, 2);
    }
  }
  validateSourceArgs(s.file, s['--name'], stdin, inputJson, s['--output']);
  const [first = 'default', ...rest] = views;
  return {
    file: s.file,
    name: s['--name'],
    stdin,
    inputJson,
    cameraPreset: s['--camera'],
    cameraSet,
    look: s['--look'],
    quality: s['--quality'],
    output: s['--output'],
    views: [first, ...rest] as readonly [string, ...string[]],
    equipment,
    noCache,
  };
};

export const parseCheckArgs = (
  args: readonly string[],
):
  | { readonly mode: 'memory'; readonly input: SourceArgs }
  | { readonly mode: 'directory'; readonly target: string }
  | { readonly mode: 'path'; readonly target: string; readonly noCache: boolean } => {
  const parsed = parseArgs(args, 'check');
  const target = parsed.file;
  if (!target) return { mode: 'memory', input: parsed };
  if (target.endsWith('.png')) {
    throw new BuildFailure(
      'observe.input',
      'PNG inputs are not supported; pass .ashfox or workspace',
      2,
    );
  }
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    if (parsed.noCache)
      throw new BuildFailure('cli.arguments', 'Directory verification accepts only --json', 2);
    return { mode: 'directory', target };
  }
  return { mode: 'path', target, noCache: parsed.noCache === true };
};

const loadSourceInput = async (parsed: SourceArgs, signal: AbortSignal): Promise<SourceInput> => {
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

export const runAssetCheck = async (
  parsed: SourceArgs,
  executable: string,
  signal: AbortSignal,
  settings: AshfoxSettingsOverride | undefined,
): Promise<ObservationCheckResult> =>
  checkWorker(executable, await loadSourceInput(parsed, signal), signal, settings);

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

export const runMediaCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const { look, quality, cameraPreset, cameraSet, ...parsed } = parseArgs(args, 'render');
  let controls: ReturnType<typeof readRenderControls>;
  try {
    controls = readRenderControls({ look, quality, cameraPreset, cameraSet });
  } catch (error) {
    throw new BuildFailure(
      'observe.arguments',
      error instanceof Error ? error.message : String(error),
      2,
    );
  }
  const directory =
    parsed.views.length === 1
      ? undefined
      : (() => {
          if (!parsed.output || parsed.output === '-')
            throw new BuildFailure(
              'observe.arguments',
              'Multiple --view values require --output <dir>',
              2,
            );
          if (fs.existsSync(parsed.output) && !fs.statSync(parsed.output).isDirectory())
            throw new BuildFailure(
              'observe.arguments',
              'Multiple --view values require an output directory',
              2,
            );
          return parsed.output;
        })();
  const rawInput = await loadSourceInput(parsed, signal);
  const mergedEquipment = mergeEquipmentSpecs(rawInput.equipment, parsed.equipment);
  const input = mergedEquipment ? { ...rawInput, equipment: mergedEquipment } : rawInput;
  assertObservationActive(signal);
  const sealed = sealObservation(input);
  try {
    resolveStudioPresets(
      sealed,
      input.name ?? input.file ?? sealed.input,
      controls.look,
      controls.cameraOverrides?.preset,
    );
  } catch (error) {
    throw new BuildFailure(
      'observe.arguments',
      error instanceof Error ? error.message : String(error),
      2,
    );
  }
  const renderer = new ChromeRenderer();
  const warmup = openRendererWarmup(renderer, signal);
  const interrupt = () => renderer.interrupt();
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    void traceRender('prepare');
    const prepared = await prepareWorker(
      executable,
      sealed,
      signal,
      {
        previewViews: parsed.views,
        controls,
        ...(!input.equipment ? { warmupChannel: warmup.channel } : {}),
      },
      input.file,
    );
    const equipment = await resolveRenderEquipment(input, executable, signal);
    const asset = equipment ? { ...prepared, equipment } : prepared;
    assertObservationActive(signal);
    void traceRender('prepared');
    const targets = parsed.views.map((view) => {
      const output = directory ? path.join(directory, `${view}.png`) : parsed.output;
      if (directory && output && fs.lstatSync(output, { throwIfNoEntry: false })) {
        throw new BuildFailure('observe.output', `Output already exists: ${output}`, 3);
      }
      return { view, output };
    });
    for (const { view, output } of targets) {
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
    signal.removeEventListener('abort', interrupt);
    warmup.close();
    try {
      await renderer.close();
    } finally {
      assertObservationActive(signal);
    }
  }
};
