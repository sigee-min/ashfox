import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from '../../src';
import { makeDirectoryConfig } from '../project/harness';
import { loadStdLibsCached } from '../support/stdlibs';

export const minimalRootRig = (skeletonName = 'S'): string => `  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton ${skeletonName} : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }`;

export const compileDirModel = (
  source: string,
  options?: {
    readonly name?: string;
    readonly entryName?: string;
    readonly fileName?: string;
    readonly extraFiles?: readonly { readonly path: string; readonly source: string }[];
  },
) => {
  const fileName = options?.fileName ?? 'main.ashfox';
  const files = [{ path: `assets/models/${fileName}`, source }, ...(options?.extraFiles ?? [])];
  const config = makeDirectoryConfig({
    name: options?.name ?? 'audit-model',
    packageName: options?.name ?? 'audit-model',
    root: 'assets/models',
    entries: [{ name: options?.entryName ?? 'main', path: fileName }],
  });
  const res = compileDirectoryWorkspace(config, files, loadStdLibsCached());
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const product = res.products[0];
  assert.equal(product?.kind, 'model');
  return product;
};
