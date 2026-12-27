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
import { assertObservationActive } from './cancellation';
import type { SourceInput } from './contract';
import { collectMemoryDependencies, prepare, sealObservation } from './prepare';
import { prepareWorker } from './worker';
import { memoryKey } from './read';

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

const findWorkspaceEntryPath = (workspace: Snapshot, target: string): string | undefined => {
  for (const pkg of workspace.config.packages) {
    for (const entry of pkg.manifest.entries) {
      if (
        entry.name === target ||
        `${pkg.name}/${entry.name}` === target ||
        `${pkg.name}.${entry.name}` === target
      ) {
        return joinPackagePath(pkg.root, entry.path);
      }
    }
  }
  return undefined;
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
    const memKey = memoryKey(target);
    let value: ModelEquipmentInput;
    if (input.files && memKey !== undefined && Object.hasOwn(input.files, memKey)) {
      const source = input.files[memKey];
      if (typeof source !== 'string')
        throw new BuildFailure('observe.equipment', `Equipment source not found: ${memKey}`, 2);
      const deps = collectMemoryDependencies(input.files, memKey, input.libraries);
      assertObservationActive(signal);
      const sealed = sealObservation({
        source,
        name: memKey,
        libraries: input.libraries,
        ...(Object.keys(deps).length > 0 ? { files: deps } : {}),
      });
      value = await compilePreparedEquipment(
        await prepareWorker(executable, sealed, signal),
        memKey,
      );
    } else if (target.endsWith('.glb') || target.endsWith('.ashfox')) {
      const resolvedPath = path.resolve(baseDir, target);
      if (!fs.existsSync(resolvedPath))
        throw new BuildFailure('observe.equipment', `Equipment file not found: ${resolvedPath}`, 2);
      if (resolvedPath.endsWith('.glb')) {
        const buf = fs.readFileSync(resolvedPath);
        value = { kind: 'glb', bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
      } else {
        assertObservationActive(signal);
        const sealed = sealObservation({ file: resolvedPath });
        value = await compilePreparedEquipment(
          await prepareWorker(executable, sealed, signal, undefined, resolvedPath),
          resolvedPath,
        );
      }
    } else if (input.file) {
      const workspace = readSnapshot(path.resolve(input.file));
      const entryPath = findWorkspaceEntryPath(workspace, target);
      if (!entryPath)
        throw new BuildFailure('observe.equipment', `Equipment asset not found: ${target}`, 2);
      value = await compilePreparedEquipment(
        prepare(narrowSnapshotToEntries(workspace, [entryPath])),
        target,
      );
    } else {
      throw new BuildFailure('observe.equipment', `Equipment asset not found: ${target}`, 2);
    }
    Object.defineProperty(out, slot, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
};
