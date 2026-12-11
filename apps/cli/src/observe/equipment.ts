import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  narrowSnapshotToEntries,
  readSnapshot,
  type Snapshot,
} from '@ashfox/asset-build';
import { compileModelGlbBytes, joinPackagePath } from '@ashfox/engine-core';
import type { ModelEquipmentInput } from '@ashfox/render-core';
import type { SourceInput } from './contract';
import { collectMemoryDependencies, prepare, sealObservation } from './prepare';
import { prepareWorker } from './worker';

const normalizeMemKey = (target: string): string => target.replace(/^\.\//, '');

/** Merges `--input-json` `equipment` and CLI `--equip` bindings, rejecting duplicate slots. */
export const mergeEquipmentSpecs = (
  inputEquipment: Readonly<Record<string, string>> | undefined,
  cliEquipment: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined => {
  if (!inputEquipment && !cliEquipment) return undefined;
  const merged: Record<string, string> = { ...(inputEquipment ?? {}) };
  for (const [slot, target] of Object.entries(cliEquipment ?? {})) {
    if (Object.prototype.hasOwnProperty.call(merged, slot)) {
      throw new BuildFailure('observe.arguments', `Duplicate equipment slot: ${slot}`, 2);
    }
    Object.defineProperty(merged, slot, {
      value: target,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const findWorkspaceEntryPath = (workspace: Snapshot, target: string): string | undefined => {
  for (const pkg of workspace.config.packages) {
    for (const entry of pkg.manifest.entries) {
      const slashId = `${pkg.name}/${entry.name}`;
      const dotId = `${pkg.name}.${entry.name}`;
      if (entry.name === target || slashId === target || dotId === target) {
        return joinPackagePath(pkg.root, entry.path);
      }
    }
  }
  return undefined;
};

const compilePreparedEquipment = async (
  prepared: Awaited<ReturnType<typeof prepareWorker>>,
  label: string,
): Promise<ModelEquipmentInput> => {
  if (prepared.kind !== 'model' || !prepared.document || prepared.product?.kind !== 'model') {
    throw new BuildFailure('observe.equipment', `Equipment asset must be a model: ${label}`, 2);
  }
  return {
    kind: 'glb',
    bytes: await compileModelGlbBytes(prepared.document, {
      includeLods: false,
      hooks: prepared.product.hooks,
      rigContract: prepared.product.telemetry?.rigContract,
      rigSockets: prepared.product.telemetry?.rigSockets,
    }),
  };
};

const compileEquipmentMemory = async (
  targetKey: string,
  files: Readonly<Record<string, string>>,
  executable: string,
  signal: AbortSignal,
): Promise<ModelEquipmentInput> => {
  const source = files[targetKey];
  if (typeof source !== 'string') {
    throw new BuildFailure('observe.equipment', `Equipment source not found: ${targetKey}`, 2);
  }
  const deps = collectMemoryDependencies(files, targetKey);
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
  const sealed = sealObservation({
    source,
    name: targetKey,
    ...(Object.keys(deps).length > 0 ? { files: deps } : {}),
  });
  const prepared = await prepareWorker(executable, sealed, signal);
  return compilePreparedEquipment(prepared, targetKey);
};

const compileEquipmentFile = async (
  resolvedPath: string,
  executable: string,
  signal: AbortSignal,
): Promise<ModelEquipmentInput> => {
  if (!fs.existsSync(resolvedPath)) {
    throw new BuildFailure('observe.equipment', `Equipment file not found: ${resolvedPath}`, 2);
  }
  if (resolvedPath.endsWith('.glb')) {
    const buf = fs.readFileSync(resolvedPath);
    return { kind: 'glb', bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  }
  if (!resolvedPath.endsWith('.ashfox')) {
    throw new BuildFailure(
      'observe.equipment',
      `Equipment file must end in .ashfox or .glb: ${resolvedPath}`,
      2,
    );
  }
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
  const sealed = sealObservation({ file: resolvedPath });
  const prepared = await prepareWorker(executable, sealed, signal, undefined, resolvedPath);
  return compilePreparedEquipment(prepared, resolvedPath);
};

const compileWorkspaceEquipment = async (
  hostFile: string,
  target: string,
): Promise<ModelEquipmentInput> => {
  const workspace = readSnapshot(path.resolve(hostFile));
  const entryPath = findWorkspaceEntryPath(workspace, target);
  if (!entryPath) {
    throw new BuildFailure('observe.equipment', `Equipment asset not found: ${target}`, 2);
  }
  const narrowed = narrowSnapshotToEntries(workspace, [entryPath]);
  return compilePreparedEquipment(prepare(narrowed), target);
};

const resolveSingleEquipment = async (
  target: string,
  input: SourceInput,
  baseDir: string,
  executable: string,
  signal: AbortSignal,
): Promise<ModelEquipmentInput> => {
  const memKey = normalizeMemKey(target);
  if (input.files && Object.prototype.hasOwnProperty.call(input.files, memKey)) {
    return compileEquipmentMemory(memKey, input.files, executable, signal);
  }
  if (target.endsWith('.glb') || target.endsWith('.ashfox')) {
    return compileEquipmentFile(path.resolve(baseDir, target), executable, signal);
  }
  if (input.file) return compileWorkspaceEquipment(input.file, target);
  throw new BuildFailure('observe.equipment', `Equipment asset not found: ${target}`, 2);
};

/** Resolves declarative equipment bindings into canonical compiled GLB payloads for observation. */
export const resolveRenderEquipment = async (
  input: SourceInput,
  executable: string,
  signal: AbortSignal,
): Promise<Readonly<Record<string, ModelEquipmentInput>> | undefined> => {
  if (!input.equipment || Object.keys(input.equipment).length === 0) return undefined;
  const baseDir = input.file ? path.dirname(path.resolve(input.file)) : process.cwd();
  const out: Record<string, ModelEquipmentInput> = {};
  for (const [slot, target] of Object.entries(input.equipment).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    Object.defineProperty(out, slot, {
      value: await resolveSingleEquipment(target, input, baseDir, executable, signal),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
};
