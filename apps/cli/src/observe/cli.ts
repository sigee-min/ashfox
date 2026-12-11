import * as fs from 'node:fs';
import { BuildFailure } from '@ashfox/asset-build';
import { vfxExportWarnings, type AshfoxSettingsOverride } from '@ashfox/engine-core';
import { ChromeRenderer } from './chrome';
import { type SourceInput } from './contract';
import { mergeEquipmentSpecs, resolveRenderEquipment } from './equipment';
import { inspect } from './inspect';
import { renderMedia } from './operations';
import { readInput } from './read';
import { prepareWorker } from './worker';
import { traceRender } from './trace';

export const STDIN_LIMIT_BYTES = 16 * 1024 * 1024;

const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const inputBytes = async (): Promise<Buffer> => {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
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
  return Buffer.concat(chunks);
};

interface SourceArgs {
  readonly file?: string;
  readonly name?: string;
  readonly stdin?: true;
  readonly inputJson?: true;
}

interface ParsedCommon extends SourceArgs {
  readonly output?: string;
  readonly view: string;
  readonly equipment?: Readonly<Record<string, string>>;
  readonly noCache?: true;
}

interface ParseState {
  file?: string;
  output?: string;
  name?: string;
  view: string;
  hasView: boolean;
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
  else if (mode === 'render' && arg === '--output')
    state.output = setOnce(state.output, nextArg, '--output');
  else if (mode === 'render' && arg === '--equip') addEquipSpec(state, nextArg);
  else if (mode === 'render' && arg === '--view') {
    if (state.hasView) throw new BuildFailure('observe.arguments', 'Duplicate --view', 2);
    state.hasView = true;
    state.view = nextArg;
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
  const state: ParseState = {
    view: 'default',
    hasView: false,
  };
  for (let i = 1; i < args.length; i++) {
    if (applyCliToken(state, mode, args[i], args[i + 1])) i++;
  }
  if (state.file === '')
    throw new BuildFailure('observe.arguments', 'Input path must not be empty', 2);
  if (state.output === '')
    throw new BuildFailure('observe.arguments', '--output path must not be empty', 2);
  validateSourceArgs(state);
  return state;
};

type CheckArgs =
  | { readonly mode: 'memory'; readonly input: SourceArgs }
  | { readonly mode: 'directory'; readonly target: string }
  | { readonly mode: 'path'; readonly target: string; readonly noCache: boolean };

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

const resolveMemoryInput = async (parsed: SourceArgs): Promise<SourceInput> => {
  const bytes = await inputBytes();
  const source = FATAL_UTF8_DECODER.decode(bytes);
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

const loadSourceInput = async (parsed: SourceArgs): Promise<SourceInput> =>
  parsed.file ? readInput({ file: parsed.file }) : resolveMemoryInput(parsed);

export const runAssetCheck = async (
  parsed: SourceArgs,
  executable: string,
  signal: AbortSignal,
  settings: AshfoxSettingsOverride | undefined,
): Promise<{ readonly value: unknown; readonly warnings: readonly unknown[] }> => {
  const input = await loadSourceInput(parsed);
  const asset = await prepareWorker(executable, input, signal, { spriteAudit: true, settings });
  // Same warning authority as `ashfox build` and workspace check.
  const warnings = asset.product?.kind === 'vfx' ? vfxExportWarnings(asset.product) : [];
  return { value: await inspect(asset), warnings };
};

export const runMediaCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const parsed = parseArgs(args, 'render');
  const rawInput = await loadSourceInput(parsed);
  const mergedEquipment = mergeEquipmentSpecs(rawInput.equipment, parsed.equipment);
  const input = mergedEquipment ? { ...rawInput, equipment: mergedEquipment } : rawInput;
  traceRender('prepare');
  const asset = await prepareWorker(executable, input, signal, { previewView: parsed.view });
  const equipment = await resolveRenderEquipment(input, executable, signal);
  traceRender('prepared');
  const renderer = new ChromeRenderer();
  try {
    const media = await renderMedia(
      equipment ? { ...asset, equipment } : asset,
      parsed.view,
      renderer,
      signal,
    );
    traceRender(`captured ${media.bytes.length} bytes`);
    if (media.bytes.length === 0) throw new BuildFailure('observe.output', 'Empty media', 3);
    if (!parsed.output && process.stdout.isTTY)
      throw new BuildFailure(
        'observe.terminal',
        'Binary stdout requires a pipe, redirection, or --output',
        2,
      );
    if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled before output', 130);
    if (parsed.output) fs.writeFileSync(parsed.output, media.bytes, { flag: 'wx' });
    else
      await new Promise<void>((resolve, reject) =>
        process.stdout.write(media.bytes, (error) => (error ? reject(error) : resolve())),
      );
  } finally {
    await renderer.close();
  }
};
