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
import { validateStudioPresets } from './studioLook';
import { renderMedia } from './operations';
import { sealObservation } from './prepare';
import { readInput } from './read';
import { traceRender } from './trace';
import { openRendererWarmup } from './warmup';
import { checkWorker, prepareWorker } from './worker';

export const STDIN_LIMIT_BYTES = 16 * 1024 * 1024;

const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const inputBytes = async (signal: AbortSignal): Promise<Buffer> => {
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
  return Buffer.concat(chunks);
};

interface SourceArgs {
  readonly file?: string;
  readonly name?: string;
  readonly stdin?: true;
  readonly inputJson?: true;
}

interface ParsedCommon extends SourceArgs {
  readonly cameraPreset?: string;
  readonly cameraSet?: readonly string[];
  readonly look?: string;
  readonly quality?: string;
  readonly output?: string;
  readonly views: readonly [string, ...string[]];
  readonly equipment?: Readonly<Record<string, string>>;
  readonly noCache?: true;
}

interface ParseState {
  cameraPreset?: string;
  cameraSet?: string[];
  look?: string;
  quality?: string;
  file?: string;
  output?: string;
  name?: string;
  views: Set<string>;
  stdin?: true;
  inputJson?: true;
  jsonFlag?: true;
  noCache?: true;
  equipment?: Record<string, string>;
}

const setOnce = <T>(current: T | undefined, value: T, flag: string): T => {
  if (current !== undefined) throw new BuildFailure('observe.arguments', 'Duplicate ' + flag, 2);
  return value;
};

const addEquipSpec = (state: ParseState, raw: string): void => {
  const eq = raw.indexOf('=');
  const slot = eq > 0 ? raw.slice(0, eq).trim() : '';
  const target = eq > 0 ? raw.slice(eq + 1).trim() : '';
  if (!slot || !target) {
    throw new BuildFailure('observe.arguments', 'Expected --equip <slot>=<path-or-id>', 2);
  }
  state.equipment ??= {};
  if (Object.prototype.hasOwnProperty.call(state.equipment, slot)) {
    throw new BuildFailure('observe.arguments', `Duplicate --equip slot: ${slot}`, 2);
  }
  Object.defineProperty(state.equipment, slot, {
    value: target,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const applyValueToken = (
  state: ParseState,
  mode: 'check' | 'render',
  arg: string,
  nextArg: string | undefined,
): boolean => {
  if (mode === 'check' && arg !== '--name') {
    throw new BuildFailure('observe.arguments', 'Unknown option: ' + arg, 2);
  }
  if (nextArg === undefined || nextArg.startsWith('--')) {
    throw new BuildFailure('observe.arguments', 'Missing or unknown option: ' + arg, 2);
  }
  if (arg === '--name') state.name = setOnce(state.name, nextArg, '--name');
  else if (arg === '--camera') state.cameraPreset = setOnce(state.cameraPreset, nextArg, arg);
  else if (arg === '--camera-set') (state.cameraSet ??= []).push(nextArg);
  else if (arg === '--look') state.look = setOnce(state.look, nextArg, arg);
  else if (arg === '--quality') state.quality = setOnce(state.quality, nextArg, arg);
  else if (arg === '--output') state.output = setOnce(state.output, nextArg, '--output');
  else if (arg === '--equip') addEquipSpec(state, nextArg);
  else if (arg === '--view') {
    if (state.views.has(nextArg))
      throw new BuildFailure('observe.arguments', 'Duplicate --view', 2);
    state.views.add(nextArg);
  } else throw new BuildFailure('observe.arguments', 'Unknown option: ' + arg, 2);
  return true;
};

const applyCliToken = (
  state: ParseState,
  mode: 'check' | 'render',
  arg: string,
  nextArg: string | undefined,
): boolean => {
  if (mode === 'check' && arg === '--json') {
    state.jsonFlag = setOnce(state.jsonFlag, true, arg);
    return false;
  }
  if (mode === 'check' && arg === '--no-cache') {
    state.noCache = setOnce(state.noCache, true, arg);
    return false;
  }
  if (arg === '--stdin') {
    state.stdin = setOnce(state.stdin, true, arg);
    return false;
  }
  if (arg === '--input-json') {
    state.inputJson = mode === 'check' ? setOnce(state.inputJson, true, arg) : true;
    return false;
  }
  if (!arg.startsWith('--')) {
    state.file = setOnce(state.file, arg, 'input');
    return false;
  }
  return applyValueToken(state, mode, arg, nextArg);
};

const validateSourceArgs = (parsed: SourceArgs): void => {
  const useStdin = parsed.stdin || (!parsed.file && !parsed.inputJson);
  if ((parsed.stdin || parsed.inputJson) && parsed.file)
    throw new BuildFailure('observe.arguments', 'Choose file or stdin', 2);
  if (!parsed.file && !parsed.stdin && !parsed.inputJson && process.stdin.isTTY)
    throw new BuildFailure('observe.arguments', 'Supply a file or pipe source to stdin', 2);
  if (parsed.name !== undefined && !useStdin)
    throw new BuildFailure('observe.arguments', '--name requires --stdin', 2);
  if (parsed.inputJson && parsed.stdin)
    throw new BuildFailure('observe.arguments', 'Choose --stdin or --input-json', 2);
};

const parseArgs = (args: readonly string[], mode: 'check' | 'render'): ParsedCommon => {
  const state: ParseState = { views: new Set() };
  for (let i = 1; i < args.length; i++) {
    if (applyCliToken(state, mode, args[i], args[i + 1])) i++;
  }
  if (state.file === '')
    throw new BuildFailure('observe.arguments', 'Input path must not be empty', 2);
  if (state.output === '')
    throw new BuildFailure('observe.arguments', '--output path must not be empty', 2);
  validateSourceArgs(state);
  const [first = 'default', ...rest] = state.views;
  return { ...state, views: [first, ...rest] };
};

type CheckArgs =
  | { readonly mode: 'memory'; readonly input: SourceArgs }
  | { readonly mode: 'directory'; readonly target: string }
  | {
      readonly mode: 'path';
      readonly target: string;
      readonly noCache: boolean;
    };

export const parseCheckArgs = (args: readonly string[]): CheckArgs => {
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

const resolveMemoryInput = async (
  parsed: SourceArgs,
  signal: AbortSignal,
): Promise<SourceInput> => {
  const bytes = await inputBytes(signal);
  let source: string;
  try {
    source = FATAL_UTF8_DECODER.decode(bytes);
  } catch {
    throw new BuildFailure('observe.arguments', 'Expected valid UTF-8 on stdin', 2);
  }
  if (parsed.inputJson) {
    let payload: unknown;
    try {
      payload = JSON.parse(source);
    } catch {
      throw new BuildFailure('observe.arguments', 'Invalid JSON passed to --input-json', 2);
    }
    return readInput(payload);
  }
  return readInput({ source, ...(parsed.name ? { name: parsed.name } : {}) });
};

const loadSourceInput = async (parsed: SourceArgs, signal: AbortSignal): Promise<SourceInput> =>
  parsed.file ? readInput({ file: parsed.file }) : resolveMemoryInput(parsed, signal);

export const runAssetCheck = async (
  parsed: SourceArgs,
  executable: string,
  signal: AbortSignal,
  settings: AshfoxSettingsOverride | undefined,
): Promise<ObservationCheckResult> =>
  checkWorker(executable, await loadSourceInput(parsed, signal), signal, settings);

const multiViewDirectory = (parsed: ParsedCommon): string | undefined => {
  if (parsed.views.length === 1) return undefined;
  if (!parsed.output || parsed.output === '-')
    throw new BuildFailure('observe.arguments', 'Multiple --view values require --output <dir>', 2);
  if (fs.existsSync(parsed.output) && !fs.statSync(parsed.output).isDirectory())
    throw new BuildFailure(
      'observe.arguments',
      'Multiple --view values require an output directory',
      2,
    );
  return parsed.output;
};

const viewOutputs = (parsed: ParsedCommon, directory: string | undefined) =>
  parsed.views.map((view) => {
    const output = directory ? path.join(directory, `${view}.png`) : parsed.output;
    if (directory && output && fs.lstatSync(output, { throwIfNoEntry: false })) {
      throw new BuildFailure('observe.output', `Output already exists: ${output}`, 3);
    }
    return { view, output };
  });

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

const parseRenderArgs = (args: readonly string[]) => {
  const { look, quality, cameraPreset, cameraSet, ...parsed } = parseArgs(args, 'render');
  try {
    const controls = readRenderControls({ look, quality, cameraPreset, cameraSet });
    validateStudioPresets(controls.look, controls.cameraOverrides?.preset);
    return { ...parsed, controls };
  } catch (error) {
    throw new BuildFailure(
      'observe.arguments',
      error instanceof Error ? error.message : String(error),
      2,
    );
  }
};

export const runMediaCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const parsed = parseRenderArgs(args);
  const directory = multiViewDirectory(parsed);
  const rawInput = await loadSourceInput(parsed, signal);
  const mergedEquipment = mergeEquipmentSpecs(rawInput.equipment, parsed.equipment);
  const input = mergedEquipment ? { ...rawInput, equipment: mergedEquipment } : rawInput;
  assertObservationActive(signal);
  const sealed = sealObservation(input);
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
        controls: parsed.controls,
        ...(!input.equipment ? { warmupChannel: warmup.channel } : {}),
      },
      input.file,
    );
    const equipment = await resolveRenderEquipment(input, executable, signal);
    const asset = equipment ? { ...prepared, equipment } : prepared;
    assertObservationActive(signal);
    void traceRender('prepared');
    for (const { view, output } of viewOutputs(parsed, directory)) {
      void traceRender(`rendering ${view}`);
      const media = await renderMedia(
        asset,
        view,
        renderer,
        signal,
        asset.worldView ? undefined : parsed.controls,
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
