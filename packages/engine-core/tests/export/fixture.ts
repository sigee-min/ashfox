import assert from 'node:assert/strict';
import { openAssetProject, parseGlbContainer, readExportAdapterInput } from '../../src';
import type { BinaryExportFile, ExportBundle } from '../../src/export/contract';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { decodeMeshoptGltfView } from '../../src/export/targets/gltf/mesh/meshopt';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { ProjectDocument } from '../../src/model';
import type { AssetProject } from '../../src/project/asset';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from '../program/asset/fixture';

declare global {
  var __ashfoxEngineTestPromises: Promise<unknown>[] | undefined;
}

export interface GltfValidatorReport {
  readonly issues: {
    readonly numErrors: number;
    readonly numWarnings: number;
    readonly messages: readonly { readonly code?: string }[];
  };
}

export interface GltfValidatorOptions {
  readonly externalResourceFunction?: (uri: string) => Promise<Uint8Array>;
}

export const SELF_CONTAINED_GLB_OPTIONS: GltfValidatorOptions = {
  externalResourceFunction: async () => {
    throw new Error('GLB must be self-contained');
  },
};

const gltfValidator = require('gltf-validator') as {
  validateBytes(data: Uint8Array, options?: GltfValidatorOptions): Promise<GltfValidatorReport>;
};

export const validateGlbBytes = (
  data: Uint8Array,
  options?: GltfValidatorOptions,
): Promise<GltfValidatorReport> => gltfValidator.validateBytes(data, options);

export const assertValidGlb = async (
  data: Uint8Array,
  label: string,
  options?: GltfValidatorOptions & { readonly allowWarnings?: boolean },
): Promise<GltfValidatorReport> => {
  const report = await validateGlbBytes(data, options);
  assert.equal(
    report.issues.numErrors,
    0,
    `${label} gltf-validator errors: ${JSON.stringify(report.issues.messages)}`,
  );
  if (options?.allowWarnings === false) {
    assert.equal(
      report.issues.numWarnings,
      0,
      `${label} gltf-validator warnings: ${JSON.stringify(report.issues.messages)}`,
    );
  }
  return report;
};

export const parseGlbJson = <T = Record<string, unknown>>(glb: Uint8Array): T => {
  const parsed = parseGlbContainer<T>(glb);
  assert.ok(parsed, 'Expected valid GLB container');
  return parsed.gltf;
};

// Request a nonuniform raster explicitly. Clustered grain alone implies no PBR material.
export const PBR_ASSET_SOURCE = VALID_ASSET_SOURCE.replace(
  'fill = body;',
  'fill = body; roughness_variation = 0.08;',
);

/** Open the smallest complete asset authority used by export contract tests. */
export const exportProject = (source = VALID_ASSET_SOURCE, id = 'export-project'): AssetProject => {
  const opened = openAssetProject({
    workspace: validAssetWorkspace(source),
    entry: { packageName: 'wolf', entryName: 'wolf' },
    identity: {
      id,
      revision: 'revision-1',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
  if (!opened.ok) {
    throw new Error(opened.diagnostics[0]?.message ?? 'Export asset fixture failed to open.');
  }
  return opened.project;
};

export const binaryFiles = (bundle: ExportBundle): BinaryExportFile[] =>
  bundle.files.filter((file): file is BinaryExportFile => file.kind === 'binary');

export const resolveCanonicalTextures = (document: ProjectDocument) => {
  const textures = new Map(
    Object.values(document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(document, t), contentType: t.source.contentType },
    ]),
  );
  return async (blob: { readonly key: string }) => textures.get(blob.key) ?? null;
};

export const exportDocumentGlb = async (
  project: AssetProject,
  document: ProjectDocument,
  modelPath: string,
): Promise<Uint8Array> => {
  const bundle = await exportGltfResolved(
    document,
    readExportAdapterInput({ target: 'glb', modelPath }),
    project.build,
    { resolveBlob: resolveCanonicalTextures(document) },
  );
  const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(glbFile?.kind === 'binary', `expected compiled GLB binary for ${modelPath}`);
  return glbFile.data;
};

export interface GlbAccessorDoc {
  readonly accessors?: readonly {
    readonly bufferView?: number;
    readonly byteOffset?: number;
    readonly componentType?: number;
    readonly count: number;
    readonly type: string;
  }[];
  readonly bufferViews?: readonly {
    readonly byteOffset?: number;
    readonly byteLength: number;
    readonly extensions?: {
      readonly EXT_meshopt_compression?: Parameters<typeof decodeMeshoptGltfView>[1] & {
        readonly byteOffset?: number;
        readonly byteLength: number;
      };
    };
  }[];
}

export const readGlbF32Accessor = (
  parsed: { readonly gltf: GlbAccessorDoc; readonly binChunk: Uint8Array },
  idx: number,
): Float32Array => {
  const acc = parsed.gltf.accessors![idx]!;
  const view = parsed.gltf.bufferViews![acc.bufferView!]!;
  const comps = acc.type === 'VEC4' ? 4 : acc.type === 'VEC3' ? 3 : 1;
  const ext = view.extensions?.EXT_meshopt_compression;
  const raw = ext
    ? decodeMeshoptGltfView(
        parsed.binChunk.subarray(ext.byteOffset ?? 0, (ext.byteOffset ?? 0) + ext.byteLength),
        ext,
      )!
    : parsed.binChunk.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
  return new Float32Array(raw.buffer, raw.byteOffset + (acc.byteOffset ?? 0), acc.count * comps);
};
