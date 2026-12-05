import * as http from 'node:http';
import * as path from 'node:path';
import { loadBundledStdLibrary } from '@ashfox/asset-build';
import {
  buildStructureGlbBytes,
  buildWorldGltfBundle,
  compileDirectoryWorkspace,
  inspectNativeSource,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  mergeVirtualLibraryFiles,
  parseStructureSource,
  type DirectoryFile,
  type WorldProduct,
} from '@ashfox/engine-core';

interface WorldAssetServer {
  readonly manifestUrl: string;
  readonly structures: Readonly<Record<string, string>>;
  readonly close: () => Promise<void>;
}

const contentTypeFor = (relPath: string): string => {
  if (relPath.endsWith('.glb')) return 'model/gltf-binary';
  if (relPath.endsWith('.json')) return 'application/json; charset=utf-8';
  if (relPath.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
};

const collectStructureEntries = (
  world: WorldProduct,
  ownerDir: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): {
  readonly entries: { readonly name: string; readonly path: string }[];
  readonly entryPaths: ReadonlySet<string>;
} => {
  const needed = new Set(world.settlements.flatMap((s) => s.placements.map((p) => p.structure)));
  const entries: { readonly name: string; readonly path: string }[] = [];
  const seenIds = new Set<string>();
  const entryPaths = new Set<string>();
  if (needed.size === 0) return { entries, entryPaths };
  for (const imp of world.source.structureImports) {
    const resolved = path.posix.normalize(path.posix.join(ownerDir, imp.path));
    const file = filesByPath.get(resolved);
    if (!file || entryPaths.has(resolved)) continue;
    const unit = parseStructureSource(file.source, resolved);
    if (unit.kind !== 'structure' || !needed.has(unit.id) || seenIds.has(unit.id)) continue;
    seenIds.add(unit.id);
    entryPaths.add(resolved);
    entries.push({ name: unit.id, path: resolved });
  }
  return { entries, entryPaths };
};

const collectReachableStructureFiles = (
  entryPaths: ReadonlySet<string>,
  sourcePath: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): readonly DirectoryFile[] => {
  const seen = new Set<string>();
  const queue = [...entryPaths];
  const out: DirectoryFile[] = [];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (cur === sourcePath || seen.has(cur)) continue;
    const file = filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    out.push(file);
    for (const spec of inspectNativeSource(file.source, cur).imports) {
      if (isVirtualLibrarySpecifier(spec) || !spec.startsWith('.')) continue;
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(cur), spec)));
    }
  }
  return out;
};

const compileWorldSettlementGlbs = (
  world: WorldProduct,
  sourcePath: string | undefined,
  sourceFiles: readonly DirectoryFile[] | undefined,
): ReadonlyMap<string, Uint8Array> => {
  const glbs = new Map<string, Uint8Array>();
  if (!sourcePath || !sourceFiles?.length) return glbs;
  const filesByPath = new Map(sourceFiles.map((f) => [f.path, f]));
  const { entries, entryPaths } = collectStructureEntries(
    world,
    path.posix.dirname(sourcePath),
    filesByPath,
  );
  if (entries.length === 0) return glbs;
  const stdLibraries = loadBundledStdLibrary();
  const reachable = collectReachableStructureFiles(entryPaths, sourcePath, filesByPath);
  const existingStd = sourceFiles.filter((f) => isStdLibraryLogicalPath(f.path));
  const filteredFiles = mergeVirtualLibraryFiles(
    [...reachable, ...existingStd],
    stdLibraries,
    (p, s) => ({ path: p, source: s }),
  );
  const modules = filteredFiles
    .filter((f) => !isStdLibraryLogicalPath(f.path) && !entryPaths.has(f.path))
    .map((f, idx) => ({ subpath: `./m${idx}`, path: f.path }));
  const config = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'standalone',
    packages: [
      {
        name: 'structures',
        root: '',
        manifest: { format: 'ashfox-package', version: 1, dependencies: [], entries, modules },
      },
    ],
    include: ['**/*.ashfox'],
    ignore: [],
    build: { directory: '.ashfox-tmp' },
    exports: [],
  });
  const compiled = compileDirectoryWorkspace(config, filteredFiles, stdLibraries);
  if (!compiled.ok) {
    throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
  }
  for (const product of compiled.products) {
    if (product.kind !== 'structure') continue;
    glbs.set(
      product.structure.id,
      buildStructureGlbBytes(product.structure, { encoding: 'portable' }),
    );
  }
  return glbs;
};

/** Serves a compiled world GLB bundle and settlement structure GLBs over loopback HTTP. */
export const startWorldAssetServer = async (
  world: WorldProduct,
  sourcePath?: string,
  sourceFiles?: readonly DirectoryFile[],
): Promise<WorldAssetServer> => {
  const bundle = buildWorldGltfBundle(world);
  const files = new Map<string, Uint8Array>();
  files.set(bundle.manifestPath, Buffer.from(bundle.manifestJson, 'utf8'));
  files.set(bundle.horizonGlbPath, bundle.horizonGlbBytes);
  if (bundle.canopyGlbPath && bundle.canopyGlbBytes) {
    files.set(bundle.canopyGlbPath, bundle.canopyGlbBytes);
  }
  for (const tex of bundle.textures) files.set(tex.path, tex.bytes);
  for (const chunk of bundle.chunks) files.set(chunk.glbPath, chunk.glbBytes);

  const structureGlbs = compileWorldSettlementGlbs(world, sourcePath, sourceFiles);
  for (const [id, bytes] of structureGlbs) files.set(`structures/${id}.glb`, bytes);

  const server = http.createServer((req, res) => {
    const rawPath = (req.url ?? '/').split('?')[0]!.replace(/^\/+/, '');
    const bytes = files.get(rawPath);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Connection', 'close');
    if (!bytes) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': contentTypeFor(rawPath) });
    res.end(bytes);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral world capture server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const structures: Record<string, string> = {};
  for (const id of structureGlbs.keys()) {
    structures[id] = `${baseUrl}/structures/${id}.glb`;
  }
  return {
    manifestUrl: `${baseUrl}/${bundle.manifestPath}`,
    structures,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};
